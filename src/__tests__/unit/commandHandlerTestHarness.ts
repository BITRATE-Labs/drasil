import { buildReportActions } from './reportApplicationTestHarness';
import type { AuthorityPort } from '@drasil/application';
import { buildCaseApplication } from './caseApplicationTestHarness';
import { CommandHandler } from '../../controllers/CommandHandler';
import { InteractionHandler } from '../../controllers/InteractionHandler';
import { setupDiagnostics } from '../fakes/setupDiagnostics';

export function restoreUserInstallReportingEnvAfterEach(): void {
  const originalUserInstallReportingEnabled = process.env.DRASIL_USER_INSTALL_REPORTING_ENABLED;

  afterEach(() => {
    if (originalUserInstallReportingEnabled === undefined) {
      delete process.env.DRASIL_USER_INSTALL_REPORTING_ENABLED;
    } else {
      process.env.DRASIL_USER_INSTALL_REPORTING_ENABLED = originalUserInstallReportingEnabled;
    }
  });
}

export type HandlerOverrides = Partial<{
  prepareReportBanReview: jest.Mock;
  reviewUncertainReportBan: jest.Mock;
  banUser: jest.Mock;
  banUserById: jest.Mock;
  updateSetupConfiguration: jest.Mock;
  updateSetupIfUnchanged: jest.Mock;
  updateServerConfig: jest.Mock;
  updateServerSettings: jest.Mock;
  getCachedServerConfig: jest.Mock;
  getServerConfig: jest.Mock;
  getHeuristicSettings: jest.Mock;
  updateHeuristicSettings: jest.Mock;
  resetHeuristicSettings: jest.Mock;
  handleUserReport: jest.Mock;
  handleMessageReport: jest.Mock;
  openAdminCase: jest.Mock;
  refreshCaseNotification: jest.Mock;
  repairActiveCase: jest.Mock;
  intakeRoleMembers: jest.Mock;
  setupVerificationChannel: jest.Mock;
  setupDiagnosticsService: any | null;
  validateGuildSetup: jest.Mock;
  validateSetupCandidate: jest.Mock;
  excludeDetectionFromAccounting: jest.Mock;
  restoreDetectionAccounting: jest.Mock;
  caseRoleLockdownService: any;
  moderationQueueService: any;
  integrityAuditService: any;
  client: any;
  caseAuthority: AuthorityPort;
  detectionEventsRepository: any;
}>;

function buildCommandConfig(overrides: HandlerOverrides) {
  const updateSetupConfiguration =
    overrides.updateSetupConfiguration ??
    overrides.updateServerConfig ??
    jest.fn().mockResolvedValue({});
  return {
    updateSetupConfiguration,
    updateSetupIfUnchanged:
      overrides.updateSetupIfUnchanged ?? jest.fn().mockResolvedValue({ settings: {} }),
    updateServerConfig:
      overrides.updateServerConfig ?? jest.fn().mockResolvedValue({ settings: {} }),
    updateServerSettings:
      overrides.updateServerSettings ?? jest.fn().mockResolvedValue({ settings: {} }),
    getCachedServerConfig: overrides.getCachedServerConfig ?? jest.fn().mockReturnValue(null),
    getServerConfig:
      overrides.getServerConfig ??
      jest.fn().mockResolvedValue({
        settings: {},
      }),
    getHeuristicSettings:
      overrides.getHeuristicSettings ??
      jest.fn().mockResolvedValue({
        messageThreshold: 5,
        timeWindowMs: 10_000,
        suspiciousKeywords: ['free nitro'],
      }),
    updateHeuristicSettings:
      overrides.updateHeuristicSettings ??
      jest.fn().mockResolvedValue({
        messageThreshold: 5,
        timeWindowMs: 10_000,
        suspiciousKeywords: ['free nitro'],
      }),
    resetHeuristicSettings:
      overrides.resetHeuristicSettings ??
      jest.fn().mockResolvedValue({
        messageThreshold: 5,
        timeWindowMs: 10_000,
        suspiciousKeywords: ['free nitro'],
      }),
  } as any;
}

export function mockRoleIntakeDryRun({
  totalMembers,
  eligibleMembers,
  processed,
  skippedBots,
}: {
  totalMembers: number;
  eligibleMembers: number;
  processed: number;
  skippedBots: number;
}) {
  return jest.fn().mockResolvedValue({
    batchId: 'role-intake-1',
    roleId: 'role-1',
    roleName: 'restricted',
    action: 'open_case',
    execute: false,
    totalMembers,
    eligibleMembers,
    processed,
    opened: 0,
    skippedBots,
    skippedActiveCases: 0,
    skippedOverLimit: 0,
    failed: 0,
    failures: [],
  });
}

export function mockRefreshedCase(status: 'pending' | 'verified', userTag: string) {
  return jest.fn().mockResolvedValue({
    refreshed: true,
    message: `Refreshed ${status} case notification for ${userTag}.`,
    verificationEventId: 'ver-1',
    status,
    notificationChannelId: 'channel-1',
    notificationMessageId: 'message-1',
  });
}

export function mockRepairedCase(userTag: string) {
  return jest.fn().mockResolvedValue({
    repaired: true,
    message: `Repaired active verification case for ${userTag}.`,
    verificationEventId: 'ver-1',
    threadId: 'thread-1',
    threadCreated: false,
    userAdded: true,
    promptSent: true,
    promptAlreadyPresent: false,
  });
}

export function guildWithTarget(targetMember: { id: string }) {
  return { id: 'guild-1', members: { fetch: jest.fn().mockResolvedValue(targetMember) } };
}

function buildCommandSecurityActions(overrides: HandlerOverrides) {
  return {
    prepareReportBanReview:
      overrides.prepareReportBanReview ??
      jest.fn().mockResolvedValue({
        operationId: 'operation-1',
        attemptToken: 'attempt-1',
        updatedAt: new Date(),
        targetUserId: 'target',
      }),
    reviewUncertainReportBan:
      overrides.reviewUncertainReportBan ?? jest.fn().mockResolvedValue(undefined),
    handleUserReport: overrides.handleUserReport ?? jest.fn().mockResolvedValue(true),
    handleMessageReport: overrides.handleMessageReport ?? jest.fn().mockResolvedValue(true),
    openAdminCase:
      overrides.openAdminCase ??
      jest.fn().mockResolvedValue({
        opened: true,
        caseRoleAttempted: false,
        caseRoleActive: false,
      }),
    refreshCaseNotification:
      overrides.refreshCaseNotification ?? mockRefreshedCase('pending', 'test-user#0001'),
    repairActiveCase: overrides.repairActiveCase ?? mockRepairedCase('test-user#0001'),
    intakeRoleMembers:
      overrides.intakeRoleMembers ??
      mockRoleIntakeDryRun({ totalMembers: 2, eligibleMembers: 1, processed: 1, skippedBots: 1 }),
    excludeDetectionFromAccounting:
      overrides.excludeDetectionFromAccounting ?? jest.fn().mockResolvedValue({ id: 'det-1' }),
    restoreDetectionAccounting:
      overrides.restoreDetectionAccounting ?? jest.fn().mockResolvedValue({ id: 'det-1' }),
  } as any;
}

function buildSetupDiagnostics(overrides: HandlerOverrides) {
  return overrides.setupDiagnosticsService === null
    ? undefined
    : ({
        validateGuildSetup:
          overrides.validateGuildSetup ?? jest.fn().mockResolvedValue(setupDiagnostics()),
        validateSetupCandidate:
          overrides.validateSetupCandidate ?? jest.fn().mockResolvedValue(setupDiagnostics()),
      } as any);
}

export const buildHandler = (overrides: HandlerOverrides = {}) => {
  const userModerationService = {
    banUser: overrides.banUser ?? jest.fn().mockResolvedValue(true),
    banUserById: overrides.banUserById ?? jest.fn().mockResolvedValue(true),
    kickUser: jest.fn().mockResolvedValue(true),
  } as any;

  const configService = buildCommandConfig(overrides);
  const securityActionService = buildCommandSecurityActions(overrides);
  const notificationManager = {
    setupVerificationChannel:
      overrides.setupVerificationChannel ??
      jest.fn().mockImplementation(async (...args: unknown[]) => args[4] ?? 'created-channel-1'),
  } as any;
  const setupDiagnosticsService = buildSetupDiagnostics(overrides);
  const client =
    overrides.client ??
    ({
      user: { id: 'client-1' },
      guilds: {
        fetch: jest.fn(async () => ({
          id: 'guild-1',
          members: {
            me: { permissions: { has: () => true } },
            fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
            fetch: jest.fn(async (id: string) => ({ id })),
          },
        })),
      },
      users: {
        fetch: jest.fn(async (id: string) =>
          id.startsWith('user-') ? { id, tag: 'target#0001' } : { id }
        ),
      },
    } as any);

  const caseRepository = {
    findActiveByUserAndServer: jest.fn(async (userId: string) => ({
      id: 'ver-1',
      user_id: userId,
      server_id: 'guild-1',
      status: 'pending',
    })),
    findByUserAndServer: jest.fn(async (userId: string) => [
      { id: 'ver-1', user_id: userId, server_id: 'guild-1', status: 'pending' },
    ]),
    findById: jest.fn(async (id: string) => ({
      id,
      user_id: 'user-2',
      server_id: 'guild-1',
      status: 'pending',
    })),
  } as any;
  const application = buildCaseApplication(
    {
      client,
      configService,
      notificationManager,
      setupDiagnosticsService,
      queueService: overrides.moderationQueueService,
      caseRoleLockdownService: overrides.caseRoleLockdownService,
      integrityAuditService: overrides.integrityAuditService,
      verificationEventRepository: caseRepository,
      detectionEventsRepository:
        overrides.detectionEventsRepository ??
        ({
          findById: jest
            .fn()
            .mockResolvedValue({ server_id: 'guild-1', user_id: 'target', metadata: {} }),
        } as any),
      securityActionService,
      userModerationService,
      roleGateService: null,
    },
    overrides.caseAuthority
  );

  return {
    interactionHandler: new InteractionHandler(
      client,
      notificationManager,
      userModerationService,
      securityActionService,
      configService,
      caseRepository,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      application
    ),
    handler: new CommandHandler(
      client,
      {} as any,
      notificationManager,
      configService,
      userModerationService,
      securityActionService,
      undefined,
      setupDiagnosticsService,
      overrides.caseRoleLockdownService,
      overrides.moderationQueueService,
      overrides.integrityAuditService,
      undefined,
      {
        ...application,
        reports: buildReportActions({
          client,
          configService,
          securityActionService,
          threadManager: {} as never,
          reportIntakeService: {} as never,
        }),
      }
    ),
    client,
    userModerationService,
    notificationManager,
    configService,
    securityActionService,
    setupDiagnosticsService,
    integrityAuditService: overrides.integrityAuditService,
  };
};

export function adminGuild() {
  return {
    id: 'guild-1',
    members: {
      fetch: jest.fn().mockResolvedValue({ permissions: { has: jest.fn().mockReturnValue(true) } }),
    },
  };
}

export function commandReplies() {
  return {
    reply: jest.fn().mockResolvedValue(undefined),
    deferReply: jest.fn().mockResolvedValue(undefined),
    editReply: jest.fn().mockResolvedValue(undefined),
  };
}

export function adminChannelPrivacyWarnings(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    severity: 'warning' as const,
    code: 'admin-channel-non-moderator-view',
    message:
      `Privacy: Admin notification channel <#admin-channel-1> grants View Channel to ` +
      `<@&ordinary-role-${index}>. Members of that role may be able to see moderation alerts and evidence.`,
  }));
}

export interface ConfigRequestReaders {
  getString?: (name: string) => string | null;
  getInteger?: (name: string) => number | null;
  getChannel?: () => { id: string; type: number };
}

export function configRequestDetails(
  id: string,
  group: string | null,
  subcommand: string,
  readers: ConfigRequestReaders = {}
) {
  return {
    id,
    commandName: 'config',
    user: { id: 'admin' },
    guild: {
      id: 'guild-1',
      members: { fetch: jest.fn(async () => ({ permissions: { has: () => true } })) },
    },
    options: {
      getSubcommandGroup: () => group,
      getSubcommand: () => subcommand,
      ...readers,
    },
  };
}

export function configurationResponseMocks(): {
  deferred: boolean;
  deferReply: jest.Mock;
  editReply: jest.Mock;
} {
  return {
    deferred: false,
    deferReply: jest.fn(async function (this: { deferred: boolean }) {
      this.deferred = true;
    }),
    editReply: jest.fn().mockResolvedValue(undefined),
  };
}

export function configurationCommand(
  guild: unknown,
  group: 'detection' | 'verification' | 'report' | 'heuristic',
  command: string,
  readers: Record<string, jest.Mock> = {}
) {
  return {
    commandName: 'config',
    user: { id: 'admin-1' },
    guild,
    options: {
      getSubcommandGroup: jest.fn().mockReturnValue(group),
      getSubcommand: jest.fn().mockReturnValue(command),
      ...readers,
    },
    reply: jest.fn().mockResolvedValue(undefined),
    ...configurationResponseMocks(),
  } as any;
}
