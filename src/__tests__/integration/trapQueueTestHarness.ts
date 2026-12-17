import type { Client, GuildMember, User } from 'discord.js';
import type { IConfigService } from '../../config/ConfigService';
import type { IThreadManager } from '../../services/ThreadManager';
import type { INotificationManager } from '../../services/NotificationManager';
import type { IRoleManager } from '../../services/RoleManager';
import { createCaptchaCompletionStore } from '@drasil/application/postgres';
import { createBotDelegationDatabase } from '../../application/adapters/delegationDatabase';
import { createBotCaptchaRuntime } from '../../application/adapters/captcha';
import { trapFixture, trapMember } from '../fakes/trapMember';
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
import { UserModerationService } from '../../services/UserModerationService';
import { SecurityActionService } from '../../services/SecurityActionService';
import { CaptchaChallengeService } from '../../services/CaptchaChallengeService';
import * as readiness from '../../services/captcha/readiness';
import * as links from '../../utils/publicWebLinks';
import { VerificationStatus, type VerificationEvent } from '../../repositories/types';
import {
  caseRoleId,
  settings,
  serverId,
  publish,
  roleId,
  userId,
  setupTrapChecks,
} from './trapCheckTestHarness';

type TrapQueueScenario =
  | 'restore'
  | 'quarantine'
  | 'staff'
  | 'report'
  | 'permission'
  | 'delivery'
  | 'delivery race'
  | 'recovery'
  | 'newer snapshot'
  | 'newer pending snapshot'
  | 'newer case role'
  | 'newer restriction'
  | 'commit race'
  | 'linked report'
  | 'competing action'
  | 'unknown kick'
  | 'handoff retry'
  | 'interrupted release'
  | 'interrupted release then changed rule'
  | 'interrupted release then rejoin';
export function setupTrapQueue() {
  const { getContext, signal } = setupTrapChecks();
  async function issueTrapChallenge(scenario: TrapQueueScenario) {
    const { prisma, cases, challenges } = getContext();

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
        const caseRole = roles.get(caseRoleId);
        if (!caseRole) throw new Error('Missing trap case role');
        held.set(caseRoleId, caseRole);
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
    return {
      prisma,
      cases,
      challenges,
      binding,
      member,
      held,
      permission,
      roles,
      config,
      client,
      threads,
      notifications,
      roleManager,
      requests,
      moderation,
      captcha,
      actions,
      event,
      challenge,
      detections,
      members,
      snapshots,
    };
  }
  async function passTrapChallenge(scenario: TrapQueueScenario) {
    const issued = await issueTrapChallenge(scenario);
    const {
      prisma,
      cases,
      challenges,
      client,
      config,
      requests,
      captcha,
      threads,
      notifications,
      moderation,
      binding,
      event,
      challenge,
    } = issued;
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
    async function interruptThreadClosure() {
      threads.resolveVerificationThread.mockRejectedValueOnce(new Error('Thread unavailable'));
      await expect(run()).rejects.toThrow('Thread unavailable');
    }
    return { ...issued, run, expectOriginalReceipts, interruptThreadClosure };
  }
  return { issueTrapChallenge, passTrapChallenge, signal };
}
