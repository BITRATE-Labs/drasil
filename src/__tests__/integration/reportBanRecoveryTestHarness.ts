import type { EnqueueInput } from '@drasil/application';

import { MessageContextRepository } from '../../repositories/MessageContextRepository';
import { IRoleQuarantineService } from '../../services/RoleQuarantineService';
import { Client, User } from 'discord.js';

import { UserModerationService } from '../../services/UserModerationService';
import { AdminActionService } from '../../services/AdminActionService';
import { ModerationOutcomeService } from '../../services/ModerationOutcomeService';

import { ModerationEvidenceService } from '../../services/ModerationEvidenceService';
import {
  DetectionType,
  ModerationActionRequestType,
  VerificationStatus,
} from '../../repositories/types';
import { getPrismaClient } from '../testDb';
import {
  getReportBanAttemptToken,
  ModerationActionRequestRepository,
} from '../../repositories/ModerationActionRequestRepository';
import { AdminActionRepository } from '../../repositories/AdminActionRepository';
import { DetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { ModerationOutcomeRepository } from '../../repositories/ModerationOutcomeRepository';
import { ReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import { ServerMemberRepository } from '../../repositories/ServerMemberRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  reportBanGuild,
  reportBanQueueCleanup,
  createReportSecurity,
  queueReportBan,
  reportBanExecution,
  buildReportBanWorker,
  reportBanMember,
} from '../fakes/reportBanScenario';
import { type Prisma, type PrismaClient } from '../../db/prisma';

export const integration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

export interface PersistenceInput extends Omit<EnqueueInput, 'actionType'> {
  readonly actionType: ModerationActionRequestType;
}

export function suspiciousMessageDetection() {
  return {
    label: 'SUSPICIOUS' as const,
    confidence: 0.9,
    reasons: ['Suspicious content'],
    triggerSource: DetectionType.SUSPICIOUS_CONTENT,
    triggerContent: 'Suspicious content',
  };
}

export async function fixture(withReport = true, quarantine?: IRoleQuarantineService) {
  const prisma = getPrismaClient();
  const detections = new DetectionEventsRepository(prisma);
  const reports = new ReportIntakeRepository(prisma);
  const requests = new ModerationActionRequestRepository(prisma);
  const cases = new VerificationEventRepository(prisma);
  const members = new ServerMemberRepository(prisma);
  const servers = new ServerRepository(prisma);
  const users = new UserRepository(prisma);
  const actionRepo = new AdminActionRepository(prisma);
  const outcomeRepo = new ModerationOutcomeRepository(prisma);
  const actions = new AdminActionService(actionRepo, users, servers);
  const outcomes = new ModerationOutcomeService(outcomeRepo, servers, users);
  const user = {
    id: 'target',
    username: 'target',
    tag: 'target#0001',
    createdTimestamp: 1,
    displayAvatarURL: () => 'https://example.test/avatar.png',
  } as User;
  const { moderator, ban, banFetch, guild } = reportBanGuild(user);
  const client = {
    guilds: { fetch: jest.fn().mockResolvedValue(guild), cache: new Map() },
    users: { fetch: jest.fn().mockResolvedValue(moderator) },
    channels: { fetch: jest.fn() },
  } as unknown as Client;
  const member = reportBanMember(guild, moderator, user, ban, new Date('2025-01-01T00:00:00Z'));
  const notifications = {
    markObservedDetectionActionTaken: jest.fn().mockResolvedValue(true),
    restoreObservedDetectionActions: jest.fn().mockResolvedValue(true),
    updateNotificationButtons: jest.fn().mockResolvedValue(undefined),
    logActionToMessage: jest.fn().mockResolvedValue(true),
    upsertSuspiciousUserNotification: jest
      .fn()
      .mockResolvedValue({ id: 'notice', channelId: 'admin' }),
  };
  const threads = {
    resolveVerificationThread: jest.fn().mockResolvedValue(true),
    closeResolvedVerificationThreads: jest.fn().mockResolvedValue({ results: [] }),
    createVerificationThread: jest.fn().mockResolvedValue({ id: 'case-thread' }),
    createPrivateEvidenceThread: jest.fn().mockResolvedValue({
      id: 'evidence-thread',
      send: jest.fn().mockResolvedValue({ id: 'evidence' }),
    }),
    createReportReviewThread: jest.fn(),
    retireReportConfirmationPrompts: jest.fn().mockResolvedValue(undefined),
  };
  const roles = {
    getCaseRoleId: jest.fn().mockResolvedValue('case-role'),
    assertSafeCaseRole: jest.fn().mockResolvedValue(undefined),
    assignCaseRole: jest.fn().mockResolvedValue(true),
    removeCaseRole: jest.fn().mockResolvedValue(true),
  };
  const queue = {
    upsertCaseMirror: jest.fn().mockResolvedValue(undefined),
    upsertObservedAlertMirror: jest.fn().mockResolvedValue(undefined),
    deletePendingScreeningMember: jest.fn().mockResolvedValue(undefined),
    ...reportBanQueueCleanup(),
  };
  const moderation = new UserModerationService(
    members,
    notifications as never,
    roles as never,
    cases,
    actions,
    threads as never,
    undefined,
    outcomes,
    queue as never,
    quarantine
  );
  const analytics = { captureUserEvent: jest.fn().mockResolvedValue(undefined) };
  const contexts = new MessageContextRepository(prisma);
  const evidence = new ModerationEvidenceService(detections, contexts);
  const security = createReportSecurity({
    members,
    users,
    servers,
    actions,
    notifications,
    threads,
    analytics,
    evidence,
    client,
    moderation,
    cases,
    queue,
    detections,
    reports,
    requests,
  });
  await servers.getOrCreateServer('guild');
  await Promise.all(['target', 'moderator', 'reporter'].map((id) => users.getOrCreateUser(id)));
  const { report, detection, request } = await queueReportBan({
    guild,
    user,
    moderator,
    reports,
    detections,
    requests,
    withReport: withReport,
  });
  const execute = reportBanExecution({
    guild,
    user,
    moderator,
    member,
    security,
    detection,
    request,
  });
  const { config, application, worker } = buildReportBanWorker({
    client,
    requests,
    security,
    moderation,
    detections,
    cases,
    queue,
    adapters: {
      productAnalyticsService: {} as never,
      setupDiagnosticsService: {} as never,
      threadManager: threads as never,
      notificationManager: notifications as never,
    },
  });
  return {
    createPendingCase: () =>
      cases.createFromDetection(detection.id, guild.id, user.id, VerificationStatus.PENDING),
    retryInput: (overrides: Partial<PersistenceInput> = {}): PersistenceInput => ({
      serverId: guild.id,
      targetUserId: user.id,
      actorId: moderator.id,
      actorSurface: 'web',
      actionType: ModerationActionRequestType.BAN_OBSERVED_DETECTION,
      reportIntakeId: report.id,
      detectionEventId: detection.id,
      idempotencyKey: request.idempotency_key,
      metadata: {},
      ...overrides,
    }),
    application,
    config,
    analytics,
    detections,
    reports,
    requests,
    cases,
    members,
    actions,
    outcomes,
    actionRepo,
    outcomeRepo,
    user,
    moderator,
    guild,
    client,
    member,
    ban,
    banFetch,
    notifications,
    threads,
    roles,
    queue,
    moderation,
    evidence,
    contexts,
    security,
    report,
    detection,
    request,
    execute,
    worker,
  };
}

export async function uncertain(withReport = true) {
  const f = await fixture(withReport);
  const event = await f.createPendingCase();
  f.ban.mockRejectedValue(new Error('socket closed'));
  const result = await f.execute();
  expect(result.status).toBe('ban_outcome_unknown');
  await f.requests.complete(
    f.request.id,
    { observed_ban_result: result },
    getReportBanAttemptToken(f.request)
  );
  f.banFetch.mockRejectedValue({ code: 10026 });
  const reference = await f.security.prepareReportBanReview(f.guild, f.request.id, f.moderator);
  return { ...f, event, reference };
}

// Each participant signals arrival, then waits on its own gate until the test resumes it.
export function createPausePoint() {
  let arrive!: () => void;
  let resume!: () => void;
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return { arrive, reached, gate, resume };
}

export function expireReportBanLease(f: Awaited<ReturnType<typeof fixture>>) {
  return f.requests.transitionReportBan(
    f.request.id,
    {
      kind: 'renew_lease',
      report_ban_lease_until: new Date(0).toISOString(),
      report_ban_retry_at: new Date(0).toISOString(),
    },
    getReportBanAttemptToken(f.request)
  );
}

export function reuseTransactionClient(transaction: Prisma.TransactionClient) {
  return new Proxy(transaction, {
    get(target, property) {
      return property === '$transaction'
        ? (callback: (_value: typeof transaction) => Promise<unknown>) => callback(transaction)
        : Reflect.get(target, property);
    },
  }) as PrismaClient;
}
