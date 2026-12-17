import { fixture as restrictionFixture } from '../../../packages/application/src/operations/restrictionExecutionTestData';
import type { CaptchaAutoResolutionDecision } from '../../services/CaptchaChallengePolicy';
import type { ObservedBanResult } from '@drasil/application';
import { createBotApplication } from '../../application/createBotApplication';
import { ModerationActionRequestService } from '../../services/ModerationActionRequestService';
import type { Prisma } from '../../db/prisma';
import { ChannelType, Collection } from 'discord.js';
import {
  AdminActionType,
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  MessageDeletionBanStatus,
  MessageDeletionJobMode,
  ModerationActionRequest,
  ModerationActionRequestStatus,
  ModerationActionRequestType,
  VerificationStatus,
  type MessageDeletionJobWithItems,
} from '../../repositories/types';
import { type IModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import {
  baseRequest,
  messageCleanupJob,
  combinedBanCleanupRequest,
  completedAccountQuarantinePreviewRequest,
  defaultAccountQuarantinePreview,
} from './moderationActionRequestServiceFixtures';

class FakeModerationActionRequestRepository implements IModerationActionRequestRepository {
  public async adoptConfirmedReportBanCases(): Promise<ModerationActionRequest | null> {
    throw new Error('not used');
  }
  public async reviewUncertainReportBan(): Promise<ModerationActionRequest | null> {
    throw new Error('not used');
  }
  public async claimReportBanCompletionAnalytics(): Promise<boolean> {
    return false;
  }
  public byId = new Map<string, ModerationActionRequest>();
  public requests: ModerationActionRequest[] = [];
  public completed: Array<{ id: string; result: unknown }> = [];
  public failed: Array<{ error: string; id: string }> = [];
  public heartbeats: string[] = [];
  public metadataMerges: Array<{ id: string; metadata: unknown }> = [];

  public async enqueue(): Promise<ModerationActionRequest> {
    throw new Error('not used');
  }

  public async findById(id: string): Promise<ModerationActionRequest | null> {
    return this.byId.get(id) ?? null;
  }

  public async releaseReportBanPreparation(id: string): Promise<ModerationActionRequest | null> {
    return this.findById(id);
  }

  public async claimReportBanReconciliation(): Promise<ModerationActionRequest | null> {
    return null;
  }

  public async claimNext(): Promise<ModerationActionRequest | null> {
    return this.requests.shift() ?? null;
  }

  public async heartbeat(id: string): Promise<ModerationActionRequest | null> {
    this.heartbeats.push(id);
    return { ...baseRequest, id, status: ModerationActionRequestStatus.PROCESSING };
  }

  public async transitionReportBan(): Promise<ModerationActionRequest | null> {
    throw new Error('not used');
  }

  public async mergeMetadata(
    id: string,
    metadata: Prisma.JsonObject
  ): Promise<ModerationActionRequest | null> {
    this.metadataMerges.push({ id, metadata });
    const request = this.byId.get(id);
    if (!request) {
      return null;
    }
    const updated = {
      ...request,
      metadata: { ...(request.metadata as Prisma.JsonObject), ...metadata },
    };
    this.byId.set(id, updated);
    return updated;
  }

  public complete = jest.fn(
    async (id: string, result?: unknown): Promise<ModerationActionRequest | null> => {
      this.completed.push({ id, result });
      return { ...baseRequest, id, status: ModerationActionRequestStatus.COMPLETED };
    }
  );

  public async fail(id: string, error: string): Promise<ModerationActionRequest | null> {
    this.failed.push({ id, error });
    return { ...baseRequest, id, status: ModerationActionRequestStatus.FAILED, last_error: error };
  }
}

export function buildCaptchaChallenge(
  overrides: Partial<{
    server_id: string;
    user_id: string;
    verification_event_id: string;
    case_revision_at_issue: number;
    delivered_at: Date | null;
    delivery_error_code: string | null;
    generation: number;
    id: string;
    status: string;
  }> = {}
) {
  return {
    server_id: 'guild-1',
    user_id: 'user-1',
    verification_event_id: 'ver-1',
    case_revision_at_issue: 2,
    delivered_at: null,
    delivery_error_code: null,
    generation: 1,
    id: 'challenge-1',
    status: 'failed',
    ...overrides,
  };
}

export function buildCombinedCleanupJob(
  overrides: Partial<MessageDeletionJobWithItems> = {}
): MessageDeletionJobWithItems {
  return { ...messageCleanupJob, mode: MessageDeletionJobMode.BAN_WITH_CLEANUP, ...overrides };
}

export function buildCommittedCombinedCleanupJob(
  overrides: Partial<MessageDeletionJobWithItems> = {}
): MessageDeletionJobWithItems {
  return buildCombinedCleanupJob({
    ban_status: MessageDeletionBanStatus.SUCCEEDED,
    metadata: {
      combined_operation: {
        requestId: combinedBanCleanupRequest.id,
        actorId: 'moderator-1',
        source: 'web',
      },
    },
    ...overrides,
  });
}

export function buildService(
  requests: ModerationActionRequest[] = [baseRequest],
  serverSettings: Record<string, unknown> = {}
) {
  const repository = new FakeModerationActionRequestRepository();
  repository.requests = requests.map((request) => ({ ...request }));
  for (const request of repository.requests) {
    repository.byId.set(request.id, request);
  }
  if (
    requests.some(
      (request) =>
        request.action_type === ModerationActionRequestType.QUARANTINE_COMPROMISED_ACCOUNT
    )
  ) {
    repository.byId.set(
      completedAccountQuarantinePreviewRequest.id,
      completedAccountQuarantinePreviewRequest
    );
  }
  const moderator = { id: 'moderator-1' };
  const targetUser = { id: 'user-1', tag: 'target#0001', username: 'target' };
  const guild = {
    id: 'guild-1',
    members: {
      fetch: jest.fn(),
      fetchMe: jest.fn(),
      me: {
        permissions: {
          has: jest.fn(() => true),
        },
      },
    },
    bans: {
      create: jest.fn(),
    },
  };
  const member = { guild, id: 'user-1', user: targetUser };
  const reporterMember = {
    guild,
    id: 'moderator-1',
    joinedAt: new Date('2026-01-01T00:00:00.000Z'),
    permissions: { has: jest.fn(() => true), bitfield: 8n },
    roles: { cache: new Map() },
    user: { id: 'moderator-1', tag: 'moderator#0001', username: 'moderator' },
  };
  const role = { guild, id: 'role-1', name: 'Manual Intake' };
  const sourceMessage = {
    guildId: 'guild-1',
    author: targetUser,
    channelId: 'source-channel-1',
    id: 'source-message-1',
  };
  const sourceChannel = {
    messages: {
      fetch: jest.fn(async (id: string) => (id === sourceMessage.id ? sourceMessage : null)),
    },
  };
  const reportInstructionsMessage = {
    author: { id: 'bot-1' },
    embeds: [{ title: 'Report a User' }],
    components: [{ components: [{ customId: 'report_user_initiate' }] }],
    delete: jest.fn(async () => undefined),
    id: 'report-message-1',
  };
  const reportInstructionsChannel = {
    guildId: 'guild-1',
    id: 'report-channel-1',
    messages: {
      fetch: jest.fn(
        async (input: string | { limit: number } | { message: string; force: boolean }) => {
          const id = typeof input === 'string' ? input : 'message' in input ? input.message : input;
          return typeof id !== 'string'
            ? new Collection()
            : id === reportInstructionsMessage.id
              ? reportInstructionsMessage
              : null;
        }
      ),
    },
    send: jest.fn(async () => reportInstructionsMessage),
    type: ChannelType.GuildText,
  };
  const adminChannel = {
    guildId: 'guild-1',
    id: 'admin-channel-1',
    messages: {
      fetch: jest.fn(async (id: string) =>
        id === 'admin-message-1' ? { id: 'admin-message-1' } : null
      ),
    },
    send: jest.fn(async () => ({ id: 'admin-message-1' })),
    type: ChannelType.GuildText,
  };
  const verificationChannel = {
    guildId: 'guild-1',
    id: 'verification-channel-1',
    type: ChannelType.GuildText,
  };
  (guild as any).channels = {
    cache: new Map(),
    fetch: jest.fn(async (id: string) =>
      id === verificationChannel.id ? verificationChannel : null
    ),
  };
  const verificationThread = {
    archived: false,
    guildId: 'guild-1',
    id: 'thread-1',
    isThread: jest.fn(() => true),
    locked: false,
  };
  const reportIntakeThread = {
    archived: false,
    delete: jest.fn(async () => undefined),
    guildId: 'guild-1',
    id: 'report-thread-1',
    isThread: jest.fn(() => true),
    send: jest.fn(async () => ({ id: 'thread-message-1' })),
    setArchived: jest.fn(async () => undefined),
    url: 'https://discord.com/channels/guild-1/report-thread-1',
  };
  guild.members.fetch.mockImplementation(async (value: string | { user: string }) => {
    const id = typeof value === 'string' ? value : value.user;
    if (id === 'moderator-1') {
      return reporterMember;
    }
    if (id === 'user-1') {
      return member;
    }
    return null;
  });
  guild.members.fetchMe.mockResolvedValue(guild.members.me);
  (guild as any).roles = {
    cache: new Map([
      ['role-1', { id: 'role-1', name: 'Member' }],
      ['role-privileged', { id: 'role-privileged', name: 'Moderator' }],
    ]),
    fetch: jest.fn(async (id: string) => (id === role.id ? role : null)),
  };
  const client = {
    channels: {
      fetch: jest.fn(async (id: string) => {
        if (id === sourceMessage.channelId) {
          return sourceChannel;
        }
        if (id === reportInstructionsChannel.id) {
          return reportInstructionsChannel;
        }
        if (id === adminChannel.id) {
          return adminChannel;
        }
        if (id === verificationChannel.id) {
          return verificationChannel;
        }
        if (id === reportIntakeThread.id) {
          return reportIntakeThread;
        }
        if (id === verificationThread.id) {
          return verificationThread;
        }
        return null;
      }),
    },
    guilds: {
      fetch: jest.fn(async () => guild),
    },
    user: { id: 'bot-1' },
    users: {
      fetch: jest.fn(async (id: string) => (id === 'user-1' ? targetUser : moderator)),
    },
  };
  const threadManager = {
    activateReportIntakeThread: jest.fn(async () => true),
    createReportIntakeThread: jest.fn(async () => reportIntakeThread),
    sendCaptchaStatus: jest.fn(async () => true),
  };
  const reportIntakeService = {
    closeIntakeForThread: jest.fn(async () => ({
      closed: true,
      message: 'Report cancelled. No report was submitted.',
      shouldArchiveThread: true,
    })),
    findIntakeById: jest.fn(async () => ({
      id: 'intake-1',
      reporter_id: 'moderator-1',
      server_id: 'guild-1',
      thread_id: 'report-thread-1',
    })),
    findOpenIntakeForReporter: jest.fn(async () => null),
    markOpenFailed: jest.fn(async () => undefined),
    openIntakeFromThread: jest.fn(async () => ({
      id: 'intake-1',
      server_id: 'guild-1',
      thread_id: 'report-thread-1',
    })),
  };
  const securityActionService = {
    banObservedDetection: jest.fn(async () => ({ status: 'banned' })),
    banObservedDetectionById: jest.fn(async () => ({ status: 'banned' })),
    reconcileReportBan: jest.fn<Promise<ObservedBanResult>, [ModerationActionRequest]>(
      async () => ({ status: 'banned' })
    ),
    dismissObservedDetection: jest.fn(async () => true),
    excludeDetectionFromAccounting: jest.fn(async () => ({ id: 'det-1' })),
    kickObservedDetection: jest.fn(async () => true),
    handleManualFlag: jest.fn(async () => true),
    handleUserReport: jest.fn(async () => true),
    intakeRoleMembers: jest.fn(async () => ({
      action: 'open_case',
      batchId: 'role-intake-batch-1',
      eligibleMembers: 10,
      execute: true,
      failed: 1,
      failures: [{ message: 'Case role failed', userId: 'user-failed' }],
      opened: 8,
      processed: 9,
      roleId: 'role-1',
      roleName: 'Manual Intake',
      skippedActiveCases: 1,
      skippedBots: 2,
      skippedOverLimit: 3,
      totalMembers: 15,
    })),
    openAdminCase: jest.fn(async () => ({
      caseRoleActive: true,
      caseRoleAttempted: true,
      opened: true,
    })),
    openObservedDetectionCase: jest.fn(async () => true),
    repairActiveCase: jest.fn(async () => ({
      message: 'Case repaired.',
      notificationReady: true,
      repaired: true,
      threadId: 'thread-1',
      threadCreated: true,
      verificationEventId: 'ver-1',
    })),
    refreshCaseNotification: jest.fn(async () => ({
      message: 'Refreshed pending case notification for target#0001.',
      notificationChannelId: 'admin-channel-1',
      notificationMessageId: 'admin-message-1',
      refreshed: true,
      status: 'pending',
      verificationEventId: 'ver-1',
    })),
    reopenVerification: jest.fn(async () => true),
    restoreDetectionAccounting: jest.fn(async () => ({ id: 'det-1' })),
    undoObservedDetectionAction: jest.fn(async () => AdminActionType.FALSE_POSITIVE),
  };
  const userModerationService = {
    banUser: jest.fn(async () => true),
    banUserById: jest.fn(async () => true),
    clearCombinedBanCleanupMarker: jest.fn(async () => true),
    closeCaseNoAction: jest.fn(async () => 1),
    finalizeSuccessfulCombinedBan: jest.fn(async () => true),
    finalizeSuccessfulMemberBan: jest.fn(async () => true),
    kickUser: jest.fn(async () => true),
    markCombinedBanCleanupPending: jest.fn(async () => ({ id: 'ver-1' })),
    performDiscordBanById: jest.fn(async () => undefined),
    performDiscordMemberBan: jest.fn(async () => undefined),
    syncAlreadyBannedUser: jest.fn(async () => 1),
    resolveCaptchaCase: jest.fn(async () => ({ status: 'resolved' as const })),
    verifyUser: jest.fn(async () => true),
  };
  const moderationQueueService = {
    clearServerQueue: jest.fn(async () => 3),
    syncServerQueue: jest.fn(async () => undefined),
  };
  const caseThreadClosureSweepService = {
    sweepResolvedCaseThreads: jest.fn(async () => ({
      alreadyClosedThreads: 2,
      cases: [],
      checkedCases: 7,
      checkedThreads: 10,
      closedThreads: 4,
      days: 45,
      execute: true,
      failedThreads: 1,
      limit: 50,
      missingThreads: 3,
      wouldCloseThreads: 4,
    })),
  };
  const caseRoleLockdownReport = {
    allowedCategoryIds: [],
    allowedChannelIds: [],
    appliedActions: [
      { channelId: 'category-1', channelName: 'public', scope: 'category' },
      { channelId: 'channel-1', channelName: 'general', scope: 'channel' },
    ],
    autoAllowedChannelIds: ['verification-channel-1'],
    checkedAt: new Date('2026-07-08T18:00:00.000Z'),
    enabled: true,
    errorCount: 1,
    failedActions: [{ channelId: 'channel-2', channelName: 'chat', scope: 'channel' }],
    guildId: 'guild-1',
    issues: [
      {
        code: 'lockdown-case-role-global-permissions',
        message: 'Case role has global permissions.',
        severity: 'warning',
      },
      {
        code: 'lockdown-apply-failed',
        message: 'Failed to apply lockdown.',
        severity: 'error',
      },
    ],
    plannedActions: [{ channelId: 'channel-3', channelName: 'forum', scope: 'channel' }],
    syncedAllowedChannels: [{ channelId: 'allowed-1', channelName: 'rules', scope: 'channel' }],
    unsyncedAllowedChannels: [
      { channelId: 'verification-channel-1', channelName: 'verification', scope: 'channel' },
    ],
    warningCount: 1,
  };
  const caseRoleLockdownService = {
    applyGuild: jest.fn(async () => caseRoleLockdownReport),
    auditGuild: jest.fn(async () => caseRoleLockdownReport),
  };
  const configService = {
    getAdminChannel: jest.fn(async () => adminChannel),
    getServerConfig: jest.fn(async () => ({
      guild_id: 'guild-1',
      settings: { account_quarantine_enabled: true, captcha_mode: 'manual', ...serverSettings },
    })),
    updateSetupConfiguration: jest.fn(async () => undefined),
    updateServerConfig: jest.fn(async () => undefined),
    updateServerSettings: jest.fn(async () => undefined),
  };
  const notificationManager = {
    notifyCaptchaAttention: jest.fn(async () => true),
    updateCaptchaChallengePresentation: jest.fn(async () => true),
    restoreVerificationChannelPermissions: jest.fn(async () => true),
    setupVerificationChannel: jest.fn(async (...args: unknown[]) => {
      const configuredChannelId = args[4];
      const onPermissionsUpdated = args[5];
      if (typeof configuredChannelId === 'string') {
        if (typeof onPermissionsUpdated === 'function') {
          await onPermissionsUpdated(
            { channelId: configuredChannelId, entries: [] },
            {
              channel_id: configuredChannelId,
              managed_overwrites: [
                {
                  id: 'guild-1',
                  type: 0,
                  managed_bits: '1',
                  original_overwrite: { existed: false, allow: '0', deny: '0' },
                },
              ],
            }
          );
        }
        return configuredChannelId;
      }
      const onChannelCreated = args[3];
      if (typeof onChannelCreated === 'function') {
        await onChannelCreated('created-verification-channel', {
          channel_id: 'created-verification-channel',
          managed_overwrites: [
            {
              id: 'guild-1',
              type: 0,
              managed_bits: '1',
              original_overwrite: { existed: false, allow: '0', deny: '0' },
            },
          ],
        });
      }
      return 'created-verification-channel';
    }),
  };
  const productAnalyticsService = {
    captureGuildEvent: jest.fn(async () => undefined),
  };
  const setupDiagnosticsReport = {
    errorCount: 0,
    guildId: 'guild-1',
    issues: [],
    warningCount: 0,
  };
  const setupDiagnosticsService = {
    validateSetupCandidate: jest.fn(async () => setupDiagnosticsReport),
  };
  const messageDeletionJobs = {
    recordCombinedOperation: jest.fn(async () => undefined),
    fail: jest.fn(async () => null),
    findById: jest.fn(async (id: string): Promise<MessageDeletionJobWithItems | null> => {
      void id;
      return null;
    }),
    updateCaseFinalizationStatus: jest.fn(async () => null),
    updateBanStatus: jest.fn(async () => null),
  };
  const messageCleanupService = {
    executeJob: jest.fn(async () => ({
      jobId: 'cleanup-job-1',
      alreadyCompleted: false,
      preservedCount: 2,
      deletedCount: 1,
      alreadyMissingCount: 0,
      changedCount: 1,
      evidenceFailedCount: 0,
      deleteFailedCount: 0,
      permissionDeniedCount: 0,
    })),
    previewJob: jest.fn(async () => messageCleanupJob),
  };
  const pendingVerificationEvent = {
    id: 'ver-1',
    private_evidence_thread_id: 'evidence-thread-1',
    attention_state: CaseAttentionState.REVIEW_REQUIRED,
    case_kind: CaseKind.STANDARD,
    case_revision: 2,
    containment_status: CaseContainmentStatus.NOT_APPLICABLE,
    notification_channel_id: 'admin-channel-1',
    notification_message_id: 'admin-message-1',
    server_id: 'guild-1',
    status: VerificationStatus.PENDING,
    thread_id: 'thread-1',
    user_id: 'user-1',
  } as any;
  const verificationEventRepository = {
    claimCaptchaPresentation: jest.fn(async (input: { attemptId: string }): Promise<any> => ({
      ...pendingVerificationEvent,
      containment_status: CaseContainmentStatus.IN_PROGRESS,
      quarantine_attempt_id: input.attemptId,
    })),
    findById: jest.fn(async (): Promise<any> => ({
      ...pendingVerificationEvent,
      status:
        requests[0]?.action_type === ModerationActionRequestType.REOPEN_CASE
          ? 'verified'
          : 'pending',
    })),
    findActiveByUserAndServer: jest.fn(async () =>
      requests[0]?.action_type === ModerationActionRequestType.REOPEN_CASE
        ? null
        : {
            status: 'pending',
            id: 'ver-1',
            case_revision: 2,
            notification_channel_id: 'admin-channel-1',
            notification_message_id: 'admin-message-1',
            server_id: 'guild-1',
            thread_id: 'thread-1',
            user_id: 'user-1',
          }
    ),
    updateQuarantineAttempt: jest.fn(async () => pendingVerificationEvent),
  };
  const accountQuarantineService = {
    preview: jest.fn(async () => defaultAccountQuarantinePreview),
    quarantine: jest.fn(async () => ({
      lockdown: { plannedActions: [] },
      memberAudit: { bypasses: [] },
      roleResult: { failedRemovals: [], skippedRoles: [] },
      status: 'parked',
      verificationEvent: { containment_status: 'contained' },
    })),
  };
  const captchaChallengeService = {
    bypassChallenge: jest.fn(async () => ({ generation: 1, id: 'challenge-1' })),
    evaluatePassedChallenge: jest.fn(async (): Promise<CaptchaAutoResolutionDecision> => ({
      status: 'eligible',
    })),
    findById: jest.fn(async () => ({
      generation: 1,
      id: 'challenge-1',
      status: 'passed',
      server_id: 'guild-1',
      user_id: 'user-1',
      verification_event_id: 'ver-1',
      case_revision_at_issue: 2,
    })),
    findByCaseId: jest.fn(async () => buildCaptchaChallenge()),
    requestChallenge: jest.fn(async () => ({
      challenge: { generation: 1, id: 'challenge-1' },
      delivered: true,
    })),
  };
  const application = createBotApplication({
    productAnalyticsService: productAnalyticsService as any,
    setupDiagnosticsService: setupDiagnosticsService as any,
    reportIntakeService: reportIntakeService as any,
    caseThreadClosureSweepService: caseThreadClosureSweepService as never,
    restrictionAuditService: { auditGuild: async () => restrictionFixture().audit },
    integrityAuditService: { auditGuild: jest.fn() },
    messageDeletionJobs: messageDeletionJobs as any,
    messageCleanupService: messageCleanupService as any,
    captchaChallengeService: captchaChallengeService as any,
    threadManager: threadManager as any,
    notificationManager: notificationManager as any,
    accountQuarantineService: accountQuarantineService as any,
    actionRequests: repository,
    client: client as any,
    configService: configService as any,
    verificationEventRepository: verificationEventRepository as any,
    detectionEventsRepository: {
      findById: jest.fn(async () => ({
        id: 'det-1',
        server_id: 'guild-1',
        user_id: 'user-1',
        metadata: { reportIntakeId: 'report-1' },
      })),
    } as any,
    securityActionService: securityActionService as any,
    userModerationService: userModerationService as any,
    roleGateService: null,
    queueService: moderationQueueService as any,
    queueRepository: {} as any,
  });
  const service = new ModerationActionRequestService(
    repository,
    application,
    productAnalyticsService as never
  );

  return {
    application,
    accountQuarantineService,
    adminChannel,
    client,
    guild,
    member,
    moderator,
    reporterMember,
    configService,
    notificationManager,
    productAnalyticsService,
    repository,
    reportInstructionsChannel,
    reportInstructionsMessage,
    reportIntakeService,
    reportIntakeThread,
    role,
    securityActionService,
    service,
    setupDiagnosticsService,
    sourceChannel,
    sourceMessage,
    targetUser,
    threadManager,
    verificationChannel,
    caseThreadClosureSweepService,
    caseRoleLockdownService,
    captchaChallengeService,
    moderationQueueService,
    messageCleanupService,
    messageDeletionJobs,
    userModerationService,
    verificationEventRepository,
  };
}

export function pendingCaptchaCase() {
  return {
    id: 'ver-1',
    attention_state: CaseAttentionState.REVIEW_REQUIRED,
    case_kind: CaseKind.STANDARD,
    case_revision: 2,
    containment_status: CaseContainmentStatus.NOT_APPLICABLE,
    server_id: 'guild-1',
    status: VerificationStatus.PENDING,
    thread_id: 'thread-1',
    user_id: 'user-1',
  };
}

export function closedCaptchaCase(resolution?: { case_revision: number; resolved_by: string }) {
  return {
    id: 'ver-1',
    ...resolution,
    server_id: 'guild-1',
    status: VerificationStatus.CLOSED_NO_ACTION,
    thread_id: 'thread-1',
    user_id: 'user-1',
  };
}

export function expectNotificationFailure(
  repository: ReturnType<typeof buildService>['repository'],
  requestId: string
) {
  expect(repository.completed).toEqual([]);
  expect(repository.failed).toEqual([
    { id: requestId, error: 'Failed to notify moderators about CAPTCHA case ver-1.' },
  ]);
}
