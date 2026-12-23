import type { Client, Guild } from 'discord.js';
import { createBotCaseActions } from '../../application/adapters/cases';
import type { IConfigService } from '../../config/ConfigService';
import { CaseAutoDismissalRepository } from '../../repositories/CaseAutoDismissalRepository';
import { AdminActionRepository } from '../../repositories/AdminActionRepository';
import { DetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { RoleQuarantineSnapshotRepository } from '../../repositories/RoleQuarantineSnapshotRepository';
import { ServerMemberRepository } from '../../repositories/ServerMemberRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { AdminActionType, VerificationStatus, type Server } from '../../repositories/types';
import { AdminActionService } from '../../services/AdminActionService';
import type { ISecurityActionService } from '../../services/SecurityActionService';
import { StaleCaseDismissalService } from '../../services/StaleCaseDismissalService';
import { UserModerationService } from '../../services/UserModerationService';
import { userModerationManagers } from '../fakes/moderationMocks';
import { getPrismaClient } from '../testDb';

const suite = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;
const serverId = 'auto-dismiss-guild';
const userId = '123456789012345678';

suite('inactivity closures (integration)', () => {
  async function pendingCase(user = userId) {
    const prisma = getPrismaClient();
    await new ServerRepository(prisma).getOrCreateServer(serverId);
    await prisma.servers.update({
      where: { guild_id: serverId },
      data: {
        settings: {
          case_auto_dismiss_policy_seen: POLICY.seen,
          case_auto_dismiss_policy_since: POLICY.since,
        },
      },
    });
    await new UserRepository(prisma).getOrCreateUser(user, 'synthetic');
    const cases = new VerificationEventRepository(prisma);
    const created = await cases.createFromDetection(
      null,
      serverId,
      user,
      VerificationStatus.PENDING
    );
    await warn(created.id);
    return { prisma, cases, repository: new CaseAutoDismissalRepository(prisma), created };
  }

  const POLICY = { seen: 'true:30', since: '2026-10-20T00:00:00.000Z' };
  const ACTIVITY = new Date('2026-10-01T00:00:00Z');
  const WARNED = new Date('2026-10-24T00:00:00Z');

  /** Stores the delivered warning that a claim must match. */
  async function warn(id: string, activity = ACTIVITY, warned = WARNED): Promise<void> {
    const prisma = getPrismaClient();
    const current = await prisma.verification_events.findUniqueOrThrow({ where: { id } });
    await prisma.verification_events.update({
      where: { id },
      data: {
        metadata: {
          ...(current.metadata as Record<string, unknown>),
          stale_dismissal: { warned_at: warned.toISOString(), activity_at: activity.toISOString() },
        },
      },
    });
  }

  const claimFor = (
    id: string,
    revision = 0,
    lastActivityAt = ACTIVITY,
    warnedAt: Date | null = WARNED,
    warningException: string | null = null
  ) => ({
    serverId,
    userId,
    startedAt: new Date(),
    policy: POLICY,
    cases: [{ id, revision, lastActivityAt, warnedAt, warningException }],
  });

  it('stores an unwarned closure with its exception and no warning time', async () => {
    const { prisma, repository, created } = await pendingCase();
    await prisma.verification_events.update({ where: { id: created.id }, data: { metadata: {} } });

    const claimed = await repository.claim(
      claimFor(created.id, 0, ACTIVITY, null, 'rollout_backlog')
    );

    expect(claimed).toEqual([
      expect.objectContaining({ warned_at: null, warning_exception: 'rollout_backlog' }),
    ]);
    expect(
      await repository.claim(claimFor(created.id, 0, ACTIVITY, null, 'rollout_backlog'))
    ).toBeNull();
  });

  it('rejects an unwarned claim once a warning for the same activity has been recorded', async () => {
    const { prisma, repository, created } = await pendingCase();

    expect(
      await repository.claim(claimFor(created.id, 0, ACTIVITY, null, 'rollout_backlog'))
    ).toBeNull();
    expect(await prisma.case_auto_dismissals.count()).toBe(0);
    expect(
      await repository.claim(claimFor(created.id, 0, ACTIVITY, WARNED, 'rollout_backlog'))
    ).toEqual([
      expect.objectContaining({ warned_at: WARNED, warning_exception: 'rollout_backlog' }),
    ]);
  });

  it('rejects an unwarned claim after activity since planning', async () => {
    const { prisma, repository, created } = await pendingCase();
    await prisma.verification_events.update({
      where: { id: created.id },
      data: { metadata: { staff_activity_at: '2026-11-02T00:00:00.000Z' } },
    });

    expect(
      await repository.claim(claimFor(created.id, 0, ACTIVITY, null, 'rollout_backlog'))
    ).toBeNull();
  });

  it('refuses a row with neither a warning time nor an exception', async () => {
    const { prisma, repository, created } = await pendingCase();
    await prisma.verification_events.update({ where: { id: created.id }, data: { metadata: {} } });

    await expect(repository.claim(claimFor(created.id, 0, ACTIVITY, null, null))).rejects.toThrow();
    expect(await prisma.case_auto_dismissals.count()).toBe(0);
  });

  it('claims an unchanged case but not after staff or moderator activity since planning', async () => {
    const { prisma, repository, created } = await pendingCase();
    const staff = await pendingCase('223456789012345678');
    await prisma.verification_events.update({
      where: { id: staff.created.id },
      data: {
        metadata: {
          stale_dismissal: { warned_at: WARNED.toISOString(), activity_at: ACTIVITY.toISOString() },
          staff_activity_at: '2026-11-02T00:00:00.000Z',
        },
      },
    });
    const moderated = await pendingCase('323456789012345678');
    await prisma.admin_actions.create({
      data: {
        server_id: serverId,
        user_id: '323456789012345678',
        admin_id: '987654321098765432',
        verification_event_id: moderated.created.id,
        action_type: AdminActionType.OPEN_CASE,
        action_at: new Date('2026-11-03T00:00:00.123456Z'),
      },
    });
    const claimForUser = (id: string, user: string) => ({ ...claimFor(id), userId: user });

    expect(await repository.claim(claimForUser(staff.created.id, '223456789012345678'))).toBeNull();
    expect(
      await repository.claim(claimForUser(moderated.created.id, '323456789012345678'))
    ).toBeNull();
    expect(await prisma.case_auto_dismissals.count()).toBe(0);
    expect(await repository.claim(claimFor(created.id))).toHaveLength(1);
  });

  it('rejects a claim when moderation work was queued for the case after planning', async () => {
    const { prisma, repository, created } = await pendingCase();
    await prisma.moderation_action_requests.create({
      data: {
        server_id: serverId,
        action_type: 'ban_case_user',
        target_user_id: userId,
        actor_id: '987654321098765432',
        actor_surface: 'web',
        verification_event_id: created.id,
        idempotency_key: 'auto-dismiss-queued-ban',
      },
    });

    expect(await repository.claim(claimFor(created.id))).toBeNull();
    expect(await prisma.case_auto_dismissals.count()).toBe(0);
  });

  it('rejects a claim after the policy was turned off or changed since planning', async () => {
    const { prisma, repository, created } = await pendingCase();
    await prisma.servers.update({
      where: { guild_id: serverId },
      data: { settings: { ...POLICY, case_auto_dismiss_enabled: false } },
    });

    expect(await repository.claim(claimFor(created.id))).toBeNull();
    expect(await prisma.case_auto_dismissals.count()).toBe(0);
  });

  it('rejects a claim whose warning no longer matches the stored warning', async () => {
    const { repository, created } = await pendingCase();
    await warn(created.id, ACTIVITY, new Date('2026-10-25T00:00:00Z'));
    expect(await repository.claim(claimFor(created.id))).toBeNull();
  });

  it('lets exactly one of two racing claims own the case epoch', async () => {
    const { repository, created } = await pendingCase();
    const results = await Promise.all([
      repository.claim(claimFor(created.id)),
      repository.claim(claimFor(created.id)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await getPrismaClient().case_auto_dismissals.count()).toBe(1);
  });

  it('rejects a claim for a changed revision, a resolved case or a partial case set', async () => {
    const { prisma, repository, created, cases } = await pendingCase();
    expect(await repository.claim(claimFor(created.id, 1))).toBeNull();
    const second = await cases.createFromDetection(
      null,
      serverId,
      userId,
      VerificationStatus.PENDING
    );
    expect(await repository.claim(claimFor(created.id))).toBeNull();
    await prisma.verification_events.update({
      where: { id: second.id },
      data: { status: VerificationStatus.VERIFIED },
    });
    await prisma.verification_events.update({
      where: { id: created.id },
      data: { quarantine_attempt_id: 'terminal:other' },
    });
    expect(await repository.claim(claimFor(created.id))).toBeNull();
    await prisma.verification_events.update({
      where: { id: created.id },
      data: { quarantine_attempt_id: null, status: VerificationStatus.CLOSED_NO_ACTION },
    });
    expect(await repository.claim(claimFor(created.id))).toBeNull();
  });

  it('never repeats an epoch but allows a later one for the same revision', async () => {
    const { repository, created } = await pendingCase();
    const [first] = (await repository.claim(claimFor(created.id))) ?? [];
    await repository.complete([first.id], 'failed', { case_open: true }, new Date());
    expect(await repository.claim(claimFor(created.id))).toBeNull();
    const later = new Date('2026-11-01T00:00:00Z');
    await warn(created.id, later);
    expect(await repository.claim(claimFor(created.id, 0, later))).toHaveLength(1);
  });

  it('reads moderator activity, linked detections and blocking work in one query', async () => {
    // Arrange
    const { prisma, repository, created } = await pendingCase();
    const human = new Date('2026-11-05T00:00:00Z');
    await prisma.admin_actions.createMany({
      data: [
        {
          server_id: serverId,
          user_id: userId,
          admin_id: '987654321098765432',
          verification_event_id: created.id,
          action_type: AdminActionType.REOPEN,
          action_at: human,
        },
        {
          server_id: serverId,
          user_id: userId,
          admin_id: 'drasil:captcha',
          verification_event_id: created.id,
          action_type: AdminActionType.VERIFY,
          action_at: new Date('2026-11-20T00:00:00Z'),
        },
      ],
    });
    const detection = await prisma.detection_events.create({
      data: {
        server_id: serverId,
        user_id: userId,
        detection_type: 'suspicious_content',
        confidence: 0.5,
        detected_at: new Date('2026-11-07T00:00:00Z'),
        latest_verification_event_id: created.id,
      },
    });
    await prisma.moderation_action_requests.create({
      data: {
        server_id: serverId,
        action_type: 'close_case_no_action',
        target_user_id: userId,
        actor_id: '987654321098765432',
        actor_surface: 'web',
        verification_event_id: created.id,
        idempotency_key: 'auto-dismiss-request',
      },
    });
    await prisma.role_quarantine_snapshots.create({
      data: { server_id: serverId, user_id: userId, purpose: 'compromised_account' },
    });

    // Act
    const facts = (await repository.findPendingCaseFacts(serverId, new Date())).get(created.id);

    // Assert
    expect(detection.id).toBeTruthy();
    expect(facts).toEqual({
      latestHumanActionAt: human,
      latestDetectionAt: new Date('2026-11-07T00:00:00Z'),
      activeActionRequest: true,
      activeMessageDeletion: false,
      pendingChallenge: false,
      compromisedSnapshot: true,
      attemptInFlight: false,
      latestAttemptActivityAt: null,
    });
  });

  it('completes interrupted attempts as unknown and reports completed attempts once', async () => {
    const { repository, created } = await pendingCase();
    const [record] = (await repository.claim(claimFor(created.id))) ?? [];
    expect(await repository.findUnreported(serverId)).toEqual([]);
    expect(
      await repository.expireInterrupted(
        serverId,
        new Date(Date.now() - 15 * 60 * 1000),
        new Date()
      )
    ).toBe(0);
    expect(
      await repository.expireInterrupted(serverId, new Date(Date.now() + 1000), new Date())
    ).toBe(1);
    await repository.complete([record.id], 'access_restored', {}, new Date());
    expect(await repository.findUnreported(serverId)).toEqual([
      expect.objectContaining({
        id: record.id,
        outcome: 'unknown',
        detail: { interrupted: true },
        verification_events: expect.objectContaining({ id: created.id }),
      }),
    ]);
    await repository.markReported([record.id], new Date());
    expect(await repository.findUnreported(serverId)).toEqual([]);
  });

  it('keeps an unconfirmed report across restarts and stops listing it after one repeat', async () => {
    const { repository, created } = await pendingCase();
    const [record] = (await repository.claim(claimFor(created.id))) ?? [];
    await repository.complete([record.id], 'departed', {}, new Date());
    const attempts = async (): Promise<number[]> =>
      (await repository.findUnreported(serverId)).map((entry) => entry.report_attempts);

    // A send that is known to have failed leaves no trace.
    await repository.beginReport([record.id]);
    await repository.releaseReport([record.id]);
    expect(await attempts()).toEqual([0]);

    // A begun send with no outcome is listed once more as unconfirmed, then not again.
    await repository.beginReport([record.id]);
    expect(await attempts()).toEqual([1]);
    await repository.beginReport([record.id]);
    expect(await attempts()).toEqual([]);
  });

  it('never stops listing an unreported closure that needs staff review', async () => {
    const { repository, created } = await pendingCase();
    const [record] = (await repository.claim(claimFor(created.id))) ?? [];
    await repository.complete([record.id], 'failed', {}, new Date());

    await repository.beginReport([record.id]);
    await repository.beginReport([record.id]);
    await repository.beginReport([record.id]);

    expect(await repository.findUnreported(serverId)).toEqual([
      expect.objectContaining({ id: record.id, report_attempts: 3 }),
    ]);
  });

  it('closes through the shared moderator path as the automated actor and allows a new cycle after reopen', async () => {
    // Arrange
    const { prisma, cases, repository, created } = await pendingCase();
    const createdAt = new Date(Date.now() - 60 * DAY);
    await prisma.verification_events.update({
      where: { id: created.id },
      data: {
        created_at: createdAt,
        metadata: {
          stale_dismissal: {
            warned_at: new Date(Date.now() - 20 * DAY).toISOString(),
            activity_at: createdAt.toISOString(),
          },
        },
      },
    });
    const members = new ServerMemberRepository(prisma);
    await members.upsertMember(serverId, userId, {
      case_role_active: true,
      verification_status: VerificationStatus.PENDING,
    });
    const roles = new Set(['case-role', 'member']);
    const member = {
      id: userId,
      guild: { id: serverId },
      user: { id: userId, username: 'synthetic', tag: 'synthetic#0001' },
      roles: { cache: { keys: () => roles.keys(), has: (role: string) => roles.has(role) } },
    };
    const guild = {
      id: serverId,
      members: { fetch: jest.fn(async () => member) },
    } as unknown as Guild;
    const client = { guilds: { fetch: jest.fn(async () => guild) } } as unknown as Client;
    const managers = userModerationManagers();
    managers.roleManager.removeCaseRole.mockImplementation(async () => roles.delete('case-role'));
    const userModerationService = new UserModerationService(
      members,
      managers.notificationManager,
      managers.roleManager,
      cases,
      new AdminActionService(
        new AdminActionRepository(prisma),
        new UserRepository(prisma),
        new ServerRepository(prisma)
      ),
      managers.threadManager
    );
    const server = {
      ...((await new ServerRepository(prisma).getOrCreateServer(serverId)) as Server),
      case_role_id: 'case-role',
      settings: {
        case_auto_dismiss_policy_seen: POLICY.seen,
        case_auto_dismiss_policy_since: POLICY.since,
      },
    };
    const configService = {
      getServerConfig: jest.fn(async () => server),
      updateServerSettings: jest.fn(async () => server),
    } as unknown as IConfigService;
    const service = new StaleCaseDismissalService(
      repository,
      cases,
      configService,
      client,
      {
        cases: createBotCaseActions({
          roleGateService: null,
          client,
          configService,
          verificationEventRepository: cases,
          detectionEventsRepository: new DetectionEventsRepository(prisma),
          securityActionService: {} as ISecurityActionService,
          userModerationService,
          confirmations: { verify: async () => false },
        }),
      },
      new RoleQuarantineSnapshotRepository(prisma)
    );

    // Act
    const digest = await service.sweep(server, new Date());
    const reopened = await cases.reopen(created.id);

    // Assert
    const action = await prisma.admin_actions.findFirst({
      where: { verification_event_id: created.id },
    });
    expect(action).toEqual(
      expect.objectContaining({
        admin_id: 'drasil:stale-case',
        action_type: AdminActionType.CLOSE_NO_ACTION,
        new_status: VerificationStatus.CLOSED_NO_ACTION,
        notes: 'Closed automatically after 30 days without activity.',
        metadata: expect.objectContaining({
          actor_kind: 'system',
          actor_label: 'Drasil inactivity policy',
          reason: 'inactivity',
          inactivity_days: 30,
          last_activity_at: createdAt.toISOString(),
        }),
      })
    );
    expect(digest.dismissals).toEqual([
      expect.objectContaining({ outcome: 'access_restored', case_revision: 0 }),
    ]);
    expect(reopened?.case_revision).toBe(1);
    await warn(created.id, createdAt);
    expect(await repository.claim(claimFor(created.id, 1, createdAt))).toHaveLength(1);
  });
});
