import {
  activateProtocol,
  currentProtocol,
  draftProtocol,
  emptyProtocolState,
  rehearseProtocol,
  type ProtocolState,
} from '@drasil/application';
import type { Client, GuildMember, User } from 'discord.js';
import type { IConfigService } from '../../config/ConfigService';
import type { IThreadManager } from '../../services/ThreadManager';
import type { INotificationManager } from '../../services/NotificationManager';
import type { IRoleManager } from '../../services/RoleManager';
import { createCaptchaCompletionStore } from '@drasil/application/postgres';
import { createBotDelegationDatabase } from '../../application/adapters/delegationDatabase';
import { createBotCaptchaRuntime } from '../../application/adapters/captcha';
import { trapFixture, trapMember } from '../fakes/trapMember';
import { trapReleaseMarker } from '../../repositories/trapCheck';
import { AdminActionRepository } from '../../repositories/AdminActionRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { DetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { ServerMemberRepository } from '../../repositories/ServerMemberRepository';
import { ModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import { RoleQuarantineSnapshotRepository } from '../../repositories/RoleQuarantineSnapshotRepository';
import { AdminActionService } from '../../services/AdminActionService';
import { RoleGateService } from '../../services/RoleGateService';
import { RoleQuarantineService } from '../../services/RoleQuarantineService';
import { KickExecutionError, UserModerationService } from '../../services/UserModerationService';
import { SecurityActionService } from '../../services/SecurityActionService';
import { CaptchaChallengeService } from '../../services/CaptchaChallengeService';
import * as readiness from '../../services/captcha/readiness';
import * as links from '../../utils/publicWebLinks';
import type { PrismaClient } from '../../db/prisma';
import { CaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  DetectionType,
  VerificationStatus,
  type VerificationEvent,
} from '../../repositories/types';
import { getCaseReviewReminderSettings } from '../../utils/caseReviewReminderSettings';
import { caseRoleDescription } from '../../utils/caseReviewPresentation';
import { pendingCaseReviews } from '../../utils/caseReviewQueue';
import { getPrismaClient } from '../testDb';

const integration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;
const serverId = '910000000000000001';
const userId = '910000000000000002';
const roleId = '910000000000000003';
const caseRoleId = '910000000000000004';
const joinedAt = new Date('2026-01-01T00:00:00.000Z');
const settings = {
  role_gate_enabled: true,
  honeypot_role_id: roleId,
  honeypot_role_response_mode: 'restrict',
  captcha_mode: 'manual',
  captcha_method: 'turnstile',
  captcha_method_revision: 2,
};

function publish(
  mode: 'restore' | 'staff' | 'manual',
  state: ProtocolState = emptyProtocolState(serverId)
): ProtocolState {
  const actor = {
    guildId: serverId,
    userId: '910000000000000008',
    authority: 'admin' as const,
    channels: [],
    trapReady: true,
  };
  const draft = draftProtocol(state, { kind: 'trap', mode }, actor);
  return activateProtocol(
    state,
    rehearseProtocol(state, draft, actor),
    actor,
    currentProtocol(state).revision
  );
}

integration('Trap check admission and release', () => {
  let prisma: PrismaClient;
  let challenges: CaptchaChallengeRepository;
  let cases: VerificationEventRepository;
  beforeEach(() => {
    prisma = getPrismaClient();
    challenges = new CaptchaChallengeRepository(prisma);
    cases = new VerificationEventRepository(prisma);
  });

  it.each([
    'restore',
    'quarantine',
    'staff',
    'report',
    'permission',
    'delivery',
    'delivery race',
    'recovery',
    'newer snapshot',
    'newer pending snapshot',
    'newer case role',
    'newer restriction',
    'commit race',
    'linked report',
    'competing action',
    'unknown kick',
    'handoff retry',
    'interrupted release',
    'interrupted release then changed rule',
    'interrupted release then rejoin',
  ] as const)('runs a real trap case through the bound queue with %s', async (scenario) => {
    const binding = trapFixture();
    const { member, held, permission, roles } = trapMember(binding);
    held.delete(caseRoleId);
    const configuration = {
      ...settings,
      observed_action_kick_enabled: scenario === 'unknown kick',
      role_quarantine_mode: scenario === 'quarantine' ? 'on' : 'off',
    };
    const server = await prisma.servers.create({
      data: {
        guild_id: serverId,
        case_role_id: caseRoleId,
        verification_channel_id: binding.verificationChannelId,
        admin_channel_id: binding.adminChannelId,
        settings: configuration,
      },
    });
    await prisma.moderation_protocols.create({
      data: {
        server_id: serverId,
        revision: 1,
        state: publish(scenario === 'staff' ? 'staff' : 'restore'),
      },
    });
    const config = {
      getServerConfig: jest.fn().mockResolvedValue(server),
    } as unknown as IConfigService;
    jest.spyOn(readiness, 'isBotCaptchaMethodConfigured').mockReturnValue(true);
    jest.spyOn(links, 'buildCaptchaChallengeUrl').mockReturnValue('https://example.invalid/check');
    const client = {
      guilds: { fetch: jest.fn().mockResolvedValue(member.guild) },
    } as unknown as Client;
    const threads = {
      createVerificationThread: jest.fn(async (_member: GuildMember, event: VerificationEvent) => {
        Object.assign(
          event,
          await cases.setThreadIdentity(event.id, binding.threadId, 'verification')
        );
        return { id: binding.threadId };
      }),
      createPrivateEvidenceThread: jest.fn().mockResolvedValue({
        id: 'staff-evidence',
        send: jest.fn().mockResolvedValue({ id: 'receipt' }),
      }),
      sendCaptchaChallenge: jest.fn(async () => {
        if (scenario === 'delivery race') await signal('user_report');
        return scenario === 'delivery' ? null : 'delivery-1';
      }),
      retractCaptchaChallenge: jest.fn().mockResolvedValue(true),
      sendCaptchaStatus: jest.fn().mockResolvedValue(true),
      resolveVerificationThread: jest.fn().mockResolvedValue(true),
    } as unknown as jest.Mocked<IThreadManager>;
    const notifications = {
      upsertSuspiciousUserNotification: jest
        .fn()
        .mockResolvedValue({ id: 'notice-1', channelId: binding.adminChannelId }),
      notifyCaptchaAttention: jest.fn().mockResolvedValue(true),
      updateCaptchaChallengePresentation: jest.fn().mockResolvedValue(true),
      updateNotificationButtons: jest.fn().mockResolvedValue(undefined),
      logActionToMessage: jest.fn().mockResolvedValue(true),
    } as unknown as jest.Mocked<INotificationManager>;
    const roleManager: jest.Mocked<IRoleManager> = {
      assertSafeCaseRole: jest.fn().mockResolvedValue(undefined),
      getCaseRoleId: jest.fn().mockResolvedValue(caseRoleId),
      assignCaseRole: jest.fn().mockImplementation(async () => {
        held.set(caseRoleId, roles.get(caseRoleId)!);
        return true;
      }),
      removeCaseRole: jest.fn().mockImplementation(async () => {
        expect(held.has(roleId)).toBe(false);
        if (scenario === 'commit race') await signal('user_report');
        if (scenario === 'linked report') {
          await actions.handleConfirmedReportIntake(member, { id: 'reporter' } as User, {
            intakeId: 'new-report-during-release',
            reason: 'New evidence',
          });
        }
        if (scenario === 'competing action') {
          const active = await cases.findActiveByUserAndServer(userId, serverId);
          if (!active) throw new Error('Missing active restriction');
          await cases.claimTerminalActions(
            [active.id],
            serverId,
            userId,
            'case-terminal-action:other'
          );
        }
        return held.delete(caseRoleId);
      }),
    };
    const users = new UserRepository(prisma);
    const servers = new ServerRepository(prisma);
    const detections = new DetectionEventsRepository(prisma);
    const members = new ServerMemberRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    const snapshots = new RoleQuarantineSnapshotRepository(prisma);
    const admin = new AdminActionService(new AdminActionRepository(prisma), users, servers);
    const gate = new RoleGateService(config, snapshots, admin);
    const moderation = new UserModerationService(
      members,
      notifications,
      roleManager,
      cases,
      admin,
      threads,
      undefined,
      undefined,
      undefined,
      new RoleQuarantineService(config, snapshots, cases),
      challenges,
      detections,
      gate
    );
    const captcha = new CaptchaChallengeService(
      challenges,
      cases,
      detections,
      config,
      threads,
      notifications,
      requests,
      roleManager
    );
    const actions = new SecurityActionService(
      notifications,
      detections,
      members,
      cases,
      users,
      servers,
      admin,
      threads,
      moderation,
      client,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      captcha
    );
    await actions.handleHoneypotRoleAssignment(member, {
      roleId,
      roleName: 'Trap',
      responseMode: 'restrict',
    });
    const event = await cases.findActiveByUserAndServer(userId, serverId);
    expect(
      (event?.metadata as { action_failures?: unknown[] } | null)?.action_failures ?? []
    ).toEqual([]);
    expect(event?.metadata).toMatchObject({
      trap_protocol_revision: 1,
      trap_case_role_id: caseRoleId,
      thread_type: 'verification',
      trap_check: {
        decision: 'send_check',
        effect: scenario.startsWith('delivery') ? 'delivery_failed' : 'delivered',
      },
    });
    if (!event) throw new Error('Case was not created');
    const challenge = await challenges.findByCaseId(event.id);
    expect(challenge?.request_source).toBe('automatic_trap_role');
    expect(threads.sendCaptchaChallenge).toHaveBeenCalledTimes(1);
    if (!challenge) throw new Error('Check was not issued');
    if (scenario.startsWith('delivery')) {
      expect(challenge.delivered_at).toBeNull();
      expect(challenge.delivery_error_code).toBeTruthy();
      expect(
        await prisma.moderation_action_requests.count({
          where: { action_type: 'notify_captcha_attention' },
        })
      ).toBe(1);
      if (scenario === 'delivery race')
        expect(threads.retractCaptchaChallenge).toHaveBeenCalledWith(
          expect.objectContaining({ id: event.id }),
          'delivery-1'
        );
      expect(held.has(caseRoleId)).toBe(true);
      return;
    }
    const store = createCaptchaCompletionStore(createBotDelegationDatabase(prisma));
    const context = {
      guildId: serverId,
      requestId: 'check',
      source: 'captcha',
      actor: { kind: 'user', userId },
    } as const;
    const input = { challengeId: challenge.id, generation: 1, provider: 'turnstile' } as const;
    const attempt = await store.beginAttempt(context, { ...input, idempotencyKey: 'check-1' });
    if (!attempt.attemptId) throw new Error(attempt.state);
    expect(
      await store.completeAttempt(context, {
        ...input,
        attemptId: attempt.attemptId,
        validation: {
          state: 'passed',
          success: true,
          action: null,
          hostname: null,
          errorCodes: [],
        },
      })
    ).toBe('passed');
    if (scenario !== 'staff') {
      const initial = await challenges.reviewTrapCheck({
        phase: 'pass',
        serverId,
        userId,
        verificationEventId: event.id,
        caseRevision: event.case_revision,
        challengeId: challenge.id,
        generation: 1,
      });
      if (initial.outcome !== 'restore') {
        const evidence = await prisma.$queryRaw`
          SELECT c.requested_at,c.delivered_at,a.created_at,a.validated_at,c.passed_at,clock_timestamp() AS examined_at,
            c.requested_at=r.requested_at AS same_request,a.validated_at=c.passed_at AS same_validation
          FROM captcha_challenges c JOIN captcha_challenge_requests r ON r.captcha_challenge_id=c.id
          JOIN captcha_challenge_attempts a ON a.captcha_challenge_id=c.id WHERE c.id=${challenge.id}::uuid`;
        throw new Error(
          `Expected an eligible release before injecting the scenario. ${initial.reason} ${JSON.stringify(evidence)}`
        );
      }
    }
    const runtime = createBotCaptchaRuntime({
      client,
      configService: config,
      verificationEventRepository: cases,
      actionRequests: requests,
      captchaChallengeService: captcha,
      threadManager: threads,
      notificationManager: notifications,
      userModerationService: moderation,
      confirmations: { verify: jest.fn().mockResolvedValue(false) },
    });
    const reviews = jest.spyOn(challenges, 'reviewTrapCheck');
    async function run() {
      const row = await prisma.moderation_action_requests.findFirstOrThrow({
        where: { action_type: 'apply_captcha_pass' },
      });
      const request = await requests.findById(row.id);
      if (!request) throw new Error('Missing queue item');
      const { context: requestContext, command } = await runtime.decodeRequest(request);
      if (command.kind !== 'apply_captcha_pass') throw new Error('Unexpected queue command');
      const result = await runtime.forRequest(request).execute(requestContext, command);
      // The runtime safely holds on a failed read. A test must never count that as policy coverage.
      for (const review of reviews.mock.results) {
        if (review.type === 'return') await review.value;
      }
      return result;
    }
    const expectOriginalReceipts = async () => {
      const original = expect.objectContaining({ id: event.id, thread_id: binding.threadId });
      const committed = await cases.findById(event.id);
      expect(committed?.resolved_at).toBeInstanceOf(Date);
      expect(committed?.metadata).not.toHaveProperty('trap_check_hold');
      expect(threads.resolveVerificationThread).toHaveBeenCalledTimes(2);
      expect(threads.resolveVerificationThread).toHaveBeenLastCalledWith(
        original,
        VerificationStatus.VERIFIED,
        'Drasil security check'
      );
      expect(notifications.logActionToMessage).toHaveBeenCalledTimes(1);
      expect(notifications.logActionToMessage).toHaveBeenCalledWith(original, 'verify', {
        id: 'drasil:captcha',
      });
      expect(notifications.updateNotificationButtons).toHaveBeenCalledWith(
        original,
        VerificationStatus.VERIFIED
      );
      expect(await prisma.admin_actions.findMany({ where: { action_type: 'verify' } })).toEqual([
        expect.objectContaining({
          verification_event_id: event.id,
          admin_id: 'drasil:captcha',
          previous_status: 'pending',
          new_status: 'verified',
          metadata: {
            actor_kind: 'system',
            actor_label: 'Drasil security check',
            captcha_resolved_at: committed?.resolved_at?.toISOString(),
          },
        }),
      ]);
      expect(committed).toMatchObject({
        status: 'verified',
        resolved_by: 'drasil:captcha',
        quarantine_attempt_id: null,
        containment_status: 'not_applicable',
        metadata: {
          captcha_resolution: {
            challenge_id: challenge.id,
            generation: challenge.generation,
            decision: 'restore',
          },
        },
      });
    };
    if (scenario.startsWith('interrupted release')) {
      // The old worker has removed both roles and never reaches the database commit.
      let removed!: () => void;
      const interrupted = new Promise<void>((resolve) => {
        removed = resolve;
      });
      roleManager.removeCaseRole.mockImplementationOnce(async () => {
        held.delete(caseRoleId);
        removed();
        return new Promise<boolean>(() => {});
      });
      await Promise.race([
        interrupted,
        run().then(() => {
          throw new Error('Did not reach removal');
        }),
      ]);
      const before = await cases.findById(event.id);
      expect(before?.metadata).toMatchObject({
        trap_release: {
          challenge_id: challenge.id,
          generation: 1,
          case_revision: event.case_revision,
          joined_at: joinedAt.toISOString(),
          case_role_id: caseRoleId,
          attempt_id: expect.any(String),
        },
      });
      expect(caseRoleDescription(before!)).toMatch(/unconfirmed/i);
      if (scenario.endsWith('changed rule')) {
        await prisma.moderation_protocols.update({
          where: { server_id: serverId },
          data: { revision: 2, state: publish('manual', publish('restore')) },
        });
      }
      if (scenario.endsWith('rejoin')) Object.assign(member, { joinedAt: new Date() });
      await cases.patchMetadata(event.id, { separate_evidence: 'untouched' });
      expect(await run()).toMatchObject({ outcome: { effect: 'held', resolved: false } });
      const pending = await cases.findById(event.id, { includeReviewCheck: true });
      expect(pending?.metadata).toMatchObject({
        separate_evidence: 'untouched',
        trap_check_hold: {
          reason: 'trap_compensation_failed',
          generation: 1,
          challenge_id: challenge.id,
        },
      });
      expect(notifications.notifyCaptchaAttention).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: event.id }),
        'trap_compensation_failed'
      );
      expect(
        pendingCaseReviews(serverId, [pending!], getCaseReviewReminderSettings(), Date.now())
          .actionable[0].reason
      ).toBe('restriction_unconfirmed');
      expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
      expect(roleManager.assignCaseRole).toHaveBeenCalledTimes(1);
      expect(member.roles.add).not.toHaveBeenCalled();
      if (scenario === 'interrupted release') {
        await moderation.applyCaseRole(member);
        const repaired = await cases.findById(event.id, { includeReviewCheck: true });
        expect(caseRoleDescription(repaired!)).toMatch(/applied/);
        expect(repaired?.metadata).toMatchObject({
          trap_check_hold: { reason: 'trap_compensation_failed' },
          separate_evidence: 'untouched',
        });
        await run();
        expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
        expect(caseRoleDescription((await cases.findById(event.id))!)).toMatch(/applied/);
      }
      return;
    }
    if (scenario === 'permission') permission.mockReturnValue(false);
    if (scenario === 'report') await signal('user_report');
    if (scenario === 'unknown kick') {
      const alert = await signal('suspicious_content');
      const unknown = new KickExecutionError('unknown', 'kick', new Error('No reply'));
      jest.spyOn(moderation, 'kickUser').mockRejectedValueOnce(unknown);
      await expect(
        actions.kickObservedDetection(member, alert.id, { id: 'moderator' } as User, 'Observed')
      ).rejects.toBe(unknown);
      expect((await detections.findById(alert.id))?.metadata).toMatchObject({
        observed_action: 'kick',
        observed_action_by: 'moderator',
      });
      expect(
        await prisma.admin_actions.count({
          where: { detection_event_id: alert.id, action_type: 'kick' },
        })
      ).toBe(0);
    }
    if (scenario === 'handoff retry') {
      permission.mockReturnValue(false);
      jest.mocked(notifications.notifyCaptchaAttention!).mockResolvedValueOnce(false);
      await expect(run()).rejects.toThrow('Failed to notify moderators');
      permission.mockReturnValue(true);
    }
    if (
      scenario === 'recovery' ||
      scenario === 'newer restriction' ||
      scenario === 'newer case role' ||
      scenario === 'newer snapshot' ||
      scenario === 'newer pending snapshot'
    ) {
      threads.resolveVerificationThread.mockRejectedValueOnce(new Error('Thread unavailable'));
      await expect(run()).rejects.toThrow('Thread unavailable');
    }
    if (scenario === 'newer restriction') {
      // A different restriction can be active before there is another pending case row.
      const laterRole = '910000000000000098';
      held.set(laterRole, { ...roles.get(caseRoleId)!, id: laterRole });
      await prisma.servers.update({
        where: { guild_id: serverId },
        data: { case_role_id: laterRole },
      });
      await prisma.server_members.updateMany({
        data: {
          case_role_active: true,
          verification_status: 'pending',
          updated_by: 'later-staff',
        },
      });
      const before = await prisma.server_members.findFirstOrThrow();
      expect(await run()).toMatchObject({
        kind: 'outcome',
        outcome: {
          effect: 'held',
          resolved: false,
          case_finalized: true,
          held_reason: 'trap_role_review',
        },
      });
      expect(notifications.notifyCaptchaAttention).toHaveBeenCalledWith(
        expect.objectContaining({ id: event.id }),
        'trap_restriction_review'
      );
      await expectOriginalReceipts();
      expect(await prisma.server_members.findFirstOrThrow()).toEqual(before);
      expect(held.has(laterRole)).toBe(true);
      expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
      expect(roleManager.assignCaseRole).toHaveBeenCalledTimes(1);
      return;
    }
    if (
      scenario === 'newer snapshot' ||
      scenario === 'newer pending snapshot' ||
      scenario === 'newer case role'
    ) {
      const pending = scenario !== 'newer snapshot';
      // A later case may already own a fresh active snapshot before this receipt is retried.
      const newer = await cases.createFromDetection(
        null,
        serverId,
        userId,
        pending ? VerificationStatus.PENDING : VerificationStatus.VERIFIED
      );
      await prisma.$executeRaw`UPDATE server_members SET last_verified_at=clock_timestamp(),updated_by='later-staff'
        WHERE server_id=${serverId} AND user_id=${userId}`;
      if (scenario === 'newer case role') {
        held.set(caseRoleId, roles.get(caseRoleId)!);
        await prisma.server_members.updateMany({
          data: { case_role_active: true, verification_status: 'pending' },
        });
      }
      const audit = await prisma.server_members.findFirstOrThrow();
      const before = await prisma.role_quarantine_snapshots.create({
        data: {
          server_id: serverId,
          user_id: userId,
          verification_event_id: newer.id,
          mode: 'on',
          original_role_ids: [roleId],
          planned_role_ids: [roleId],
          removed_role_ids: [roleId],
          metadata: { owner: 'newer' },
        },
      });
      if (scenario === 'newer case role') {
        jest.mocked(notifications.notifyCaptchaAttention!).mockResolvedValueOnce(false);
        await expect(run()).rejects.toThrow('Failed to notify moderators');
        await expectOriginalReceipts();
      }
      expect(await run()).toMatchObject({
        kind: 'outcome',
        outcome: pending
          ? {
              effect: 'held',
              resolved: false,
              case_finalized: true,
              held_reason: 'other_pending_case',
            }
          : { effect: 'resolved', resolved: true },
      });
      if (pending)
        expect(notifications.notifyCaptchaAttention).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: event.id }),
          'trap_restriction_review'
        );
      await expectOriginalReceipts();
      expect(await cases.findById(newer.id)).toEqual(newer);
      expect(held.has(caseRoleId)).toBe(scenario === 'newer case role');
      expect(roleManager.assignCaseRole).toHaveBeenCalledTimes(1);
      expect(
        await prisma.role_quarantine_snapshots.findUnique({ where: { id: before.id } })
      ).toEqual(before);
      expect(await prisma.server_members.findFirstOrThrow()).toEqual(audit);
      expect(member.roles.add).not.toHaveBeenCalled();
      expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
      return;
    }
    const outcome = await run();
    if (scenario === 'competing action') {
      expect(outcome).toMatchObject({ kind: 'outcome', outcome: { resolved: false } });
      expect((await cases.findById(event.id))?.quarantine_attempt_id).toBe(
        'case-terminal-action:other'
      );
      expect(held.has(caseRoleId)).toBe(false);
      expect(roleManager.assignCaseRole).toHaveBeenCalledTimes(1);
      expect(notifications.notifyCaptchaAttention).toHaveBeenCalledWith(
        expect.objectContaining({ id: event.id }),
        'trap_compensation_failed'
      );
      return;
    }
    const duringRemoval = scenario === 'commit race' || scenario === 'linked report';
    const evidence = duringRemoval || scenario === 'report' || scenario === 'unknown kick';
    if (evidence || ['staff', 'permission', 'handoff retry'].includes(scenario)) {
      const reason =
        scenario === 'staff'
          ? 'evidence_only_pass'
          : evidence
            ? 'trap_check_held'
            : 'trap_role_review';
      expect(outcome).toMatchObject({ kind: 'outcome', outcome: { resolved: false } });
      expect(notifications.notifyCaptchaAttention).toHaveBeenCalledWith(
        expect.objectContaining({ id: event.id }),
        reason
      );
      expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(duringRemoval ? 1 : 0);
      expect(roleManager.assignCaseRole).toHaveBeenCalledTimes(duringRemoval ? 2 : 1);
      expect(held.has(caseRoleId)).toBe(true);
      const pending = await cases.findById(event.id);
      expect(pending?.status).toBe('pending');
      if (scenario === 'linked report') {
        expect(pending).toMatchObject({
          case_revision: event.case_revision + 1,
          detection_event_id: event.detection_event_id,
          metadata: { review_activity: { kind: 'evidence' } },
        });
        expect(
          await prisma.detection_events.count({
            where: { detection_type: 'user_report', latest_verification_event_id: event.id },
          })
        ).toBe(1);
      }
      if (scenario !== 'staff')
        expect(pending?.metadata).toMatchObject({
          trap_check_hold: { reason, generation: 1, challenge_id: challenge.id },
        });
      return;
    }
    expect(outcome).toMatchObject({
      kind: 'outcome',
      outcome: { effect: 'resolved', resolved: true },
    });
    expect((await cases.findById(event.id))?.status).toBe('verified');
    expect((await members.findByServerAndUser(serverId, userId))?.case_role_active).toBe(false);
    expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
    expect(held.has(roleId)).toBe(false);
    expect(member.roles.add).not.toHaveBeenCalled();
    if (scenario === 'quarantine') {
      const snapshot = await prisma.role_quarantine_snapshots.findFirstOrThrow();
      expect(snapshot).toMatchObject({
        status: 'restored',
        removed_role_ids: [roleId],
        restored_role_ids: [],
      });
      expect(await snapshots.findActiveCompletedForRestoration()).toEqual([]);
    }
  });

  async function open(mode: 'restore' | 'staff' | 'manual' = 'restore') {
    await prisma.servers.create({
      data: {
        guild_id: serverId,
        case_role_id: caseRoleId,
        verification_channel_id: '910000000000000005',
        admin_channel_id: '910000000000000006',
        settings,
      },
    });
    await prisma.users.create({ data: { discord_id: userId, username: 'Example member' } });
    await prisma.server_members.create({
      data: { server_id: serverId, user_id: userId, join_date: joinedAt, case_role_active: true },
    });
    const state = mode === 'manual' ? publish('manual', publish('staff')) : publish(mode);
    await prisma.moderation_protocols.create({
      data: { server_id: serverId, revision: currentProtocol(state).revision, state },
    });
    const detection = await prisma.detection_events.create({
      data: {
        server_id: serverId,
        user_id: userId,
        detection_type: 'honeypot_role',
        confidence: 1,
        reasons: [],
        metadata: { type: 'honeypot_role', roleId, responseMode: 'restrict' },
      },
    });
    const metadata = {
      user_snapshot: { id: userId, joined_at: joinedAt.toISOString() },
      thread_type: 'verification',
      trap_protocol_revision: 1,
      trap_case_role_id: caseRoleId,
    };
    const event = await cases.createFromDetection(
      detection.id,
      serverId,
      userId,
      VerificationStatus.PENDING,
      metadata
    );
    await prisma.verification_events.update({
      where: { id: event.id },
      data: {
        thread_id: '910000000000000007',
        notification_channel_id: '910000000000000006',
        notification_message_id: '910000000000000009',
      },
    });
    const subject = {
      serverId,
      userId,
      verificationEventId: event.id,
      caseRevision: event.case_revision,
    };
    return { subject, detection, state, metadata };
  }
  async function issue(mode: 'restore' | 'staff' = 'restore', snapshot = false) {
    const fixture = await open(mode);
    const { subject } = fixture;
    if (snapshot)
      await prisma.role_quarantine_snapshots.create({
        data: {
          server_id: serverId,
          user_id: userId,
          verification_event_id: subject.verificationEventId,
          mode: 'on',
          original_role_ids: [roleId],
          planned_role_ids: [roleId],
          removed_role_ids: [roleId],
        },
      });
    const review = await challenges.reviewTrapCheck({ ...subject, phase: 'issue' });
    if (review.outcome !== 'send_check') throw new Error(review.reason);
    const trap = review.binding;
    const input = {
      ...subject,
      provider: trap.method,
      methodRevision: trap.methodRevision,
      trap,
      requestSource: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
      passEffect: trap.passEffect,
      tokenHash: 'trap-generation-1',
      expiresAt: new Date(Date.now() + 3600000),
    };
    const challenge = await challenges.create(input);
    const target = { ...subject, challengeId: challenge.id, generation: challenge.generation };
    return { ...fixture, challenge, trap, target, input };
  }
  async function pass(mode: 'restore' | 'staff' = 'restore', snapshot = false) {
    const fixture = await issue(mode, snapshot);
    const { challenge, trap, target, subject } = fixture;
    expect(await challenges.recordDelivery(challenge.id, 1, trap)).toBe(true);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE captcha_challenges SET status='passed', passed_at=now(),updated_at=now() WHERE id=${challenge.id}::uuid`;
      await tx.$executeRaw`INSERT INTO captcha_challenge_attempts
        (captcha_challenge_id,generation,submission_number,idempotency_key,validation_state,
        provider_success,discord_user_id,validated_at,consumes_submission)
        VALUES(${challenge.id}::uuid,1,1,'first','passed',true,${userId},now(),false)`;
    });
    const releaseAttemptId = 'bound-attempt';
    if (mode === 'restore')
      await cases.patchMetadata(
        subject.verificationEventId,
        {
          trap_release: trapReleaseMarker(
            trap,
            challenge.id,
            challenge.generation,
            releaseAttemptId
          ),
        },
        {
          expectedCaseRevision: subject.caseRevision,
          expectedTrapRelease: null,
          expectedTrapPass: challenge,
        }
      );
    const completion = {
      releaseAttemptId,
      id: subject.verificationEventId,
      serverId,
      userId,
      expectedCaseRevision: subject.caseRevision,
      challengeId: target.challengeId,
      generation: 1,
      resolvedAt: new Date(),
      resolvedBy: 'drasil:captcha',
      trap,
    };
    return { ...fixture, completion, target: { ...target, releaseAttemptId } };
  }

  it('shows the current delivery state in both staff reads without erasing a failed generation', async () => {
    const { subject, challenge, trap } = await issue();
    const id = subject.verificationEventId;
    const failure = { effect: 'delivery_failed', challenge_id: challenge.id, generation: 1 };
    expect(await challenges.recordDeliveryFailure(challenge.id, 1, 'discord_delivery_failed')).toBe(
      true
    );
    await cases.patchMetadata(id, { trap_check: failure });

    async function queue() {
      const events = await cases.findReviewablePendingByServer(serverId);
      const selected = await cases.findById(id, { includeReviewCheck: true });
      expect(JSON.stringify(events[0])).toBe(JSON.stringify(selected));
      expect(selected?.metadata).toMatchObject({ trap_check: failure });
      expect(selected?.captcha_challenges).not.toHaveProperty('link_token_hash');
      return pendingCaseReviews(serverId, events, getCaseReviewReminderSettings(), Date.now());
    }
    expect((await queue()).actionable[0].reason).toBe('check_delivery');

    const retry = await challenges.retry({
      ...subject,
      provider: trap.method,
      methodRevision: trap.methodRevision,
      requestSource: CaptchaChallengeRequestSource.MODERATOR,
      passEffect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      requestedBy: '910000000000000008',
      tokenHash: 'moderator-retry',
      expiresAt: new Date(Date.now() + 3600000),
      expectedChallengeId: challenge.id,
      expectedGeneration: 1,
    });
    expect(await challenges.recordDelivery(retry.id, retry.generation)).toBe(true);
    expect((await queue()).waiting).toHaveLength(1);
  });

  it.each([
    ['dismissed', { observed_action: 'dismiss' }, 'send_check'],
    [
      'resolved',
      {
        automatic_moderation_response: {
          action: 'notify',
          outcome: 'notified',
          updatedAt: joinedAt.toISOString(),
          failures: [],
          caseId: null,
          attention: 'resolved',
        },
      },
      'send_check',
    ],
    ['malformed', { automatic_moderation_response: { attention: 'resolved' } }, 'staff'],
    ['unknown', { observed_action: 'untrusted' }, 'staff'],
    ['open', { observed_action: 'open_case' }, 'staff'],
  ] as const)(
    'checks the status of an earlier %s alert before sending',
    async (_, metadata, outcome) => {
      const { subject } = await open();
      await prisma.detection_events.create({
        data: {
          server_id: serverId,
          user_id: userId,
          detection_type: 'suspicious_content',
          confidence: 1,
          reasons: [],
          metadata,
        },
      });
      expect(await challenges.reviewTrapCheck({ ...subject, phase: 'issue' })).toMatchObject({
        outcome,
      });
    }
  );

  it('keeps a claimed kick open until a matching moderator action confirms it', async () => {
    const { subject, detection } = await open();
    const alert = await signal('suspicious_content');
    const events = new DetectionEventsRepository(prisma);
    const claim = await events.claimObservedAction(alert.id, {
      observed_action: 'kick',
      observed_action_by: 'moderator',
      observed_action_at: joinedAt.toISOString(),
    });
    expect(claim).not.toBeNull();
    const review = () => challenges.reviewTrapCheck({ ...subject, phase: 'issue' });
    expect(await review()).toMatchObject({ outcome: 'staff' });
    const receipt = {
      server_id: serverId,
      user_id: userId,
      detection_event_id: alert.id,
      admin_id: 'moderator',
      action_type: 'kick',
    } as const;
    await prisma.admin_actions.createMany({
      data: [
        { ...receipt, detection_event_id: detection.id },
        { ...receipt, admin_id: 'another-moderator' },
        { ...receipt, action_at: new Date(joinedAt.getTime() - 1000) },
        { ...receipt, action_type: 'verify' },
      ],
    });
    expect(await review()).toMatchObject({ outcome: 'staff' });
    await prisma.admin_actions.create({ data: receipt });
    expect(await review()).toMatchObject({ outcome: 'send_check' });
  });

  it('fences another release, a stale generation and a delayed worker holding weaker evidence', async () => {
    const { subject, challenge, trap, target, completion } = await pass();
    const id = subject.verificationEventId;
    const marker = trapReleaseMarker(trap, challenge.id, 1, completion.releaseAttemptId);
    const guarded = {
      expectedCaseRevision: subject.caseRevision,
      expectedTrapPass: challenge,
      expectedTrapHold: null,
      expectedTrapRelease: marker,
    };
    expect(
      await cases.patchMetadata(
        id,
        { trap_release: marker },
        { ...guarded, expectedTrapRelease: null }
      )
    ).toBeNull();
    expect(
      await challenges.reviewTrapCheck({ ...target, phase: 'pass', releaseAttemptId: 'another' })
    ).toMatchObject({ outcome: 'staff' });
    const urgent = {
      challenge_id: challenge.id,
      generation: 1,
      effect: 'held',
      reason: 'trap_compensation_failed',
    };
    expect(
      await cases.patchMetadata(
        id,
        { trap_check_hold: urgent },
        { ...guarded, expectedTrapPass: { id: challenge.id, generation: 2 } }
      )
    ).toBeNull();
    expect(await cases.patchMetadata(id, { trap_check_hold: urgent }, guarded)).not.toBeNull();
    expect(
      await cases.patchMetadata(
        id,
        { trap_check_hold: { ...urgent, reason: 'trap_check_held' } },
        guarded
      )
    ).toBeNull();
    expect((await cases.findById(id))?.metadata).toMatchObject({ trap_check_hold: urgent });
    expect(await cases.completeCaptchaVerification(completion)).toBeNull();
  });

  it('retires a passed check and its hold on reopen, preserving original evidence', async () => {
    const { subject, challenge } = await pass();
    const id = subject.verificationEventId;
    const hold = {
      challenge_id: challenge.id,
      generation: 1,
      effect: 'held',
      reason: 'trap_compensation_failed',
    };
    await cases.patchMetadata(id, {
      unrelated: 123,
      trap_check_hold: hold,
      trap_check: { challenge_id: challenge.id, generation: 1, effect: 'delivered' },
    });
    await prisma.verification_events.update({
      where: { id },
      data: { status: 'verified', resolved_at: new Date() },
    });
    await cases.reopen(id);
    const reopened = await cases.findById(id, { includeReviewCheck: true });
    expect(
      await cases.patchMetadata(
        id,
        { trap_check_hold: hold },
        {
          expectedCaseRevision: reopened!.case_revision,
          expectedTrapPass: challenge,
          expectedTrapHold: null,
        }
      )
    ).toBeNull();
    expect(reopened?.metadata).not.toHaveProperty('trap_check_hold');
    expect(reopened?.metadata).not.toHaveProperty('trap_check');
    expect(reopened?.metadata).toMatchObject({
      unrelated: 123,
      trap_review_history: [{ trap_check_hold: hold }],
    });
    expect((await challenges.findById(challenge.id))?.status).toBe('passed');
    expect(
      pendingCaseReviews(serverId, [reopened!], getCaseReviewReminderSettings(), Date.now())
        .actionable
    ).toEqual([]);
  });

  it('merges a staff receipt only into its original pending hold', async () => {
    const {
      subject: { verificationEventId: id },
    } = await open();
    const hold = { decision: 'staff', effect: 'held', staff_notice: 'unconfirmed' };
    const patch = { trap_check_hold: hold };
    expect(await cases.patchMetadata(id, patch, { expectedTrapHold: null })).not.toBeNull();
    expect(await cases.patchMetadata(id, patch, { expectedTrapHold: null })).toBeNull();
    await cases.patchMetadata(id, { review_owner_id: 'owner' });
    const receipt = { ...hold, staff_notice: 'failed' };
    const recorded = await cases.patchMetadata(
      id,
      { trap_check_hold: receipt },
      { expectedTrapHold: hold }
    );
    expect(recorded?.metadata).toMatchObject({
      trap_check_hold: receipt,
      review_owner_id: 'owner',
    });
    const later = { effect: 'held', reason: 'trap_compensation_failed' };
    await cases.patchMetadata(id, { trap_check_hold: later });
    expect(await cases.patchMetadata(id, patch, { expectedTrapHold: receipt })).toBeNull();
    await prisma.verification_events.update({ where: { id }, data: { resolved_at: new Date() } });
    expect(await cases.patchMetadata(id, patch, { expectedTrapHold: later })).toBeNull();
    expect((await cases.findById(id))?.metadata).toMatchObject({ trap_check_hold: later });
  });

  it('records an unchanged delivered trap-only decision and commits once', async () => {
    const { target, completion, challenge } = await pass();
    expect(challenge.pass_effect).toBe(CaptchaChallengePassEffect.VERIFY_TRAP_ONLY);
    expect(
      await prisma.$queryRaw`SELECT c.requested_at<=c.delivered_at AS issued_before_delivery,
      c.delivered_at<=a.created_at AS delivered_before_attempt, a.validated_at=c.passed_at AS bound
      FROM captcha_challenges c JOIN captcha_challenge_attempts a ON c.id=a.captcha_challenge_id`
    ).toEqual([{ issued_before_delivery: true, delivered_before_attempt: true, bound: true }]);
    expect(await challenges.reviewTrapCheck({ ...target, phase: 'pass' })).toMatchObject({
      outcome: 'restore',
    });
    expect(
      await cases.completeCaptchaVerification({ ...completion, releaseAttemptId: 'later-attempt' })
    ).toBeNull();
    expect(
      await cases.completeCaptchaVerification({ ...completion, releaseAttemptId: undefined })
    ).toBeNull();
    const { trap, ...withoutBinding } = completion;
    expect(await cases.completeCaptchaVerification(withoutBinding)).toBeNull();
    expect(
      await cases.completeCaptchaVerification({
        ...completion,
        trap: { ...trap, caseRoleId: roleId },
      })
    ).toBeNull();
    expect(await cases.completeCaptchaVerification(completion)).toMatchObject({
      status: 'verified',
      resolved_by: 'drasil:captcha',
      metadata: {
        captcha_resolution: { challenge_id: challenge.id, generation: 1, protocol_revision: 1 },
      },
    });
    expect(await prisma.server_members.findFirstOrThrow()).toMatchObject({
      verification_status: 'verified',
      case_role_active: false,
      updated_by: 'drasil:captcha',
    });
    expect(
      await prisma.$queryRaw`
      SELECT v.resolved_at=m.last_verified_at AND v.resolved_at=m.last_status_change AND v.resolved_at>=c.passed_at AS committed
      FROM verification_events v JOIN server_members m ON m.server_id=v.server_id AND m.user_id=v.user_id
      JOIN captcha_challenges c ON c.verification_event_id=v.id WHERE v.id=${completion.id}::uuid`
    ).toEqual([{ committed: true }]);
    expect(await cases.completeCaptchaVerification(completion)).toBeNull();
  });

  it('settles the exact trap-only removal before the restoration sweep can discover it', async () => {
    const { completion } = await pass('restore', true);
    expect(await cases.completeCaptchaVerification(completion)).toMatchObject({
      status: 'verified',
    });
    await changeSettings({ role_gate_enabled: false });
    const snapshots = new RoleQuarantineSnapshotRepository(prisma);
    expect(await snapshots.findActiveCompletedForRestoration()).toEqual([]);
    expect(await prisma.role_quarantine_snapshots.findFirst()).toMatchObject({
      status: 'restored',
      restored_role_ids: [],
      metadata: { restore_skipped_roles: [{ role_id: roleId }] },
    });
  });
  it('sends for staff review without borrowing join or later restoration authority', async () => {
    const { target, completion, challenge, state } = await pass('staff');
    expect(challenge.pass_effect).toBe(CaptchaChallengePassEffect.EVIDENCE_ONLY);
    expect(await challenges.reviewTrapCheck({ ...target, phase: 'pass' })).toMatchObject({
      outcome: 'staff',
    });
    await prisma.moderation_protocols.update({
      where: { server_id: serverId },
      data: { revision: 2, state: publish('restore', state) },
    });
    expect(await cases.completeCaptchaVerification(completion)).toBeNull();
  });

  it('requires a published rule and the captured initial revision even before issuance', async () => {
    const { subject, metadata } = await open('manual');
    const input = { ...subject, phase: 'issue' as const };
    expect(await challenges.reviewTrapCheck(input)).toMatchObject({ outcome: 'staff' });
    await prisma.moderation_protocols.deleteMany({ where: { server_id: serverId } });
    expect(await challenges.reviewTrapCheck(input)).toMatchObject({ outcome: 'staff' });
    await prisma.moderation_protocols.create({
      data: { server_id: serverId, revision: 1, state: publish('restore') },
    });
    await prisma.verification_events.update({
      where: { id: subject.verificationEventId },
      data: { metadata: { ...metadata, trap_protocol_revision: null } },
    });
    expect(await challenges.reviewTrapCheck(input)).toMatchObject({ outcome: 'staff' });
  });

  it.each([
    'observed detection',
    'unrelated queue item',
    'newly admitted report',
    'untargeted intake',
  ] as const)(
    'serializes a concurrent report writer before resolving a trap case with %s',
    async (scenario) => {
      const { completion } = await pass();
      const reporter = '910000000000000080';
      await prisma.users.create({ data: { discord_id: reporter, username: 'Example reporter' } });
      const intake = await prisma.report_intakes.create({
        data: {
          server_id: serverId,
          reporter_id: reporter,
          status: scenario === 'observed detection' ? 'submitted' : 'collecting_evidence',
          thread_id: 'report-thread',
          confirmed_target_user_id: scenario === 'observed detection' ? userId : null,
        },
      });
      const detection =
        scenario === 'observed detection'
          ? await prisma.detection_events.create({
              data: {
                server_id: serverId,
                user_id: userId,
                detection_type: 'user_report',
                confidence: 1,
                reasons: [],
                metadata: { reportIntakeId: intake.id },
              },
            })
          : null;
      let resolution!: ReturnType<VerificationEventRepository['completeCaptchaVerification']>;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM report_intakes WHERE id=${intake.id}::uuid FOR UPDATE`;
        resolution = cases.completeCaptchaVerification(completion);
        void resolution.catch(() => undefined);
        // Observe the other transaction waiting on this writer before taking the next lock.
        let waiting = false;
        for (let i = 0; i < 100 && !waiting; i++) {
          const rows = await tx.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS(SELECT 1 FROM pg_locks
              WHERE NOT granted AND pid<>pg_backend_pid() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`;
          waiting = rows[0].waiting;
        }
        expect(waiting).toBe(true);
        if (detection) {
          await tx.$executeRaw`UPDATE detection_events SET metadata=metadata||'{"observed_action":"open_case"}'::jsonb WHERE id=${detection.id}::uuid`;
        } else if (scenario === 'unrelated queue item') {
          await tx.moderation_queue_items.create({
            data: {
              server_id: serverId,
              user_id: reporter,
              item_type: 'report_thread_attention',
              report_intake_id: intake.id,
              source_thread_id: intake.thread_id,
            },
          });
        } else {
          await tx.report_intakes.create({
            data: {
              server_id: serverId,
              reporter_id: reporter,
              status: scenario === 'untargeted intake' ? 'collecting_evidence' : 'submitted',
              confirmed_target_user_id: scenario === 'untargeted intake' ? null : userId,
            },
          });
        }
      });
      const result = await resolution;
      if (scenario === 'unrelated queue item') {
        expect(result?.status).toBe(VerificationStatus.VERIFIED);
        expect(
          await prisma.moderation_queue_items.count({ where: { report_intake_id: intake.id } })
        ).toBe(1);
      } else {
        expect(result).toBeNull();
        expect((await cases.findById(completion.id))?.status).toBe(VerificationStatus.PENDING);
      }
    }
  );

  const mutations = {
    'missing evidence': async ({ detection }: Fixture) => {
      await prisma.detection_events.update({
        where: { id: detection.id },
        data: { latest_verification_event_id: null },
      });
    },
    'wrong trap': async ({ detection }: Fixture) => {
      await prisma.detection_events.update({
        where: { id: detection.id },
        data: { metadata: { type: 'honeypot_role', roleId: caseRoleId, responseMode: 'restrict' } },
      });
    },
    'linked signal': async ({ subject }: Fixture) => {
      await signal('suspicious_content', subject.verificationEventId);
    },
    'unlinked report': async () => {
      await signal('user_report');
    },
    'unlinked concern': async () => {
      await signal('admin_flag');
    },
    'outstanding intake': async () => {
      await prisma.report_intakes.create({
        data: {
          server_id: serverId,
          reporter_id: userId,
          confirmed_target_user_id: userId,
          status: 'submitted',
        },
      });
    },
    'additional quarantine work': async ({ subject }: Fixture) => {
      await prisma.role_quarantine_snapshots.create({
        data: {
          server_id: serverId,
          user_id: userId,
          verification_event_id: subject.verificationEventId,
          mode: 'on',
          original_role_ids: [roleId, caseRoleId],
          planned_role_ids: [roleId, caseRoleId],
          removed_role_ids: [roleId, caseRoleId],
        },
      });
    },
    'another pending case': async () => {
      await cases.createFromDetection(null, serverId, userId, VerificationStatus.PENDING);
    },
    'reopened case': async ({ subject }: Fixture) => {
      await prisma.verification_events.update({
        where: { id: subject.verificationEventId },
        data: { case_revision: { increment: 1 } },
      });
    },
    'new membership': async () => {
      await prisma.server_members.updateMany({ data: { join_date: new Date() } });
    },
    'mismatched applied role': async ({ metadata, subject }: Fixture) => {
      await prisma.verification_events.update({
        where: { id: subject.verificationEventId },
        data: { metadata: { ...metadata, trap_case_role_id: roleId } },
      });
    },
    'unconfirmed role': async () => {
      await prisma.server_members.updateMany({ data: { case_role_active: false } });
    },
    'case action in progress': async ({ subject }: Fixture) => {
      await prisma.verification_events.update({
        where: { id: subject.verificationEventId },
        data: { containment_status: 'in_progress', quarantine_attempt_id: 'other' },
      });
    },
    'revised rule': async ({ state }: Fixture) => {
      await prisma.moderation_protocols.update({
        where: { server_id: serverId },
        data: { revision: 2, state: publish('staff', state) },
      });
    },
    'disabled check': async () => {
      await changeSettings({ captcha_mode: 'off' });
    },
    'disabled method': async () => {
      await changeSettings({ captcha_method: 'none' });
    },
    'method revision': async () => {
      await changeSettings({ captcha_method_revision: 3 });
    },
    'disabled role gate': async () => {
      await changeSettings({ role_gate_enabled: false });
    },
    'observed-only policy': async () => {
      await changeSettings({ honeypot_role_response_mode: 'notify_only' });
    },
  };
  type Fixture = Awaited<ReturnType<typeof open>>;
  async function changeSettings(patch: Record<string, string | number | boolean>) {
    await prisma.servers.update({
      where: { guild_id: serverId },
      data: { settings: { ...settings, ...patch } },
    });
  }
  async function signal(type: DetectionType | `${DetectionType}`, caseId?: string) {
    return prisma.detection_events.create({
      data: {
        user_id: userId,
        server_id: serverId,
        detection_type: type,
        latest_verification_event_id: caseId,
        confidence: 1,
        reasons: [],
      },
    });
  }
  it.each(Object.entries(mutations))('blocks issuance with %s', async (_name, mutate) => {
    const fixture = await open();
    const { subject } = fixture;
    const initial = await challenges.reviewTrapCheck({ ...subject, phase: 'issue' });
    if (initial.outcome !== 'send_check') throw new Error(initial.reason);
    await mutate(fixture);
    expect(
      await challenges.reviewTrapCheck({ ...subject, phase: 'issue' }, initial.binding)
    ).toMatchObject({ outcome: 'staff' });
    await expect(
      challenges.create({
        ...subject,
        provider: 'turnstile',
        methodRevision: 2,
        trap: initial.binding,
        requestSource: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
        passEffect: initial.binding.passEffect,
        tokenHash: 'refused',
        expiresAt: new Date(Date.now() + 60000),
      })
    ).rejects.toThrow();
    expect(await prisma.captcha_challenges.count()).toBe(0);
  });
  it.each(Object.entries(mutations))(
    'rechecks %s at pass and final write',
    async (_name, mutate) => {
      const fixture = await pass();
      await mutate(fixture);
      expect(await challenges.reviewTrapCheck({ ...fixture.target, phase: 'pass' })).toMatchObject({
        outcome: 'staff',
      });
      expect(await cases.completeCaptchaVerification(fixture.completion)).toBeNull();
      expect((await cases.findById(fixture.completion.id))?.status).toBe(
        VerificationStatus.PENDING
      );
    }
  );
  it.each([
    'undelivered',
    'failed',
    'no attempt',
    'wrong member',
    'failed earlier',
    'wrong generation',
    'missing receipt',
    'stale phase',
    'failed provider',
    'missing prior attempt',
    'attempt before delivery',
  ])('rejects %s at release', async (reason) => {
    const { target, completion } = await pass();
    if (reason === 'no attempt') await prisma.captcha_challenge_attempts.deleteMany();
    if (reason === 'failed provider')
      await prisma.captcha_challenge_attempts.updateMany({
        data: { provider_error_codes: ['failed'] },
      });
    if (reason === 'attempt before delivery') {
      expect(
        await prisma.$executeRaw`
        UPDATE captcha_challenge_attempts a
        SET created_at = c.delivered_at - interval '1 second'
        FROM captcha_challenges c
        WHERE a.captcha_challenge_id = c.id AND c.id = ${target.challengeId}::uuid
      `
      ).toBe(1);
    }
    if (reason === 'missing prior attempt')
      await prisma.captcha_challenge_attempts.updateMany({ data: { submission_number: 2 } });
    if (reason === 'wrong member')
      await prisma.captcha_challenge_attempts.updateMany({ data: { discord_user_id: serverId } });
    if (reason === 'wrong generation')
      await prisma.captcha_challenge_attempts.updateMany({ data: { generation: 2 } });
    if (reason === 'failed earlier')
      await prisma.captcha_challenges.updateMany({ data: { submission_count: 1 } });
    if (reason === 'undelivered')
      await prisma.captcha_challenges.updateMany({ data: { delivered_at: null } });
    if (reason === 'failed')
      await prisma.captcha_challenges.updateMany({
        data: { delivery_error_code: 'discord_delivery_failed' },
      });
    if (reason === 'missing receipt') await prisma.captcha_challenge_requests.deleteMany();
    if (reason === 'stale phase')
      await prisma.captcha_challenges.updateMany({
        data: { status: CaptchaChallengeStatus.CANCELLED },
      });
    expect(await challenges.reviewTrapCheck({ ...target, phase: 'pass' })).toMatchObject({
      outcome: 'staff',
    });
    expect(await cases.completeCaptchaVerification(completion)).toBeNull();
  });

  it('rejects a late delivery acknowledgement after an intervening report', async () => {
    const { challenge, trap, target } = await issue();
    expect(await challenges.reviewTrapCheck({ ...target, phase: 'delivery' })).toMatchObject({
      outcome: 'send_check',
    });
    await signal('user_report');
    expect(await challenges.recordDelivery(challenge.id, 1, trap)).toBe(false);
    expect((await challenges.findById(challenge.id))?.delivered_at).toBeNull();
  });
});
