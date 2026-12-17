import { WelcomeMessageCleanupService } from '../../services/WelcomeMessageCleanupService';
import { type IReportMemberDirectory } from '../../services/ReportMemberDirectory';
import { Client, GuildMember, Message, MessageType, PermissionsBitField, Events } from 'discord.js';
import { EventHandler } from '../../controllers/EventHandler';
import { IActiveAccountQuarantineCache } from '../../services/ActiveAccountQuarantineCache';
import {
  CaseContainmentStatus,
  CaseKind,
  DetectionType,
  VerificationStatus,
} from '../../repositories/types';

export const DISCORD_UNKNOWN_BAN_ERROR_CODE = 10026;

export const GLOBAL_WATCHLIST_ENTRY = {
  id: 'global-video-link-entry',
  label: 'Global video/link watchlist entry',
  term: 'riskydomain.test',
  requiresLinkOrVideo: true,
};

export const GLOBAL_WATCHLIST_MESSAGE = `watch this ${GLOBAL_WATCHLIST_ENTRY.term} clip https://example.com/video`;

interface EventHandlerOverrides {
  welcomeCleanup?: WelcomeMessageCleanupService;
  client?: Client | Record<string, unknown>;
  detectionOrchestrator?: Record<string, jest.Mock>;
  configService?: Record<string, jest.Mock>;
  notificationManager?: Record<string, jest.Mock>;
  securityActionService?: Record<string, jest.Mock>;
  setupDiagnosticsService?: Record<string, jest.Mock>;
  reportIntakeService?: Record<string, jest.Mock>;
  reportIntakeAgentService?: Record<string, jest.Mock>;
  messageContextRepository?: Record<string, jest.Mock>;
  userModerationService?: Record<string, jest.Mock>;
  productAnalyticsService?: Record<string, jest.Mock>;
  moderationQueueService?: Record<string, jest.Mock>;
  roleQuarantineService?: Record<string, jest.Mock>;
  verificationEventRepository?: Record<string, jest.Mock>;
  globalMessageWatchlistRepository?: Record<string, jest.Mock>;
  caseRoleReleaseReconciliationService?: Record<string, jest.Mock>;
  activeQuarantineCache?: IActiveAccountQuarantineCache;
  reportMemberDirectory?: IReportMemberDirectory;
  interactionHandler?: Record<string, jest.Mock>;
}

function buildEventVerifications(overrides: EventHandlerOverrides) {
  const verificationEventRepository: Record<string, any> | undefined =
    overrides.verificationEventRepository
      ? {
          findPendingByServer: jest.fn().mockResolvedValue([
            {
              user_id: 'user-1',
              status: VerificationStatus.PENDING,
              case_kind: CaseKind.COMPROMISED_ACCOUNT,
              containment_status: CaseContainmentStatus.CONTAINED,
            },
          ]),
          ...overrides.verificationEventRepository,
        }
      : undefined;
  if (verificationEventRepository) {
    verificationEventRepository.findByUserAndServer ??= jest.fn().mockImplementation(async () => {
      const active = await verificationEventRepository.findActiveByUserAndServer?.();
      return active ? [active] : [];
    });
    verificationEventRepository.claimAccountQuarantineAttention ??= jest
      .fn()
      .mockImplementation(async () => verificationEventRepository.findActiveByUserAndServer?.());
    verificationEventRepository.updateQuarantineAttempt ??= jest
      .fn()
      .mockImplementation(async (_id, _attemptId, data) => ({
        ...(await verificationEventRepository.findActiveByUserAndServer?.()),
        ...data,
      }));
  }

  return verificationEventRepository;
}

export function buildHandler(input?: EventHandlerOverrides): EventHandler {
  const overrides = input ?? {};
  const client = overrides.client ?? { on: jest.fn(), user: { id: 'bot-1' } };
  const detectionOrchestrator = overrides.detectionOrchestrator ?? {
    detectMessage: jest.fn().mockResolvedValue({
      label: 'OK',
      confidence: 0,
      reasons: [],
      triggerSource: DetectionType.SUSPICIOUS_CONTENT,
      triggerContent: 'hello',
    }),
    detectNewJoin: jest.fn().mockResolvedValue(cleanJoinDetection()),
  };

  const configService =
    overrides.configService ??
    buildWritableConfigService({
      case_role_id: null,
      admin_channel_id: null,
      verification_channel_id: null,
      settings: {
        detection_response_mode: 'notify_only',
        min_confidence_threshold: 70,
      },
    });
  const notificationManager = {
    upsertObservedDetectionNotification: jest.fn(),
    setupVerificationChannel: jest.fn(),
    notifyAccountQuarantineAttention: jest.fn().mockResolvedValue(true),
    ...overrides.notificationManager,
  };
  const verificationEventRepository = buildEventVerifications(overrides);
  return new EventHandler(
    client as any,
    detectionOrchestrator as any,
    notificationManager as any,
    configService as any,
    (overrides.securityActionService ?? {
      handleSuspiciousMessage: jest.fn(),
      handleSuspiciousJoin: jest.fn(),
      handleHoneypotRoleAssignment: jest.fn(),
      openCaseForSuspiciousMessage: jest.fn(),
      openCaseForSuspiciousJoin: jest.fn(),
      openAdminCase: jest.fn(),
      observeSuspiciousMessage: jest.fn(),
      recordSuspiciousMessage: jest.fn().mockResolvedValue('detection-1'),
      recordRejoinAfterKickDetection: jest.fn(),
      recordDiscordPendingMemberState: jest.fn().mockResolvedValue(null),
      repairActiveCase: jest.fn().mockResolvedValue({
        repaired: false,
        message: 'No active verification case found.',
        threadId: null,
        threadCreated: false,
        userAdded: false,
        promptSent: false,
        promptAlreadyPresent: false,
      }),
    }) as any,
    { registerCommands: jest.fn() } as any,
    (overrides.interactionHandler ?? {
      handleButtonInteraction: jest.fn(),
      handleStringSelectMenuInteraction: jest.fn(),
      handleModalSubmit: jest.fn(),
    }) as any,
    { handleThreadMessage: jest.fn().mockResolvedValue(false) } as any,
    overrides.productAnalyticsService as any,
    overrides.setupDiagnosticsService as any,
    overrides.reportIntakeService as any,
    overrides.reportIntakeAgentService as any,
    undefined,
    overrides.messageContextRepository as any,
    overrides.userModerationService as any,
    overrides.moderationQueueService as any,
    overrides.roleQuarantineService as any,
    verificationEventRepository as any,
    (overrides.globalMessageWatchlistRepository ?? {
      findEnabled: jest.fn().mockResolvedValue([]),
    }) as any,
    overrides.caseRoleReleaseReconciliationService as any,
    overrides.activeQuarantineCache,
    overrides.reportMemberDirectory,
    overrides.welcomeCleanup
  );
}

export function buildReadOnlyConfigService(
  serverConfig: Record<string, unknown>,
  cachedConfig: Record<string, unknown> = {}
) {
  return {
    initialize: jest.fn().mockResolvedValue(undefined),
    getCachedServerConfig: jest.fn().mockReturnValue(cachedConfig),
    getServerConfig: jest.fn().mockResolvedValue(serverConfig),
  };
}

export function buildWritableConfigService(
  serverConfig: Record<string, unknown>,
  cachedConfig: Record<string, unknown> = {}
) {
  return {
    ...buildReadOnlyConfigService(serverConfig, cachedConfig),
    updateServerConfig: jest.fn().mockResolvedValue({}),
    updateServerSettings: jest.fn().mockResolvedValue({}),
  };
}

export function cleanJoinDetection() {
  return {
    label: 'OK' as const,
    confidence: 0,
    reasons: [],
    triggerSource: DetectionType.NEW_ACCOUNT,
    triggerContent: 'Server Join',
  };
}

export function buildCleanMessageDetection(triggerContent = 'free nitro') {
  return {
    detectMessage: jest.fn().mockResolvedValue({
      label: 'OK',
      confidence: 0,
      reasons: [],
      triggerSource: DetectionType.SUSPICIOUS_CONTENT,
      triggerContent,
    }),
    detectNewJoin: jest.fn(),
  };
}

export function buildMember(permissions: PermissionsBitField, pending = false): GuildMember {
  return {
    id: 'user-1',
    partial: false,
    pending,
    nickname: null,
    joinedAt: new Date('2024-01-01T00:00:00.000Z'),
    guild: { id: 'guild-1' },
    user: {
      id: 'user-1',
      bot: false,
      tag: 'test-user#0001',
      username: 'test-user',
      discriminator: '0001',
      createdTimestamp: new Date('2020-01-01T00:00:00.000Z').getTime(),
    },
    permissions,
    roles: { cache: new Map() },
  } as unknown as GuildMember;
}

export function buildReadySetupDiagnosticsService(
  issues: readonly {
    readonly severity: 'warning';
    readonly code: string;
    readonly message: string;
  }[] = []
): Record<string, jest.Mock> {
  return {
    validateGuildSetup: jest.fn().mockResolvedValue({
      guildId: 'guild-1',
      checkedAt: new Date('2026-01-01T00:00:00.000Z'),
      issues,
      errorCount: 0,
      warningCount: issues.length,
    }),
  };
}

export function buildGlobalWatchlistRepository(): Record<string, jest.Mock> {
  return {
    findEnabled: jest.fn().mockResolvedValue([GLOBAL_WATCHLIST_ENTRY]),
  };
}

export function buildQuarantineConfigService(settings: Record<string, unknown> = {}) {
  const serverConfig = {
    case_role_id: 'case-role-1',
    verification_channel_id: '999999999999999999',
    settings: {
      account_quarantine_enabled: true,
      detection_response_mode: 'notify_only',
      min_confidence_threshold: 70,
      ...settings,
    },
  };
  return buildWritableConfigService(serverConfig, serverConfig);
}

export function buildMessage(permissions: PermissionsBitField): Message {
  const member = {
    ...buildMember(permissions),
  } as GuildMember;

  return {
    author: { bot: false, id: 'user-1' },
    content: 'free nitro',
    system: false,
    type: MessageType.Default,
    guild: { id: 'guild-1' },
    member,
    channelId: 'channel-1',
    channel: { isThread: jest.fn().mockReturnValue(false) },
    reply: jest.fn().mockResolvedValue(undefined),
  } as unknown as Message;
}

export function buildManualIntakeMember(
  guild: Record<string, unknown>,
  roleIds: string[]
): GuildMember {
  const roleIdSet = new Set(roleIds);
  return {
    id: 'user-1',
    guild,
    roles: {
      cache: {
        has: jest.fn((roleId: string) => roleIdSet.has(roleId)),
      },
      remove: jest.fn().mockResolvedValue(undefined),
    },
    user: {
      id: 'user-1',
      bot: false,
      tag: 'test-user#0001',
      username: 'test-user',
    },
  } as unknown as GuildMember;
}

export function memberUpdateListener(client: { on: jest.Mock }) {
  return client.on.mock.calls.find(([event]) => event === Events.GuildMemberUpdate)?.[1];
}

export function memberBeforeRoleGrant() {
  return {
    id: 'user-1',
    partial: false,
    user: { id: 'user-1', bot: false, username: 'test-user', tag: 'test-user#0001' },
    roles: { cache: new Map() },
    guild: { id: 'guild-1' },
  };
}

export function honeypotSecurityActions() {
  return {
    handleSuspiciousMessage: jest.fn(),
    handleSuspiciousJoin: jest.fn(),
    handleHoneypotRoleAssignment: jest.fn().mockResolvedValue(true),
    openCaseForSuspiciousMessage: jest.fn(),
    openCaseForSuspiciousJoin: jest.fn(),
    recordRejoinAfterKickDetection: jest.fn(),
  };
}

export function installedGuild(installer: unknown) {
  return {
    id: 'guild-1',
    name: 'Test Guild',
    fetchAuditLogs: jest.fn().mockResolvedValue({
      entries: {
        find: jest.fn().mockReturnValue({ target: { id: 'bot-1' }, executor: installer }),
      },
    }),
    fetchOwner: jest.fn(),
  } as any;
}

export function guildWithoutInstallerLookup() {
  return {
    id: 'guild-1',
    name: 'Test Guild',
    fetchAuditLogs: jest.fn(),
    fetchOwner: jest.fn(),
  } as any;
}

export function idleDetection() {
  return {
    detectMessage: jest.fn(),
    detectNewJoin: jest.fn(),
  };
}

export function guildWithHoneypotRole<T extends { id: string }>(honeypotRole: T) {
  return {
    id: 'guild-1',
    roles: {
      cache: new Map([[honeypotRole.id, honeypotRole]]),
      fetch: jest.fn().mockResolvedValue(honeypotRole),
    },
  };
}
