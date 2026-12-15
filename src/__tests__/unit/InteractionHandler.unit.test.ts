import type { BotApplication } from '../../application/createBotApplication';
import { buildCaseApplication } from './caseApplicationTestHarness';
import { createBotCaseReviews } from '../../application/adapters/caseReviews';
import { createDiscordActionContext } from '../../application/context';
import { createBotReportActions } from '../../application/adapters/reports';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChannelType,
  Client,
  Guild,
  GuildMember,
  Message,
  MessageFlags,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  StringSelectMenuInteraction,
  User,
} from 'discord.js';
import { ModerationCommandHandler } from '../../controllers/ModerationCommandHandler';
import { InteractionHandler } from '../../controllers/InteractionHandler';
import { INotificationManager } from '../../services/NotificationManager';
import { NotificationPresentationBuilder } from '../../services/NotificationPresentationBuilder';
import { IUserModerationService, KickExecutionError } from '../../services/UserModerationService';
import { ISecurityActionService } from '../../services/SecurityActionService';
import { IRoleGateService } from '../../services/RoleGateService';
import { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { IThreadManager } from '../../services/ThreadManager';
import { IAdminActionRepository } from '../../repositories/AdminActionRepository';
import {
  AdminActionType,
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  DetectionType,
  ReportIntakeStatus,
  RoleQuarantineSnapshotPurpose,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { IConfigService } from '../../config/ConfigService';
import {
  SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID,
  SETUP_VERIFICATION_CHANNEL_FIELD_ID,
  SETUP_VERIFICATION_MODAL_ID,
  SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID,
} from '../../constants/setupVerificationWizard';
import {
  MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY,
  MODERATOR_BAN_ACTION_REQUIRES_REASON_SETTING_KEY,
  MODERATOR_KICK_ACTION_ENABLED_SETTING_KEY,
  OBSERVED_ACTION_KICK_ENABLED_SETTING_KEY,
} from '../../utils/detectionResponseSettings';
import {
  buildCaseReviewDigestSelectCustomId,
  CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID,
} from '../../utils/caseReviewDigestCustomIds';
import {
  OPEN_CASE_CONTEXT_REASON_FIELD_ID,
  buildOpenCaseContextModalCustomId,
  buildOpenCaseMessageContextModalCustomId,
} from '../../controllers/CaseCommandHandler';
import { buildReportIntakeAdminActionsCustomId } from '../../utils/reportIntakeAdminActions';
import { buildAccountQuarantinePreviewFingerprint } from '../../utils/accountQuarantinePreview';
import {
  buildAdminActionCustomId,
  parseAdminActionCustomId,
} from '../../utils/adminActionCustomIds';
import type {
  AccountQuarantinePreview,
  IAccountQuarantineService,
} from '../../services/AccountQuarantineService';
import type { ISetupDiagnosticsService } from '../../services/SetupDiagnosticsService';
import type { IReportIntakeService } from '../../services/ReportIntakeService';
import type { IDetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import type { ICaptchaChallengeService } from '../../services/CaptchaChallengeService';
import type { IModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import type { IReportIntakeRepository } from '../../repositories/ReportIntakeRepository';

const handlerApplications = new WeakMap<InteractionHandler, BotApplication>();
function buildHandler(
  ...args: ConstructorParameters<typeof InteractionHandler>
): InteractionHandler {
  args[14] ??= {
    findById: jest.fn(async (id: string) => ({ id, server_id: 'guild-1', user_id: 'user-1' })),
  } as unknown as IDetectionEventsRepository;
  if (!args[12])
    args[12] = buildCaseApplication({
      client: args[0],
      captchaChallengeService: args[16] ?? null,
      threadManager: args[6],
      notificationManager: args[1],
      setupDiagnosticsService: args[8],
      accountQuarantineService: args[15] ?? null,
      configService: args[4],
      verificationEventRepository: args[5],
      securityActionService: args[3],
      userModerationService: args[2],
      roleGateService: args[13] ?? null,
      detectionEventsRepository: args[14],
    });
  const handler = new InteractionHandler(...args);
  handlerApplications.set(handler, args[12]);
  return handler;
}

const buildMember = (guildId: string, userId: string, displayName = 'test-user'): GuildMember =>
  ({
    id: userId,
    guild: { id: guildId, roles: { cache: new Map() } } as unknown as Guild,
    displayName,
    nickname: displayName,
    user: {
      id: userId,
      username: displayName,
      tag: `${displayName}#0001`,
    } as User,
    permissions: { has: jest.fn().mockReturnValue(false) },
  }) as unknown as GuildMember;

const buildGuildMemberFetchMock = (): jest.Mock =>
  jest.fn(async (query: string | { user?: string | string[] }) => {
    if (typeof query === 'string') {
      return buildMember('guild-1', query);
    }

    if (typeof query.user === 'string') return buildMember('guild-1', query.user);
    const userIds = Array.isArray(query.user) ? query.user : [];
    return new Map(userIds.map((userId) => [userId, buildMember('guild-1', userId)]));
  });

const buildInteraction = (customId: string, guildId: string, user: User): ButtonInteraction => {
  const interaction = {
    id: 'interaction-1',
    message: { id: 'message-ver-1' },
    channelId: 'admin-text-channel',
    customId,
    guildId,
    channel: { id: 'channel-1', type: ChannelType.GuildText },
    user,
    deferred: false,
    replied: false,
    deferUpdate: jest.fn().mockImplementation(async () => {
      interaction.deferred = true;
    }),
    deferReply: jest.fn().mockImplementation(async () => {
      interaction.deferred = true;
    }),
    editReply: jest.fn().mockImplementation(async () => {
      interaction.replied = true;
    }),
    followUp: jest.fn().mockResolvedValue(undefined),
    reply: jest.fn().mockImplementation(async () => {
      interaction.replied = true;
    }),
    update: jest.fn().mockImplementation(async () => {
      interaction.replied = true;
    }),
    showModal: jest.fn().mockResolvedValue(undefined),
  };
  return interaction as unknown as ButtonInteraction;
};

const buildSetupInteraction = (getTextInputValue: jest.Mock): ModalSubmitInteraction =>
  ({
    customId: SETUP_VERIFICATION_MODAL_ID,
    guildId: 'guild-1',
    user: { id: 'admin-1' },
    fields: { getTextInputValue },
    reply: jest.fn().mockResolvedValue(undefined),
    deferReply: jest.fn().mockResolvedValue(undefined),
    editReply: jest.fn().mockResolvedValue(undefined),
  }) as unknown as ModalSubmitInteraction;

const issueModerationModal = async (
  handler: InteractionHandler,
  interaction: ModalSubmitInteraction,
  action: 'ban' | 'kick' | 'observed_ban' | 'observed_kick' = 'ban',
  userId = 'user-1'
): Promise<string> => {
  const source = action.startsWith('observed_')
    ? buildAdminActionCustomId(action, 'observed', userId, 'det-1')
    : buildAdminActionCustomId(action, 'case', userId, undefined, 'ver-1');
  const button = buildInteraction(source, interaction.guildId!, interaction.user);
  Object.assign(button, { memberPermissions: interaction.memberPermissions });
  await handler.handleButtonInteraction(button);
  expect(button.showModal).toHaveBeenCalledTimes(1);
  expect(button.update).not.toHaveBeenCalled();
  const modal = (button.showModal as jest.Mock).mock.calls[0][0].toJSON();
  Object.assign(interaction, { customId: modal.custom_id });
  return modal.components[0].content;
};

const buildSelectInteraction = (
  customId: string,
  values: string[],
  guildId: string,
  user: User
): StringSelectMenuInteraction => {
  const interaction = {
    customId,
    values,
    guildId,
    user,
    deferReply: jest.fn().mockImplementation(async () => {
      interaction.deferred = true;
    }),
    deferred: false,
    replied: false,
    editReply: jest.fn().mockImplementation(async () => {
      interaction.replied = true;
    }),
    followUp: jest.fn().mockResolvedValue(undefined),
    reply: jest.fn().mockImplementation(async () => {
      interaction.replied = true;
    }),
    update: jest.fn().mockImplementation(async () => {
      interaction.replied = true;
    }),
  };
  return interaction as unknown as StringSelectMenuInteraction;
};

const grantInteractionPermissions = (
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction
): void => {
  Object.assign(interaction, {
    memberPermissions: { has: jest.fn().mockReturnValue(true) },
  });
};

const grantOnlyModerationPermission = (
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction
): void => {
  Object.assign(interaction, {
    memberPermissions: {
      has: jest.fn(
        (permission: bigint) =>
          permission === PermissionFlagsBits.ManageGuild ||
          permission === PermissionFlagsBits.ModerateMembers
      ),
    },
  });
};

const grantOnlyBanMembersPermission = (
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction
): void => {
  Object.assign(interaction, {
    memberPermissions: {
      has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.BanMembers),
    },
  });
};

const grantOnlyKickMembersPermission = (
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction
): void => {
  Object.assign(interaction, {
    memberPermissions: {
      has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.KickMembers),
    },
  });
};

const buildNoIssueSetupDiagnosticsService = (): any => ({
  validateGuildSetup: jest.fn(),
  validateSetupCandidate: jest.fn().mockResolvedValue({
    guildId: 'guild-1',
    checkedAt: new Date('2026-01-01T00:00:00.000Z'),
    issues: [],
    errorCount: 0,
    warningCount: 0,
  }),
});

const buildVerificationEvent = (
  id: string,
  userId: string,
  updatedAt = new Date('2026-06-01T00:00:00.000Z')
): VerificationEvent => ({
  id,
  server_id: 'guild-1',
  user_id: userId,
  detection_event_id: null,
  thread_id: `thread-${id}`,
  private_evidence_thread_id: null,
  notification_channel_id: null,
  notification_message_id: `message-${id}`,
  status: VerificationStatus.PENDING,
  case_revision: 0,
  created_at: updatedAt,
  updated_at: updatedAt,
  resolved_at: null,
  resolved_by: null,
  notes: null,
  metadata: null,
});

const readyAccountQuarantinePreview: AccountQuarantinePreview = {
  enabled: true,
  caseRoleId: 'case-role-1',
  canContain: true,
  rolePreview: {
    purpose: RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT,
    originalRoleIds: ['role-1'],
    plannedRoleIds: ['role-1'],
    privilegedRoleIds: [],
    skippedRoles: [],
  },
  lockdown: {
    guildId: 'guild-1',
    checkedAt: new Date('2026-08-18T12:00:00.000Z'),
    enabled: true,
    allowedChannelIds: [],
    allowedCategoryIds: [],
    autoAllowedChannelIds: [],
    issues: [],
    plannedActions: [],
    appliedActions: [],
    failedActions: [],
    syncedAllowedChannels: [],
    unsyncedAllowedChannels: [],
    errorCount: 0,
    warningCount: 0,
  },
  memberAudit: {
    memberId: 'user-1',
    bypasses: [],
    retainedPrivilegedRoleIds: [],
    retainedAdministratorRoleIds: [],
    unremovablePrivilegeReasons: [],
  },
};

const buildAccountQuarantineModalCustomId = (
  handler: InteractionHandler,
  event: VerificationEvent,
  preview: AccountQuarantinePreview = readyAccountQuarantinePreview
): string => {
  const fingerprint = buildAccountQuarantinePreviewFingerprint(preview, {
    adminNotificationReady: false,
    recoveryThreadId: event.thread_id,
    recoveryThreadReady: false,
  });
  handlerApplications.get(handler)!.quarantineRuntime.previews.record({
    guildId: event.server_id,
    actorId: 'admin-1',
    caseId: event.id,
    targetUserId: event.user_id!,
    fingerprint,
    expiresAt: Date.now() + 600000,
  });
  return `verification:qa:${event.user_id}:${event.id}:${fingerprint.slice(0, 20)}`;
};

describe('InteractionHandler (unit)', () => {
  const originalDrasilWebPublicUrl = process.env.DRASIL_WEB_PUBLIC_URL;
  const originalNextPublicAppUrl = process.env.NEXT_PUBLIC_APP_URL;
  let client: Client;
  let userModerationService: jest.Mocked<IUserModerationService>;
  let securityActionService: jest.Mocked<ISecurityActionService>;
  let notificationManager: jest.Mocked<INotificationManager>;
  let configService: jest.Mocked<IConfigService>;
  let verificationEventRepository: jest.Mocked<IVerificationEventRepository>;
  let threadManager: jest.Mocked<IThreadManager>;
  let adminActionRepository: jest.Mocked<IAdminActionRepository>;

  beforeEach(() => {
    delete process.env.DRASIL_WEB_PUBLIC_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
    client = {
      users: { fetch: jest.fn(async (id: string) => ({ id })) },
      channels: { fetch: jest.fn().mockResolvedValue(null) },
      guilds: {
        fetch: jest.fn().mockResolvedValue({
          members: {
            me: { permissions: { has: jest.fn().mockReturnValue(true) } },
            fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
            fetch: buildGuildMemberFetchMock(),
          },
        }),
      },
    } as unknown as Client;

    userModerationService = {
      applyCaseRole: jest.fn().mockResolvedValue(true),
      verifyUser: jest.fn().mockResolvedValue(true),
      resolveCaptchaCase: jest.fn().mockResolvedValue({ status: 'resolved' }),
      kickUser: jest.fn().mockResolvedValue(true),
      banUser: jest.fn().mockResolvedValue(true),
      banUserById: jest.fn().mockResolvedValue(true),
      syncAlreadyBannedUser: jest.fn().mockResolvedValue(1),
      closeCaseNoAction: jest.fn().mockResolvedValue(1),
      recordObservedDiscordBan: jest.fn().mockResolvedValue(0),
      recordObservedDiscordKick: jest.fn().mockResolvedValue(0),
      findLatestKickOutcome: jest.fn().mockResolvedValue(null),
      recordMemberLeftGuild: jest.fn().mockResolvedValue(0),
    };
    securityActionService = {
      recordAutomaticResponseFailure: jest.fn().mockResolvedValue(undefined),
      prepareReportBanReview: jest.fn(),
      reviewUncertainReportBan: jest.fn(),
      reconcileReportBan: jest.fn().mockResolvedValue({ status: 'banned' }),
      handleSuspiciousMessage: jest.fn().mockResolvedValue(true),
      handleSuspiciousJoin: jest.fn().mockResolvedValue(true),
      handleHoneypotRoleAssignment: jest.fn().mockResolvedValue(true),
      observeSuspiciousMessage: jest.fn().mockResolvedValue(true),
      recordSuspiciousMessage: jest.fn().mockResolvedValue('detection-1'),
      openCaseForSuspiciousMessage: jest.fn().mockResolvedValue(true),
      openCaseForSuspiciousJoin: jest.fn().mockResolvedValue(true),
      handleManualFlag: jest.fn().mockResolvedValue(true),
      openAdminCase: jest.fn().mockResolvedValue({
        opened: true,
        caseRoleAttempted: false,
        caseRoleActive: false,
      }),
      refreshCaseNotification: jest.fn().mockResolvedValue({
        refreshed: true,
        message: 'Refreshed pending case notification for test-user#0001.',
      }),
      recordDiscordPendingMemberState: jest.fn().mockResolvedValue(null),
      repairActiveCase: jest.fn().mockResolvedValue({
        repaired: true,
        message: 'Repaired active verification case for test-user#0001.',
        threadId: 'thread-1',
        threadCreated: false,
        userAdded: true,
        promptSent: true,
        promptAlreadyPresent: false,
      }),
      intakeRoleMembers: jest.fn().mockResolvedValue({} as any),
      handleUserReport: jest.fn().mockResolvedValue(true),
      handleConfirmedReportIntake: jest.fn().mockResolvedValue(true),
      hasConfirmedReportIntakeReceipt: jest.fn().mockResolvedValue(false),
      handleMessageReport: jest.fn().mockResolvedValue(true),
      openObservedDetectionCase: jest.fn().mockResolvedValue(true),
      restrictObservedDetection: jest.fn().mockResolvedValue(true),
      banObservedDetection: jest.fn().mockResolvedValue(true),
      kickObservedDetection: jest.fn().mockResolvedValue(true),
      banObservedDetectionById: jest.fn().mockResolvedValue(true),
      dismissObservedDetection: jest.fn().mockResolvedValue(true),
      undoObservedDetectionAction: jest.fn().mockResolvedValue(AdminActionType.DISMISS),
      excludeDetectionFromAccounting: jest.fn().mockResolvedValue({} as any),
      restoreDetectionAccounting: jest.fn().mockResolvedValue({} as any),
      recordRejoinAfterKickDetection: jest.fn().mockResolvedValue({} as any),
      reopenVerification: jest.fn().mockResolvedValue(true),
    };
    notificationManager = {
      upsertSuspiciousUserNotification: jest.fn().mockResolvedValue(null),
      logActionToMessage: jest.fn().mockResolvedValue(true),
      setupVerificationChannel: jest.fn().mockResolvedValue('channel-1'),
      handleHistoryButtonClick: jest.fn().mockResolvedValue(true),
      updateNotificationButtons: jest.fn().mockResolvedValue(undefined),
      updateVerificationThreadAnalysis: jest.fn().mockResolvedValue(true),
      mirrorVerificationThreadMessageToEvidenceThread: jest.fn().mockResolvedValue(false),
      notifyVerificationThreadUserResponse: jest.fn().mockResolvedValue(true),
      notifyAccountQuarantineAttention: jest.fn().mockResolvedValue(true),
      upsertObservedDetectionNotification: jest.fn().mockResolvedValue(null),
      markObservedDetectionActionTaken: jest.fn().mockResolvedValue(true),
      restoreObservedDetectionActions: jest.fn().mockResolvedValue(true),
    };
    configService = {
      initialize: jest.fn().mockResolvedValue(undefined),
      getCachedServerConfig: jest.fn(),
      getServerConfig: jest
        .fn()
        .mockResolvedValue({ settings: { account_quarantine_enabled: true } }),
      updateSetupConfiguration: jest.fn().mockResolvedValue({}),
      updateServerConfig: jest.fn().mockResolvedValue({}),
      getServerSettings: jest.fn(),
      updateServerSettings: jest.fn(),
      getHeuristicSettings: jest.fn(),
      updateHeuristicSettings: jest.fn(),
      resetHeuristicSettings: jest.fn(),
      getAdminChannel: jest.fn(),
      getVerificationChannel: jest.fn(),
      getCaseRole: jest.fn(),
      clearCache: jest.fn(),
    } as unknown as jest.Mocked<IConfigService>;
    verificationEventRepository = {
      findActiveByUserAndServer: jest.fn(
        async (userId: string, serverId: string): Promise<VerificationEvent | null> =>
          serverId === 'guild-1' ? buildVerificationEvent('ver-1', userId) : null
      ),
      findByUserAndServer: jest.fn(
        async (userId: string, serverId: string): Promise<VerificationEvent[]> =>
          serverId === 'guild-1' ? [buildVerificationEvent('ver-1', userId)] : []
      ),
      findByDetectionEvent: jest.fn(),
      findPendingByServer: jest.fn(),
      findReviewablePendingByServer: jest.fn(),
      scheduleCaseReview: jest.fn(),
      findParkedByServer: jest.fn(),
      findExpiredCaseRoleReleases: jest.fn(),
      findExpiredQuarantineAttempts: jest.fn(),
      markParkedContainmentIncomplete: jest.fn(),
      findResolvedWithThreadsByServer: jest.fn(),
      createFromDetection: jest.fn(),
      getVerificationHistory: jest.fn(),
      findById: jest.fn(async (id: string) => buildVerificationEvent(id, 'user-1')),
      findByThreadId: jest.fn(),
      claimQuarantineAttempt: jest.fn(),
      claimCaseRoleRelease: jest.fn(),
      claimAccountQuarantineAttention: jest.fn(),
      claimTerminalActions: jest.fn(),
      completeTerminalActions: jest.fn(),
      completeCaseRoleRelease: jest.fn(),
      completeVerificationRelease: jest.fn(),
      completeCaptchaVerification: jest.fn(),
      claimCaptchaPresentation: jest.fn(),
      claimCaptchaFinalization: jest.fn(),
      releaseCaptchaFinalization: jest.fn(),
      reopen: jest.fn(),
      recordSubjectCaseEvidence: jest.fn(),
      rollbackCaseRoleRelease: jest.fn(),
      renewQuarantineAttempt: jest.fn(),
      recordQuarantineCaseRole: jest.fn(),
      recoverExpiredQuarantineAttempt: jest.fn(),
      updateQuarantineAttempt: jest.fn(),
      updatePendingAfterMemberLeft: jest.fn(),
      patchMetadata: jest.fn(),
      setThreadIdentity: jest.fn(),
      update: jest.fn(),
    };
    threadManager = {
      retireReportConfirmationPrompts: jest.fn().mockResolvedValue(undefined),
      retractCaptchaChallenge: jest.fn().mockResolvedValue(true),
      sendCaptchaChallenge: jest.fn().mockResolvedValue('captcha-message-1'),
      sendCaptchaStatus: jest.fn().mockResolvedValue(true),
      createVerificationThread: jest
        .fn()
        .mockResolvedValue({ url: 'https://discord.com/channels/thread-1' } as any),
      createReportReviewThread: jest
        .fn()
        .mockResolvedValue({ url: 'https://discord.com/channels/thread-1' } as any),
      createPrivateEvidenceThread: jest
        .fn()
        .mockResolvedValue({ url: 'https://discord.com/channels/evidence-1' } as any),
      createObservedEvidenceThread: jest.fn().mockResolvedValue({
        id: 'observed-evidence-1',
        url: 'https://discord.com/channels/observed-evidence-1',
      } as any),
      createReportIntakeThread: jest.fn().mockResolvedValue({
        id: 'report-thread-1',
        url: 'https://discord.com/channels/report-thread-1',
      } as any),
      activateReportIntakeThread: jest.fn().mockResolvedValue(true),
      resolveVerificationThread: jest.fn(),
      closeResolvedVerificationThreads: jest
        .fn()
        .mockResolvedValue({ closedAny: false, results: [] }),
      reopenVerificationThread: jest.fn(),
      repairVerificationThread: jest.fn().mockResolvedValue({
        threadId: 'thread-1',
        threadCreated: false,
        userAdded: true,
        promptSent: true,
        promptAlreadyPresent: false,
      }),
    };
    adminActionRepository = {
      findByUserAndServer: jest.fn(),
      findByAdmin: jest.fn(),
      findByVerificationEvent: jest.fn(),
      createAction: jest.fn(),
      getActionHistory: jest.fn(),
    };
  });

  afterEach(() => {
    if (originalDrasilWebPublicUrl === undefined) {
      delete process.env.DRASIL_WEB_PUBLIC_URL;
    } else {
      process.env.DRASIL_WEB_PUBLIC_URL = originalDrasilWebPublicUrl;
    }

    if (originalNextPublicAppUrl === undefined) {
      delete process.env.NEXT_PUBLIC_APP_URL;
    } else {
      process.env.NEXT_PUBLIC_APP_URL = originalNextPublicAppUrl;
    }
  });

  const createHandler = (
    overrides: {
      setupDiagnosticsService?: ISetupDiagnosticsService;
      reportIntakeService?: IReportIntakeService;
      roleGateService?: IRoleGateService;
      detectionEventsRepository?: IDetectionEventsRepository;
      accountQuarantineService?: IAccountQuarantineService;
      captchaChallengeService?: ICaptchaChallengeService;
      actionRequests?: IModerationActionRequestRepository;
      reportIntakes?: IReportIntakeRepository;
    } = {}
  ): InteractionHandler =>
    buildHandler(
      client,
      notificationManager,
      userModerationService,
      securityActionService,
      configService,
      verificationEventRepository,
      threadManager,
      adminActionRepository,
      overrides.setupDiagnosticsService,
      overrides.reportIntakeService,
      undefined,
      undefined,
      undefined,
      overrides.roleGateService,
      overrides.detectionEventsRepository,
      overrides.accountQuarantineService,
      overrides.captchaChallengeService,
      overrides.actionRequests,
      overrides.reportIntakes
    );

  const enableModeratorBanActions = (): void => {
    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings: { [MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY]: true },
    });
  };

  const enableObservedKickActions = (): void => {
    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings: { [OBSERVED_ACTION_KICK_ENABLED_SETTING_KEY]: true },
    });
  };

  it('opens a case from the native Open Case modal reason', async () => {
    securityActionService.openAdminCase.mockResolvedValueOnce({
      opened: true,
      caseRoleAttempted: true,
      caseRoleActive: true,
    });
    const handler = createHandler();
    const interaction = {
      customId: buildOpenCaseContextModalCustomId('user-2'),
      guildId: 'guild-1',
      user: { id: 'admin-1' },
      memberPermissions: { has: jest.fn().mockReturnValue(true) },
      fields: {
        getTextInputValue: jest.fn(() => 'manual review'),
      },
      deferred: false,
      replied: false,
      deferReply: jest.fn().mockImplementation(async () => {
        interaction.deferred = true;
      }),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(interaction);

    expect(interaction.fields.getTextInputValue).toHaveBeenCalledWith(
      OPEN_CASE_CONTEXT_REASON_FIELD_ID
    );
    expect(securityActionService.openAdminCase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-2' }),
      interaction.user,
      {
        action: 'open_case',
        reason: 'manual review',
      }
    );
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Opened a case for test-user#0001 and applied the case role.',
      allowedMentions: { parse: [] },
    });
  });

  it('opens a case from the native Open Case message modal with source metadata', async () => {
    securityActionService.openAdminCase.mockResolvedValueOnce({
      opened: true,
      caseRoleAttempted: true,
      caseRoleActive: true,
    });
    const sourceMessage = {
      id: 'message-1',
      guildId: 'guild-1',
      author: { id: 'user-2' },
      channelId: 'channel-1',
      url: 'https://discord.com/channels/guild-1/channel-1/message-1',
    } as Message;
    const sourceFetch = jest.fn().mockResolvedValue(sourceMessage);
    Object.assign(client, {
      channels: {
        fetch: jest.fn().mockResolvedValue({
          messages: {
            fetch: sourceFetch,
          },
        }),
      },
    });
    const handler = createHandler();
    const interaction = {
      customId: buildOpenCaseMessageContextModalCustomId('user-2', 'channel-1', 'message-1'),
      guildId: 'guild-1',
      user: { id: 'admin-1' },
      memberPermissions: { has: jest.fn().mockReturnValue(true) },
      fields: {
        getTextInputValue: jest.fn(() => 'message review'),
      },
      deferred: false,
      replied: false,
      deferReply: jest.fn().mockImplementation(async () => {
        interaction.deferred = true;
      }),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(interaction);

    expect((client as any).channels.fetch).toHaveBeenCalledWith('channel-1');
    expect(sourceFetch).toHaveBeenCalledWith('message-1');
    expect(securityActionService.openAdminCase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-2' }),
      interaction.user,
      {
        action: 'open_case',
        reason: 'message review',
        metadata: {
          source: 'message_context_case',
          source_channel_id: 'channel-1',
          source_message_id: 'message-1',
        },
        sourceMessage,
      }
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Opened a case for test-user#0001 and applied the case role.',
      allowedMentions: { parse: [] },
    });
  });

  it('rejects native Open Case modal submits without administrator permission', async () => {
    const handler = createHandler();
    const interaction = {
      customId: buildOpenCaseContextModalCustomId('user-2'),
      guildId: 'guild-1',
      user: { id: 'member-1' },
      memberPermissions: { has: jest.fn().mockReturnValue(false) },
      fields: {
        getTextInputValue: jest.fn(),
      },
      deferred: false,
      replied: false,
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(interaction);

    expect(interaction.fields.getTextInputValue).not.toHaveBeenCalled();
    expect(securityActionService.openAdminCase).not.toHaveBeenCalled();
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'You need Moderate Members permission to open a case.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('routes report intake admin action buttons to the report handler', async () => {
    const staffMember = {
      ...buildMember('guild-1', 'staff-1'),
      permissions: {
        has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.ModerateMembers),
      },
    } as unknown as GuildMember;
    (client.guilds.fetch as jest.Mock).mockResolvedValueOnce({
      id: 'guild-1',
      roles: { fetch: jest.fn().mockResolvedValue(undefined) },
      members: { fetch: jest.fn().mockResolvedValue(staffMember) },
    });
    const reportIntakeService = {
      findIntakeById: jest.fn().mockResolvedValue({
        id: 'intake-1',
        server_id: 'guild-1',
        reporter_id: 'reporter-1',
        thread_id: 'report-thread-1',
        status: ReportIntakeStatus.COLLECTING_EVIDENCE,
        summary: null,
        confirmed_target_user_id: null,
        created_at: null,
        updated_at: null,
        closed_at: null,
        metadata: null,
      }),
    };
    const handler = createHandler({ reportIntakeService: reportIntakeService as any });
    const interaction = buildInteraction(
      buildReportIntakeAdminActionsCustomId('intake-1'),
      'guild-1',
      {
        id: 'staff-1',
      } as User
    );
    (interaction as any).channel = {
      id: 'report-thread-1',
      isThread: jest.fn().mockReturnValue(true),
      send: jest.fn().mockResolvedValue(undefined),
    };
    (interaction as any).channelId = 'report-thread-1';

    await handler.handleButtonInteraction(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect((interaction.deferReply as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      reportIntakeService.findIntakeById.mock.invocationCallOrder[0]
    );
    expect(reportIntakeService.findIntakeById).toHaveBeenCalledWith('intake-1');
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Admin actions for report intake `intake-1`.'),
      })
    );
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it('handles verify button by calling UserModerationService', async () => {
    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:confirm_verify:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.verifyUser).toHaveBeenCalledTimes(1);
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'User <@user-1> has been verified and can now access the server.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('verifies the user when role gate preview fails', async () => {
    const roleGateService = {
      previewResolution: jest.fn().mockRejectedValue(new Error('role gate unavailable')),
      formatResolutionConfirmation: jest.fn().mockReturnValue(null),
      applyResolution: jest.fn().mockResolvedValue({ applied: true }),
    } as unknown as jest.Mocked<IRoleGateService>;
    const handler = createHandler({ roleGateService });
    const interaction = buildInteraction('admin_actions:confirm_verify:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(roleGateService.previewResolution).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' })
    );
    expect(userModerationService.verifyUser).toHaveBeenCalledTimes(1);
    expect(roleGateService.applyResolution).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'User <@user-1> has been verified and can now access the server.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('maps legacy restrict-user case action to repair', async () => {
    const activeCase = buildVerificationEvent('ver-restrict', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(activeCase);
    verificationEventRepository.findById.mockResolvedValue(activeCase);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([activeCase]);
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_restrict_user:case:user-1',
      'guild-1',
      { id: 'admin-1' } as User
    );
    Object.assign(interaction, { message: { id: activeCase.notification_message_id } });
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.repairActiveCase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' })
    );
    expect(notificationManager.updateNotificationButtons).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Repaired active verification case for test-user#0001.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each([
    ['restrict_user-1', 'Repair the active verification case for <@user-1>?'],
    [
      'close_user-1',
      'Close pending verification cases for <@user-1> without verifying or banning them? The case role will be removed.',
    ],
  ])('opens an ephemeral confirmation for persistent %s button', async (customId, message) => {
    const handler = createHandler();
    const interaction = buildInteraction(customId, 'guild-1', { id: 'admin-1' } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: message, flags: MessageFlags.Ephemeral })
    );
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it('maps legacy lift-restriction case action to close no-action', async () => {
    const activeCase = buildVerificationEvent('ver-lift', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(activeCase);
    verificationEventRepository.findById.mockResolvedValue(activeCase);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([activeCase]);
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_lift_restriction:case:user-1',
      'guild-1',
      { id: 'admin-1' } as User
    );
    Object.assign(interaction, { message: { id: activeCase.notification_message_id } });
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.closeCaseNoAction).toHaveBeenCalledWith(
      expect.objectContaining({ members: expect.any(Object) }),
      'user-1',
      interaction.user,
      'Closed with no action by moderator.'
    );
    expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
    expect(notificationManager.updateNotificationButtons).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Closed 1 pending verification case for <@user-1> with no action.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('handles close-no-action button by calling UserModerationService', async () => {
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_close_no_action:case:user-1',
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.closeCaseNoAction).toHaveBeenCalledWith(
      expect.objectContaining({ members: expect.any(Object) }),
      'user-1',
      interaction.user,
      'Closed with no action by moderator.'
    );
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Closed 1 pending verification case for <@user-1> with no action.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('rejects a stale close-no-action confirmation for an account quarantine', async () => {
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue({
      ...buildVerificationEvent('ver-parked', 'user-1'),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
    });
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_close_no_action:case:user-1',
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.closeCaseNoAction).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content:
        'An account quarantine can only be released with Verify User, Kick User, or Ban User.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('closes with no action when role gate preview fails', async () => {
    const roleGateService = {
      previewResolution: jest.fn().mockRejectedValue(new Error('role gate unavailable')),
      formatResolutionConfirmation: jest.fn().mockReturnValue(null),
      applyResolution: jest.fn().mockResolvedValue({ applied: true }),
    } as unknown as jest.Mocked<IRoleGateService>;
    const handler = createHandler({ roleGateService });
    const interaction = buildInteraction(
      'admin_actions:confirm_close_no_action:case:user-1',
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(roleGateService.previewResolution).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' })
    );
    expect(userModerationService.closeCaseNoAction).toHaveBeenCalledWith(
      expect.objectContaining({ members: expect.any(Object) }),
      'user-1',
      interaction.user,
      'Closed with no action by moderator.'
    );
    expect(roleGateService.applyResolution).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Closed 1 pending verification case for <@user-1> with no action.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('does not apply role gate cleanup when close-no-action finds no pending case', async () => {
    userModerationService.closeCaseNoAction.mockResolvedValue(0);
    const roleGateService = {
      previewResolution: jest.fn().mockResolvedValue({ enabled: true }),
      formatResolutionConfirmation: jest.fn().mockReturnValue(null),
      applyResolution: jest.fn().mockResolvedValue({ applied: true }),
    } as unknown as jest.Mocked<IRoleGateService>;
    const handler = createHandler({ roleGateService });
    const interaction = buildInteraction(
      'admin_actions:confirm_close_no_action:case:user-1',
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(roleGateService.previewResolution).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' })
    );
    expect(roleGateService.applyResolution).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'No pending verification cases remain for <@user-1>.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('opens the confirmation modal when role gate preview fails', async () => {
    const roleGateService = {
      previewResolution: jest.fn().mockRejectedValue(new Error('role gate unavailable')),
      formatResolutionConfirmation: jest.fn().mockReturnValue('Role gate should not render'),
      applyResolution: jest.fn().mockResolvedValue({ applied: true }),
    } as unknown as jest.Mocked<IRoleGateService>;
    const handler = createHandler({ roleGateService });
    const interaction = buildInteraction('close_user-1', 'guild-1', { id: 'admin-1' } as User);
    Object.assign(interaction, {
      guild: {
        members: {
          fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')),
        },
      },
    });
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(roleGateService.previewResolution).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' })
    );
    expect(roleGateService.formatResolutionConfirmation).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Close pending verification cases for <@user-1> without verifying or banning them? The case role will be removed.',
        flags: MessageFlags.Ephemeral,
      })
    );
  });

  describe('review next', () => {
    const next = 'case_digest:next';
    const actor = { id: 'admin-1' } as User;
    const old = {
      ...buildVerificationEvent('ver-old', 'old-user', new Date('2026-01-01T00:00:00Z')),
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.NOT_APPLICABLE,
      case_kind: CaseKind.STANDARD,
    };
    const button = (customId: string, user = actor) => {
      const interaction = buildInteraction(customId, 'guild-1', user);
      grantOnlyModerationPermission(interaction);
      return interaction;
    };
    const readResponse = (interaction: ButtonInteraction) => {
      const payload = (interaction.editReply as jest.Mock).mock.calls[0][0];
      const buttons = payload.components.flatMap(
        (row: ActionRowBuilder<ButtonBuilder>) => row.toJSON().components
      );
      return { payload, buttons };
    };

    it('loads the live highest priority without acting or offering to reopen resolved cases', async () => {
      const handler = createHandler();
      const reply = {
        ...buildVerificationEvent('ver-reply', 'responder', new Date()),
        metadata: { support_thread_reminder: { userRespondedAt: new Date().toISOString() } },
      };
      verificationEventRepository.findReviewablePendingByServer
        .mockResolvedValueOnce([old, reply])
        .mockResolvedValueOnce([old])
        .mockResolvedValueOnce([]);
      verificationEventRepository.findById.mockImplementation(async (id) =>
        id === reply.id ? reply : old
      );
      const current = button(next);
      await handler.handleButtonInteraction(current);
      expect(current.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      const { payload, buttons } = readResponse(current);
      expect(payload.content).toContain('Member replied');
      expect(payload.content).toContain(
        'Read the reply before deciding whether to restore access.'
      );
      expect(payload.content).toContain('responder');
      expect(payload.allowedMentions.parse).toEqual([]);
      expect(buttons).toContainEqual(expect.objectContaining({ label: 'Verify User' }));
      expect(buttons).not.toContainEqual(expect.objectContaining({ label: 'Review in 24 hours' }));
      const following = button(next);
      await handler.handleButtonInteraction(following);
      expect(readResponse(following).payload.content).toContain('old-user');
      const empty = button(next);
      await handler.handleButtonInteraction(empty);
      expect(readResponse(empty).payload.content).toContain('No cases need review');
      expect(userModerationService.verifyUser).not.toHaveBeenCalled();
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(verificationEventRepository.scheduleCaseReview).not.toHaveBeenCalled();
    });

    const failedCheck = {
      id: 'check',
      generation: 1,
      request_source: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
      pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      status: CaptchaChallengeStatus.PENDING,
      delivered_at: null,
      delivery_error_code: 'discord_delivery_failed',
    };
    const failedCase = {
      ...buildVerificationEvent('ver-trap', 'trap-user', new Date()),
      metadata: { trap_check: { effect: 'delivery_failed', challenge_id: 'check', generation: 1 } },
      captcha_challenges: failedCheck,
    };

    it.each([
      { mode: 'manual', error: null },
      { mode: 'off', error: 'discord_delivery_failed' },
    ])(
      'reviews delivery without offering a retry for $mode and $error',
      async ({ mode, error }) => {
        const check = { ...failedCheck, delivery_error_code: error };
        const event = { ...failedCase, captcha_challenges: check };
        verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([event]);
        verificationEventRepository.findById.mockResolvedValue(event);
        (configService.getServerConfig as jest.Mock).mockResolvedValue({
          settings: { captcha_mode: mode },
        });
        const handler = createHandler({
          captchaChallengeService: {
            findByCaseId: jest.fn().mockResolvedValue(check),
          } as unknown as ICaptchaChallengeService,
        });
        const interaction = button(next);

        await handler.handleButtonInteraction(interaction);

        const { payload, buttons } = readResponse(interaction);
        expect(payload.content).toContain('Security check delivery failed.');
        expect(payload.content).toMatch(/delivery status.*review the case/i);
        expect(payload.content).not.toMatch(/retry/i);
        expect(buttons).not.toContainEqual(
          expect.objectContaining({ label: 'Retry Security Check' })
        );
      }
    );

    it('builds the retry and its instruction from one validated challenge generation', async () => {
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([failedCase]);
      verificationEventRepository.findById.mockResolvedValue(failedCase);
      (configService.getServerConfig as jest.Mock).mockResolvedValue({
        settings: { captcha_mode: 'manual' },
      });
      const findByCaseId = jest.fn().mockResolvedValue({ ...failedCheck, generation: 2 });
      const handler = createHandler({
        captchaChallengeService: { findByCaseId } as unknown as ICaptchaChallengeService,
      });
      const current = button(next);

      await handler.handleButtonInteraction(current);

      const { payload, buttons } = readResponse(current);
      expect(payload.content).toContain('retry the security check');
      expect(buttons).toContainEqual(
        expect.objectContaining({
          label: 'Retry Security Check',
          custom_id: 'admin_actions:cpr:c:trap-user:check:1',
        })
      );
      expect(findByCaseId).not.toHaveBeenCalled();
    });

    it('shows the current failed check and rejects a replacement during selection', async () => {
      const handler = createHandler();
      const event = failedCase;
      const check = failedCheck;
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([event]);
      verificationEventRepository.findById.mockResolvedValueOnce(event).mockResolvedValueOnce({
        ...event,
        captcha_challenges: {
          ...check,
          generation: 2,
          delivered_at: new Date(),
          delivery_error_code: null,
        },
      });

      const current = button(next);
      await handler.handleButtonInteraction(current);
      const text = readResponse(current).payload.content;
      expect(text).toContain('Security check delivery failed.');
      expect(text).toMatch(/delivery status.*review the case/i);
      const replaced = button(next);
      await handler.handleButtonInteraction(replaced);
      expect(readResponse(replaced).payload.content).toContain('This case changed.');
      expect(userModerationService.verifyUser).not.toHaveBeenCalled();
      expect(userModerationService.banUser).not.toHaveBeenCalled();
    });

    it('does not show a case that another moderator resolved during selection', async () => {
      const handler = createHandler();
      verificationEventRepository.findReviewablePendingByServer
        .mockResolvedValueOnce([old])
        .mockResolvedValue([]);
      verificationEventRepository.findById.mockResolvedValue({
        ...old,
        status: VerificationStatus.VERIFIED,
      });
      const current = button(next);
      await handler.handleButtonInteraction(current);
      const { payload, buttons } = readResponse(current);
      expect(payload.content).not.toContain('old-user');
      expect(buttons).not.toContainEqual(expect.objectContaining({ label: 'Reopen Verification' }));
    });

    it('does not offer a scheduled review during a combined moderation operation', async () => {
      const handler = createHandler();
      const busy = { ...old, metadata: { active_moderation_operation: { id: 'busy' } } };
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([busy]);
      verificationEventRepository.findById.mockResolvedValue(busy);
      const current = button(next);
      await handler.handleButtonInteraction(current);
      const { payload, buttons } = readResponse(current);
      expect(payload.content).toContain('old-user');
      expect(buttons).not.toContainEqual(expect.objectContaining({ label: 'Review in 24 hours' }));
      expect(verificationEventRepository.scheduleCaseReview).not.toHaveBeenCalled();
    });

    it('shows a concrete deadline and saves only the current moderator with no access or communication change', async () => {
      const handler = createHandler();
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([old]);
      verificationEventRepository.findById.mockResolvedValue(old);
      verificationEventRepository.scheduleCaseReview.mockImplementation(
        async (event, owner, reviewAfter) => ({
          ...event,
          review_after: reviewAfter,
          metadata: { review_owner_id: owner },
        })
      );
      const current = button(next);
      const start = Date.now();
      await handler.handleButtonInteraction(current);
      const { payload, buttons } = readResponse(current);
      expect(payload.content).toContain('Access review due');
      expect(payload.content).toMatch(/<t:\d+:f>/);
      expect(payload.content).toMatch(/access and member reminders stay unchanged/i);
      const take = buttons.find((b: { label: string }) => b.label === 'Review in 24 hours');
      expect(take.custom_id.length).toBeLessThanOrEqual(100);
      const confirmation = button(take.custom_id);
      await handler.handleButtonInteraction(confirmation);
      expect(verificationEventRepository.scheduleCaseReview).toHaveBeenCalledWith(
        old,
        'admin-1',
        expect.any(Date)
      );
      const deadline = verificationEventRepository.scheduleCaseReview.mock.calls[0][2];
      expect(Math.abs(deadline.getTime() - start - 86400000)).toBeLessThan(60000);
      expect(payload.content).toContain('<t:' + Math.floor(deadline.getTime() / 1000) + ':f>');
      const result = readResponse(confirmation);
      expect(result.payload.content).toContain('<@admin-1>');
      expect(result.payload.allowedMentions.parse).toEqual([]);
      expect(result.buttons).toContainEqual(expect.objectContaining({ custom_id: next }));
      expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
      expect(verificationEventRepository.update).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'another moderator', change: {}, actorId: 'different' },
      { label: 'assignment', change: { review_after: new Date(Date.now() + 86400000) } },
      { label: 'different revision', change: { case_revision: 4 } },
      { label: 'closed', change: { status: VerificationStatus.VERIFIED } },
      { label: 'parked', change: { attention_state: CaseAttentionState.PARKED } },
      { label: 'activity', change: { updated_at: new Date() } },
      {
        label: 'failure',
        change: {
          metadata: {
            action_failures: [
              { action: 'thread', message: 'failed', at: new Date().toISOString() },
            ],
          },
        },
      },
    ])('refuses an old control after $label', async ({ change, actorId }) => {
      const handler = createHandler();
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([old]);
      verificationEventRepository.findById.mockResolvedValue(old);
      const current = button(next);
      await handler.handleButtonInteraction(current);
      const take = readResponse(current).buttons.find(
        (b: { label: string }) => b.label === 'Review in 24 hours'
      );
      verificationEventRepository.findById.mockResolvedValue({ ...old, ...change });
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([
        { ...old, ...change },
      ]);
      const attempt = button(take.custom_id, actorId ? ({ id: actorId } as User) : actor);
      await handler.handleButtonInteraction(attempt);
      expect(verificationEventRepository.scheduleCaseReview).not.toHaveBeenCalled();
      expect(readResponse(attempt).payload.content).toMatch(/changed|expired/);
    });

    it('revalidates permission on assignment even when the prior offer was valid', async () => {
      const authority = {
        loadFresh: jest
          .fn()
          .mockResolvedValueOnce({
            present: true,
            owner: false,
            userId: actor.id,
            guildId: 'guild-1',
            permissions: '8',
            roleIds: [],
          })
          .mockResolvedValue(null),
      };
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([old]);
      const reviews = createBotCaseReviews(
        { verificationEventRepository, configService },
        authority
      );
      const context = createDiscordActionContext({
        guildId: 'guild-1',
        userId: actor.id,
        requestId: 'request',
      });
      const queue = await reviews.load(context);
      const offer = reviews.offer(actor.id, queue!.actionable[0]);
      expect(await reviews.take(context, offer!.customId)).toBe('denied');
      expect(await reviews.load(context)).toBeNull();
      expect(verificationEventRepository.findReviewablePendingByServer).toHaveBeenCalledTimes(1);
      expect(verificationEventRepository.scheduleCaseReview).not.toHaveBeenCalled();
    });

    it('shows an assigned case and deadline in the full queue without another assignment button', async () => {
      const handler = createHandler();
      const deadline = new Date(Date.now() + 3600000);
      const assigned = { ...old, review_after: deadline, metadata: { review_owner_id: 'owner-1' } };
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([assigned]);
      verificationEventRepository.findById.mockResolvedValue(assigned);
      const queue = button(CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID);
      await handler.handleButtonInteraction(queue);
      const option = (queue.editReply as jest.Mock).mock.calls[0][0].components[0].toJSON()
        .components[0].options[0];
      expect(option.description).toContain('Review scheduled');
      expect(option.description).toContain('owner-1');
      expect(option.description).toContain('UTC');
      const select = buildSelectInteraction(
        buildCaseReviewDigestSelectCustomId(0),
        [old.id],
        'guild-1',
        actor
      );
      grantOnlyModerationPermission(select);
      await handler.handleStringSelectMenuInteraction(select);
      const response = (select.editReply as jest.Mock).mock.calls[0][0];
      expect(response.content).toContain('<@owner-1>');
      expect(response.content).toContain('<t:' + Math.floor(deadline.getTime() / 1000) + ':f>');
      expect(JSON.stringify(response.components)).not.toContain('Review in 24 hours');
    });

    it('rejects assignment after expiry or a concurrent database claim', async () => {
      const handler = createHandler();
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([old]);
      verificationEventRepository.findById.mockResolvedValue(old);
      const current = button(next);
      await handler.handleButtonInteraction(current);
      const take = readResponse(current).buttons.find(
        (b: { label: string }) => b.label === 'Review in 24 hours'
      );
      verificationEventRepository.scheduleCaseReview.mockResolvedValue(null);
      const stale = button(take.custom_id);
      await handler.handleButtonInteraction(stale);
      expect(readResponse(stale).payload.content).toContain('changed');
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60 * 1000);
      try {
        const expired = button(take.custom_id);
        await handler.handleButtonInteraction(expired);
        expect(readResponse(expired).payload.content).toContain('expired');
        expect(verificationEventRepository.scheduleCaseReview).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
    });

    it.each([next, 'case_digest:take:invalid'])(
      'checks moderation permission before opening %s',
      async (customId) => {
        const handler = createHandler();
        const denied = buildInteraction(customId, 'guild-1', actor);
        await handler.handleButtonInteraction(denied);
        expect(denied.reply).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringMatching(/permissions/i),
            flags: MessageFlags.Ephemeral,
          })
        );
        expect(verificationEventRepository.findReviewablePendingByServer).not.toHaveBeenCalled();
        expect(verificationEventRepository.scheduleCaseReview).not.toHaveBeenCalled();
      }
    );
  });

  it('opens a paginated pending-case selector from the digest button', async () => {
    const pendingCases = Array.from({ length: 26 }, (_, index) =>
      buildVerificationEvent(`ver-${index + 1}`, `user-${index + 1}`)
    );
    verificationEventRepository.findReviewablePendingByServer.mockResolvedValue(pendingCases);
    const handler = createHandler();
    const interaction = buildInteraction(CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID, 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Open cases for this server (26 total). Page 1/2.'),
      })
    );
    const response = (interaction.editReply as jest.Mock).mock.calls[0][0];
    const selectMenu = response.components[0].toJSON().components[0];
    expect(selectMenu.options).toHaveLength(25);
    expect(selectMenu.options[0].label).toBe('Case for test-user (user-1)');
    expect(selectMenu.options[0].value).toBe('ver-1');
    const buttons = response.components[1].toJSON().components;
    expect(buttons[0].disabled).toBe(true);
    expect(buttons[1].disabled).toBe(false);
  });

  it('truncates case digest select text to the provided limit', () => {
    const handler = createHandler();

    expect((handler as any).truncateSelectText('a'.repeat(101), 100)).toHaveLength(100);
  });

  it('opens existing admin actions after a digest case is selected', async () => {
    process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasilbot.com';
    const selectedCase: VerificationEvent = {
      ...buildVerificationEvent('ver-selected', 'user-selected'),
      private_evidence_thread_id: 'evidence-thread-1',
      metadata: {
        source_channel_id: 'source-channel-1',
        source_message_id: 'source-message-1',
      },
    };
    verificationEventRepository.findById.mockResolvedValue(selectedCase);
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(selectedCase);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([selectedCase]);
    (configService.getCachedServerConfig as jest.Mock).mockReturnValue({
      admin_channel_id: 'admin-channel-1',
    });
    const handler = createHandler();
    const interaction = buildSelectInteraction(
      buildCaseReviewDigestSelectCustomId(0),
      ['ver-selected'],
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleStringSelectMenuInteraction(interaction);

    expect(verificationEventRepository.findById).toHaveBeenCalledWith('ver-selected', {
      includeReviewCheck: true,
    });
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    const response = (interaction.editReply as jest.Mock).mock.calls[0][0];
    expect(response.content).toContain('Admin actions for test-user (user-selected).');
    expect(response.content).toContain(
      'https://discord.com/channels/guild-1/admin-channel-1/message-ver-selected'
    );
    expect(response.content.match(/https:\/\//g)).toHaveLength(1);
    expect(response.content).not.toContain('Mutating actions require a confirmation step');
    const buttons = response.components.flatMap(
      (row: { toJSON(): { components: any[] } }) => row.toJSON().components
    );
    expect(buttons).toContainEqual(
      expect.objectContaining({
        label: 'Rules for future cases',
        url: 'https://drasilbot.com/admin/guild/guild-1/rules?caseId=ver-selected',
      })
    );
    expect(buttons.map((button: { label?: string }) => button.label)).toContain('Web Case');
    expect(buttons.find((button: { label?: string }) => button.label === 'Web Case')).toMatchObject(
      {
        url: 'https://drasilbot.com/admin/guild/guild-1/cases/ver-selected',
      }
    );
  });

  describe('case rules entry', () => {
    // Match the signed-in browser fixture so it exercises this same private Discord link.
    const guildId = '910000000000000001';
    const caseId = '91000000-0000-4000-8000-000000000001';
    const userId = '910000000000000004';
    const actorId = '910000000000000003';
    const roleId = '910000000000000020';
    const threadId = '910000000000000009';

    function threadMenu(roleIds = [roleId]) {
      process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasilbot.com';
      const event = {
        ...buildVerificationEvent(caseId, userId),
        server_id: guildId,
        thread_id: threadId,
        notes: 'Private case notes',
        private_evidence_thread_id: 'private-evidence',
      };
      verificationEventRepository.findById.mockResolvedValue(event);
      verificationEventRepository.findByUserAndServer.mockResolvedValue([event]);
      (configService.getServerConfig as jest.Mock).mockResolvedValue({
        settings: { case_responder_role_ids: [roleId, guildId] },
      });
      const member = Object.assign(buildMember(guildId, actorId), {
        roles: { cache: new Map([...roleIds, guildId].map((id) => [id, { id }])) },
      });
      const fetch = jest.fn().mockResolvedValue(member);
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        id: guildId,
        members: { fetch, me: { permissions: { has: () => true } } },
        bans: { fetch: jest.fn().mockResolvedValue(null) },
      });
      const button = new NotificationPresentationBuilder()
        .createActionRow(userId, {
          verificationEventId: caseId,
        })
        .toJSON().components[0];
      if (!('custom_id' in button)) throw new Error('Missing case menu');
      expect(button.label).toBe('Admin Actions');
      const interaction = buildInteraction(button.custom_id, guildId, { id: actorId } as User);
      Object.assign(interaction, { channelId: threadId });
      return { interaction, fetch };
    }

    it('offers a private rules link only from a bound thread for a verified responder', async () => {
      const { interaction, fetch } = threadMenu();
      await createHandler().handleButtonInteraction(interaction);

      expect(configService.getServerConfig).toHaveBeenCalledWith(guildId, {
        forceRefresh: true,
        failOnReadError: true,
      });
      expect(fetch).toHaveBeenCalledWith({ user: actorId, force: true });
      expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      const response = (interaction.editReply as jest.Mock).mock.calls[0][0];
      expect(response.content).toBe(
        'Suggest a rule for administrator review. This case stays unchanged.'
      );
      expect(response.allowedMentions).toEqual({ parse: [] });
      expect(response.components).toHaveLength(1);
      expect(response.components[0].toJSON().components).toEqual([
        expect.objectContaining({
          label: 'Rules for future cases',
          style: ButtonStyle.Link,
          url: 'https://drasilbot.com/admin/guild/' + guildId + '/rules?caseId=' + caseId,
        }),
      ]);
      expect(verificationEventRepository.findByUserAndServer).not.toHaveBeenCalled();
      expect(verificationEventRepository.findActiveByUserAndServer).not.toHaveBeenCalled();
      expect(notificationManager.handleHistoryButtonClick).not.toHaveBeenCalled();
    });

    it.each([
      'role removed',
      'different thread',
      'unavailable settings',
      'membership missing',
      'missing web URL',
    ])('denies the rules-only entry on %s', async (reason) => {
      const { interaction, fetch } = threadMenu(reason === 'role removed' ? [] : [roleId]);
      if (reason === 'different thread')
        Object.assign(interaction, { channelId: 'another-thread' });
      if (reason === 'unavailable settings')
        configService.getServerConfig.mockRejectedValue(new Error('unavailable'));
      if (reason === 'membership missing') fetch.mockResolvedValue(null);
      if (reason === 'missing web URL') delete process.env.DRASIL_WEB_PUBLIC_URL;
      await createHandler().handleButtonInteraction(interaction);
      const reply =
        (interaction.editReply as jest.Mock).mock.calls[0]?.[0] ??
        (interaction.reply as jest.Mock).mock.calls[0]?.[0];
      expect(reply.content).toContain('You need moderation permissions');
      expect(reply.components).toBeUndefined();
      expect(verificationEventRepository.findByUserAndServer).not.toHaveBeenCalled();
    });

    it.each([grantOnlyKickMembersPermission, grantOnlyBanMembersPermission])(
      'keeps the rules link out of a menu with only %p',
      async (grant) => {
        const { interaction } = threadMenu([]);
        grant(interaction);
        await createHandler().handleButtonInteraction(interaction);
        const reply = (interaction.reply as jest.Mock).mock.calls[0][0];
        expect(reply.components).toBeDefined();
        const labels = reply.components.flatMap((row: ActionRowBuilder<ButtonBuilder>) =>
          row.toJSON().components.map((button) => ('label' in button ? button.label : undefined))
        );
        expect(labels).not.toContain('Rules for future cases');
      }
    );
  });

  it('warns about an unconfirmed restriction from the linked case menu', async () => {
    const event = {
      ...buildVerificationEvent('ver-1', 'user-1'),
      metadata: { trap_check_hold: { effect: 'held', reason: 'trap_compensation_failed' } },
    };
    verificationEventRepository.findById.mockResolvedValue(event);
    const interaction = buildInteraction(
      buildAdminActionCustomId('menu', 'case', 'user-1', undefined, 'ver-1'),
      'guild-1',
      { id: 'admin-2' } as User
    );
    grantOnlyModerationPermission(interaction);

    await createHandler().handleButtonInteraction(interaction);

    const response = (interaction.reply as jest.Mock).mock.calls[0][0];
    expect(response.content).toContain('Restriction unconfirmed.');
    expect(response.content).toMatch(/access now.*restrictions/i);
    expect(response.content).not.toContain('Case role: applied');
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    expect(userModerationService.verifyUser).not.toHaveBeenCalled();
  });

  it('shows case kick action to kick-only moderators by default', async () => {
    const activeCase = buildVerificationEvent('ver-1', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(activeCase);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([activeCase]);
    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:m:c:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyKickMembersPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    const response = (interaction.reply as jest.Mock).mock.calls[0][0] as any;
    const buttons = response.components.flatMap(
      (row: { toJSON(): { components: any[] } }) => row.toJSON().components
    );
    expect(buttons.map((button: { label?: string }) => button.label)).toEqual(['Kick User']);
  });

  it.each([
    { captcha_mode: 'manual' as const },
    { captcha_method: 'none' as const, captcha_mode: 'suspicious_join' as const },
  ])('binds CAPTCHA controls to the selected case while disabled=%j', async (settings) => {
    const selectedCase = {
      ...buildVerificationEvent('ver-selected', 'user-1'),
      captcha_challenges:
        settings.captcha_method === 'none'
          ? {
              id: 'challenge-1',
              generation: 1,
              status: CaptchaChallengeStatus.PENDING,
              request_source: CaptchaChallengeRequestSource.MODERATOR,
              pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
              delivered_at: null,
              delivery_error_code: null,
            }
          : null,
    };
    const newestCase = buildVerificationEvent('ver-newest', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(newestCase);
    verificationEventRepository.findById.mockResolvedValue(selectedCase);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([newestCase, selectedCase]);
    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings,
    });
    const captchaChallengeService = {
      findByCaseId: jest.fn(),
    } as unknown as ICaptchaChallengeService;
    const handler = createHandler({ captchaChallengeService });
    const interaction = buildInteraction(
      buildAdminActionCustomId('menu', 'case', 'user-1', undefined, 'ver-selected'),
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(verificationEventRepository.findById).toHaveBeenCalledWith('ver-selected', {
      includeReviewCheck: true,
    });
    expect(captchaChallengeService.findByCaseId).not.toHaveBeenCalled();
    const response = (interaction.reply as jest.Mock).mock.calls[0][0];
    expect(response.content).toContain('Case role: applied while this case is open.');
    const buttons = response.components.flatMap(
      (row: { toJSON(): { components: any[] } }) => row.toJSON().components
    );
    if (settings.captcha_method === 'none') {
      expect(buttons.map((button: { label?: string }) => button.label)).not.toContain(
        'Challenge User'
      );
      expect(buttons.map((button: { label?: string }) => button.label)).not.toContain(
        'Retry Security Check'
      );
      expect(buttons.map((button: { label?: string }) => button.label)).toContain(
        'Continue Without Check...'
      );
    } else {
      expect(
        buttons.find((button: { label?: string }) => button.label === 'Challenge User')?.custom_id
      ).toBe('admin_actions:cp:c:user-1:_:ver-selected');
    }
  });

  it('refuses a confirmed CAPTCHA action when the target has left the server', async () => {
    const requestChallenge = jest.fn();
    const captchaChallengeService = { requestChallenge } as any;
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockRejectedValue(new Error('Unknown Member')),
      },
    });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const handler = createHandler({ captchaChallengeService });
    const interaction = buildInteraction(
      buildAdminActionCustomId('confirm_captcha', 'case', 'user-1', undefined, 'ver-1'),
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(requestChallenge).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'The target is no longer a member of this server.',
      flags: MessageFlags.Ephemeral,
    });
    consoleError.mockRestore();
  });

  it('submits the challenge identity carried by a confirmed CAPTCHA retry', async () => {
    const challengeId = '11111111-1111-4111-8111-111111111111';
    const requestChallenge = jest.fn().mockResolvedValue({
      challenge: { id: challengeId, generation: 5 },
      delivered: true,
    });
    configService.getServerConfig.mockResolvedValue({
      settings: { captcha_mode: 'manual' },
    } as any);
    const captchaChallengeService = {
      findByCaseId: jest.fn().mockResolvedValue({
        id: challengeId,
        generation: 4,
        server_id: 'guild-1',
        user_id: 'user-1',
        verification_event_id: 'ver-1',
        status: 'failed',
        case_revision_at_issue: 2,
      }),
      findById: jest.fn().mockResolvedValue({
        id: challengeId,
        generation: 4,
        server_id: 'guild-1',
        user_id: 'user-1',
        verification_event_id: 'ver-1',
      }),
      requestChallenge,
    } as any;
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) },
    });
    const handler = createHandler({ captchaChallengeService });
    const interaction = buildInteraction(
      buildAdminActionCustomId(
        'confirm_captcha_retry',
        'case',
        'user-1',
        undefined,
        undefined,
        undefined,
        challengeId,
        4
      ),
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(captchaChallengeService.findById).toHaveBeenCalledWith(challengeId);
    expect(requestChallenge).toHaveBeenCalledWith({
      expectedChallengeId: challengeId,
      expectedGeneration: 4,
      requestedBy: 'admin-1',
      requestSource: 'moderator',
      retry: true,
      verificationEventId: 'ver-1',
    });
  });

  it('binds the CAPTCHA bypass modal to the displayed challenge generation', async () => {
    const captchaChallengeService = {
      findByCaseId: jest.fn().mockResolvedValue({
        generation: 2,
        id: '11111111-1111-4111-8111-111111111111',
      }),
    } as any;
    const handler = createHandler({ captchaChallengeService });
    const interaction = buildInteraction(
      buildAdminActionCustomId('captcha_bypass', 'case', 'user-1', undefined, 'ver-1'),
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(captchaChallengeService.findByCaseId).toHaveBeenCalledWith('ver-1');
    const modal = (interaction.showModal as jest.Mock).mock.calls[0][0];
    expect(modal.toJSON().custom_id).toBe(
      'captcha:bypass:ver-1:11111111-1111-4111-8111-111111111111:2'
    );
  });

  it('submits the challenge identity carried by the CAPTCHA bypass modal', async () => {
    const bypassChallenge = jest.fn().mockResolvedValue({
      generation: 2,
      id: '11111111-1111-4111-8111-111111111111',
    });
    const captchaChallengeService = {
      bypassChallenge,
      findByCaseId: jest.fn().mockResolvedValue({
        id: '11111111-1111-4111-8111-111111111111',
        generation: 2,
        server_id: 'guild-1',
        user_id: 'user-1',
        verification_event_id: 'ver-1',
        status: 'pending',
        case_revision_at_issue: 2,
      }),
    } as any;
    verificationEventRepository.findById.mockResolvedValue(
      buildVerificationEvent('ver-1', 'user-1')
    );
    const handler = createHandler({ captchaChallengeService });
    const interaction = {
      customId: 'captcha:bypass:ver-1:11111111-1111-4111-8111-111111111111:2',
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn().mockReturnValue('  Reviewed manually.  '),
      },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;
    grantOnlyModerationPermission(interaction);

    await handler.handleModalSubmit(interaction);

    expect(bypassChallenge).toHaveBeenCalledWith({
      expectedChallengeId: '11111111-1111-4111-8111-111111111111',
      expectedGeneration: 2,
      moderatorId: 'admin-1',
      reason: 'Reviewed manually.',
      verificationEventId: 'ver-1',
    });
  });

  it('shows observed admin actions with a resolved display label and no confirmation copy', async () => {
    process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasilbot.com';
    delete process.env.NEXT_PUBLIC_APP_URL;
    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:m:o:user-1:det-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    const response = (interaction.reply as jest.Mock).mock.calls[0][0] as any;
    expect(response.content).toContain('Admin actions for observed alert on test-user (user-1).');
    expect(response.content).not.toContain('Mutating actions require a confirmation step');
    const buttons = response.components.flatMap(
      (row: { toJSON(): { components: any[] } }) => row.toJSON().components
    );
    expect(
      buttons.find((button: { label?: string }) => button.label === 'Web Queue')
    ).toMatchObject({
      url: 'https://drasilbot.com/admin/guild/guild-1/inbox',
    });
  });

  it('labels report-sourced observed admin actions as Close Report', async () => {
    const detectionEventsRepository = {
      findById: jest.fn().mockResolvedValue({
        id: 'det-1',
        server_id: 'guild-1',
        user_id: 'user-1',
        detection_type: DetectionType.USER_REPORT,
      }),
    };
    const handler = createHandler({ detectionEventsRepository: detectionEventsRepository as any });
    const interaction = buildInteraction('admin_actions:m:o:user-1:det-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    const response = (interaction.reply as jest.Mock).mock.calls[0][0] as any;
    const buttons = response.components.flatMap(
      (row: { toJSON(): { components: any[] } }) => row.toJSON().components
    );
    expect(buttons.map((button: { label?: string }) => button.label)).toContain('Close Report');
    expect(buttons.map((button: { label?: string }) => button.label)).not.toContain(
      'Dismiss Alert'
    );
  });

  it('rejects digest-selected cases without a user id', async () => {
    const selectedCase = {
      ...buildVerificationEvent('ver-selected', 'user-selected'),
      user_id: null,
    } as unknown as VerificationEvent;
    verificationEventRepository.findById.mockResolvedValue(selectedCase);
    const handler = createHandler();
    const interaction = buildSelectInteraction(
      buildCaseReviewDigestSelectCustomId(0),
      ['ver-selected'],
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleStringSelectMenuInteraction(interaction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'That case is no longer pending.' })
    );
    expect(verificationEventRepository.findActiveByUserAndServer).not.toHaveBeenCalled();
  });

  it('shows a confirmation modal for the ban button', async () => {
    enableModeratorBanActions();
    const handler = createHandler();
    const interaction = buildInteraction('ban_user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = (interaction.showModal as jest.Mock).mock.calls[0][0] as any;
    expect(modal.toJSON().components[0].content).toMatch(/can’t rejoin until the ban is lifted/i);
    expect(modal.toJSON().components[0].content).toContain('user-1');
    expect(modal.toJSON().components[0].content).toContain('guild-1');
    expect(JSON.stringify(modal.toJSON())).toContain('Reason (optional)');
  });

  it('shows sync existing ban to a Ban Members moderator when a pending case user is already banned', async () => {
    const verificationEvent: VerificationEvent = {
      id: 'ver-1',
      server_id: 'guild-1',
      user_id: 'user-1',
      detection_event_id: null,
      thread_id: null,
      private_evidence_thread_id: null,
      notification_channel_id: null,
      notification_message_id: 'message-1',
      status: VerificationStatus.PENDING,
      case_revision: 0,
      created_at: new Date(),
      updated_at: new Date(),
      resolved_at: null,
      resolved_by: null,
      notes: null,
      metadata: null,
    };
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([verificationEvent]);
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      bans: { fetch: jest.fn().mockResolvedValue({ user: { id: 'user-1' } }) },
      members: {
        me: { permissions: { has: jest.fn().mockReturnValue(true) } },
        fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
        fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'admin-1')),
      },
    });

    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });
    const interaction = buildInteraction('admin_actions:menu:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyBanMembersPermission(interaction);

    Object.assign(interaction, {
      message: { id: verificationEvent.notification_message_id },
      channelId: 'admin-text-channel',
    });
    await handler.handleButtonInteraction(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Discord already shows this user as banned'),
        components: expect.any(Array),
        flags: MessageFlags.Ephemeral,
      })
    );
    const reply = (interaction.reply as jest.Mock).mock.calls[0][0];
    expect(JSON.stringify(reply.components)).toContain('Sync Existing Ban');
    expect(JSON.stringify(reply.components)).not.toContain('Ban User');
  });

  it('syncs pending cases for an already-banned user after confirmation', async () => {
    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });
    const interaction = buildInteraction('admin_actions:confirm_sync_ban:case:user-1', 'guild-1', {
      id: 'ban-mod-1',
    } as User);
    grantOnlyBanMembersPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.syncAlreadyBannedUser).toHaveBeenCalledWith(
      expect.any(Object),
      'user-1',
      interaction.user
    );
    expect(interaction.followUp).toHaveBeenCalledWith({
      content:
        'Synced 1 pending verification case for <@user-1> to banned because Discord already has an existing ban.',
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  });

  it('shows ban-by-id and close actions for a departed pending case', async () => {
    const verificationEvent = {
      ...buildVerificationEvent('ver-left', 'user-1'),
      metadata: { membership_state: 'left_or_removed' },
    };
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([verificationEvent]);
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      bans: { fetch: jest.fn().mockRejectedValue({ code: 10026 }) },
      members: {
        me: { permissions: { has: jest.fn().mockReturnValue(true) } },
        fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
        fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'admin-1')),
      },
    });

    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });
    const interaction = buildInteraction('admin_actions:menu:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    Object.assign(interaction, {
      message: { id: verificationEvent.notification_message_id },
      channelId: 'admin-text-channel',
    });
    await handler.handleButtonInteraction(interaction);

    const reply = (interaction.reply as jest.Mock).mock.calls[0][0];
    const renderedComponents = JSON.stringify(reply.components);
    expect(reply.content).toContain('Membership: left or removed');
    expect(renderedComponents).toContain('Ban by ID');
    expect(renderedComponents).toContain('Close No Action');
    expect(renderedComponents).not.toContain('Verify User');
    expect(renderedComponents).not.toContain('Restrict User');
  });

  it('does not offer close-no-action for a departed incomplete account quarantine', async () => {
    const verificationEvent = {
      ...buildVerificationEvent('ver-left-compromised', 'user-1'),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
      metadata: { membership_state: 'left_or_removed' },
    };
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([verificationEvent]);
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      bans: { fetch: jest.fn().mockRejectedValue({ code: 10026 }) },
      members: {
        me: { permissions: { has: jest.fn().mockReturnValue(true) } },
        fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
        fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'admin-1')),
      },
    });

    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });
    const interaction = buildInteraction('admin_actions:menu:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    Object.assign(interaction, {
      message: { id: verificationEvent.notification_message_id },
      channelId: 'admin-text-channel',
    });
    await handler.handleButtonInteraction(interaction);

    const reply = (interaction.reply as jest.Mock).mock.calls[0][0];
    const renderedComponents = JSON.stringify(reply.components);
    expect(reply.content).toContain('Membership: left or removed');
    expect(renderedComponents).toContain('Ban by ID');
    expect(renderedComponents).not.toContain('Close No Action');
    expect(renderedComponents).not.toContain('Verify User');
  });

  it('does not offer close-no-action or repair for a parked account quarantine', async () => {
    const verificationEvent = {
      ...buildVerificationEvent('ver-parked', 'user-1'),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
    };
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([verificationEvent]);
    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });
    const interaction = buildInteraction('admin_actions:menu:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyModerationPermission(interaction);

    Object.assign(interaction, {
      message: { id: verificationEvent.notification_message_id },
      channelId: 'admin-text-channel',
    });
    await handler.handleButtonInteraction(interaction);

    const reply = (interaction.reply as jest.Mock).mock.calls[0][0];
    const renderedComponents = JSON.stringify(reply.components);
    expect(renderedComponents).toContain('Verify User');
    expect(renderedComponents).not.toContain('Close No Action');
    expect(renderedComponents).not.toContain('Repair Active Case');
    expect(renderedComponents).not.toContain('Create Thread');
  });

  it('does not offer close-no-action for an incomplete account quarantine', async () => {
    const verificationEvent = {
      ...buildVerificationEvent('ver-incomplete', 'user-1'),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
    };
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([verificationEvent]);
    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });
    const interaction = buildInteraction('admin_actions:menu:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyModerationPermission(interaction);

    Object.assign(interaction, {
      message: { id: verificationEvent.notification_message_id },
      channelId: 'admin-text-channel',
    });
    await handler.handleButtonInteraction(interaction);

    const reply = (interaction.reply as jest.Mock).mock.calls[0][0];
    const renderedComponents = JSON.stringify(reply.components);
    expect(renderedComponents).toContain('Verify User');
    expect(renderedComponents).toContain('Repair Active Case');
    expect(renderedComponents).not.toContain('Close No Action');
  });

  it('handles thread button and creates a verification thread', async () => {
    const verificationEvent: VerificationEvent = {
      id: 'ver-1',
      server_id: 'guild-1',
      user_id: 'user-1',
      detection_event_id: null,
      thread_id: null,
      private_evidence_thread_id: null,
      notification_channel_id: null,
      notification_message_id: 'message-1',
      status: VerificationStatus.PENDING,
      case_revision: 0,
      created_at: new Date(),
      updated_at: new Date(),
      resolved_at: null,
      resolved_by: null,
      notes: null,
      metadata: null,
    };
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);

    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:confirm_thread:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.repairActiveCase).toHaveBeenCalledTimes(1);
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Created verification thread: https://discord.com/channels/guild-1/thread-1',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('handles reopen button by calling SecurityActionService', async () => {
    const verificationEvent: VerificationEvent = {
      id: 'ver-1',
      server_id: 'guild-1',
      user_id: 'user-1',
      detection_event_id: null,
      thread_id: null,
      private_evidence_thread_id: null,
      notification_channel_id: null,
      notification_message_id: 'message-1',
      status: VerificationStatus.VERIFIED,
      case_revision: 0,
      created_at: new Date(),
      updated_at: new Date(),
      resolved_at: new Date(),
      resolved_by: 'admin-1',
      notes: null,
      metadata: null,
    };
    verificationEventRepository.findByUserAndServer.mockResolvedValue([verificationEvent]);

    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:confirm_reopen:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    Object.assign(interaction, { message: { id: verificationEvent.notification_message_id } });
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(null);
    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.reopenVerification).toHaveBeenCalledWith(
      verificationEvent,
      interaction.user
    );
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Verification for <@user-1> has been reopened. The case role has been reapplied.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('handles history button for members with moderation permissions', async () => {
    verificationEventRepository.findByUserAndServer.mockResolvedValue([]);

    const handler = createHandler();
    const interaction = buildInteraction('history_user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(verificationEventRepository.findByUserAndServer).toHaveBeenCalledWith(
      'user-1',
      'guild-1'
    );
    expect(interaction.editReply).toHaveBeenCalled();
  });

  it.each([
    ['verify_user-1', 'You need moderation permissions to verify a user.'],
    ['ban_user-1', 'You need Ban Members permission to ban a user.'],
    ['thread_user-1', 'You need moderation permissions to create a verification thread.'],
    ['history_user-1', 'You need moderation permissions to view history.'],
    ['reopen_user-1', 'You need moderation permissions to reopen verification.'],
  ])(
    'denies legacy moderation button %s without moderator permissions',
    async (customId, message) => {
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        members: {
          fetch: jest.fn().mockResolvedValue({
            permissions: { has: jest.fn().mockReturnValue(false) },
          }),
        },
      });
      const handler = createHandler();
      const interaction = buildInteraction(customId, 'guild-1', { id: 'viewer-1' } as User);
      Object.assign(interaction, {
        memberPermissions: { has: jest.fn().mockReturnValue(false) },
      });

      await handler.handleButtonInteraction(interaction);

      expect(interaction.reply).toHaveBeenCalledWith({
        content: message,
        flags: MessageFlags.Ephemeral,
      });
      expect(interaction.deferUpdate).not.toHaveBeenCalled();
      expect(userModerationService.verifyUser).not.toHaveBeenCalled();
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
      expect(notificationManager.handleHistoryButtonClick).not.toHaveBeenCalled();
      expect(securityActionService.reopenVerification).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['verify_user-1', 'You need moderation permissions to verify a user.'],
    ['thread_user-1', 'You need moderation permissions to create a verification thread.'],
    ['history_user-1', 'You need moderation permissions to view history.'],
    ['reopen_user-1', 'You need moderation permissions to reopen verification.'],
  ])(
    'denies non-ban legacy button %s with only BanMembers permission',
    async (customId, message) => {
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        members: {
          fetch: jest.fn().mockResolvedValue({
            permissions: {
              has: jest.fn((permission: bigint) => permission === PermissionFlagsBits.BanMembers),
            },
          }),
        },
      });
      const handler = createHandler();
      const interaction = buildInteraction(customId, 'guild-1', { id: 'ban-mod-1' } as User);
      grantOnlyBanMembersPermission(interaction);

      await handler.handleButtonInteraction(interaction);

      expect(interaction.reply).toHaveBeenCalledWith({
        content: message,
        flags: MessageFlags.Ephemeral,
      });
      expect(userModerationService.verifyUser).not.toHaveBeenCalled();
      expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
      expect(notificationManager.handleHistoryButtonClick).not.toHaveBeenCalled();
      expect(securityActionService.reopenVerification).not.toHaveBeenCalled();
    }
  );

  it('allows ban confirmation with only BanMembers permission', async () => {
    enableModeratorBanActions();
    const handler = createHandler();
    const interaction = buildInteraction('ban_user-1', 'guild-1', {
      id: 'ban-mod-1',
    } as User);
    grantOnlyBanMembersPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    expect(userModerationService.banUser).not.toHaveBeenCalled();
  });

  it.each(['verify', 'ban'] as const)(
    'binds legacy notification to its original case before the ephemeral %s menu click',
    async (action) => {
      enableModeratorBanActions();
      Object.assign(await client.guilds.fetch('guild-1'), {
        bans: { fetch: jest.fn(async () => null) },
      });
      const original = buildVerificationEvent('ver-original', 'user-1');
      const newer = buildVerificationEvent('ver-new', 'user-1');
      verificationEventRepository.findByUserAndServer.mockResolvedValue([newer, original]);
      verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(newer);
      verificationEventRepository.findById.mockImplementation(async (id) =>
        id === original.id ? original : newer
      );
      const handler = createHandler();
      const notification = buildInteraction(
        buildAdminActionCustomId('menu', 'case', 'user-1'),
        'guild-1',
        { id: 'admin-1' } as User
      );
      Object.assign(notification, {
        message: { id: original.notification_message_id },
        channelId: 'admin-text-channel',
      });
      grantInteractionPermissions(notification);
      await handler.handleButtonInteraction(notification);
      const menu = (notification.reply as jest.Mock).mock.calls.at(-1)?.[0];
      const button = menu.components
        .flatMap((row: ActionRowBuilder<ButtonBuilder>) => row.components)
        .map((component: ButtonBuilder) => component.toJSON())
        .find(
          (component: { custom_id?: string }) =>
            component.custom_id && parseAdminActionCustomId(component.custom_id)?.action === action
        );
      expect(button?.custom_id).toBeDefined();
      expect(parseAdminActionCustomId(button.custom_id)?.verificationEventId).toBe(original.id);
      const ephemeral = buildInteraction(button.custom_id, 'guild-1', notification.user);
      Object.assign(ephemeral, {
        message: { id: 'distinct-ephemeral-menu' },
        channelId: 'admin-text-channel',
      });
      grantInteractionPermissions(ephemeral);
      await handler.handleButtonInteraction(ephemeral);
      if (action === 'verify') {
        expect(ephemeral.update).toHaveBeenCalledTimes(1);
        const confirmation = (
          ephemeral.update as jest.Mock
        ).mock.calls[0][0].components[0].components[0].toJSON();
        expect(parseAdminActionCustomId(confirmation.custom_id)?.verificationEventId).toBe(
          original.id
        );
      } else {
        expect(ephemeral.showModal).toHaveBeenCalledTimes(1);
        const submission = {
          id: 'modal-submit',
          customId: (ephemeral.showModal as jest.Mock).mock.calls[0][0].toJSON().custom_id,
          guildId: 'guild-1',
          user: notification.user,
          fields: { getTextInputValue: jest.fn(() => 'review') },
          deferReply: jest.fn(),
          editReply: jest.fn(),
          reply: jest.fn(),
        } as unknown as ModalSubmitInteraction;
        grantInteractionPermissions(submission);
        await handler.handleModalSubmit(submission);
        expect(userModerationService.banUser).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    ['ban', true],
    ['kick', true],
    ['ban', false],
    ['kick', false],
  ] as const)(
    'checks fresh required-reason policy for blank %s modal, fresh required=%s',
    async (action, freshRequired) => {
      configService.getServerConfig.mockImplementation(
        async (guildId, options) =>
          ({
            guild_id: guildId,
            settings: {
              moderator_ban_action_enabled: true,
              moderator_kick_action_enabled: true,
              moderator_ban_action_requires_reason:
                action === 'ban' && Boolean(options?.forceRefresh) && freshRequired,
              moderator_kick_action_requires_reason:
                action === 'kick' && Boolean(options?.forceRefresh) && freshRequired,
            },
          }) as any
      );
      const handler = createHandler();
      const submission = {
        id: 'modal-submit',
        guildId: 'guild-1',
        user: { id: 'admin-1' },
        fields: { getTextInputValue: jest.fn(() => '  ') },
        deferReply: jest.fn(),
        editReply: jest.fn(),
        reply: jest.fn(),
      } as unknown as ModalSubmitInteraction;
      grantInteractionPermissions(submission);
      await issueModerationModal(handler, submission, action);
      await handler.handleModalSubmit(submission);
      const effect =
        action === 'ban' ? userModerationService.banUser : userModerationService.kickUser;
      if (freshRequired) expect(effect).not.toHaveBeenCalled();
      else
        expect(effect).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'user-1' }),
          action === 'ban'
            ? 'Banned by moderator during verification'
            : 'Kicked by moderator during verification',
          submission.user,
          undefined,
          undefined,
          { caseId: 'ver-1', revision: 0 }
        );
      expect(configService.getServerConfig).toHaveBeenCalledWith('guild-1', {
        forceRefresh: true,
        failOnReadError: true,
      });
    }
  );

  it('does not rebind an unexpired case modal to a newer case', async () => {
    enableModeratorBanActions();
    const handler = createHandler();
    const first = buildInteraction(
      buildAdminActionCustomId('ban', 'case', 'user-1', undefined, 'ver-1'),
      'guild-1',
      { id: 'admin-1' } as User
    );
    const second = buildInteraction(
      buildAdminActionCustomId('ban', 'case', 'user-1', undefined, 'ver-new'),
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantInteractionPermissions(first);
    grantInteractionPermissions(second);
    await handler.handleButtonInteraction(first);
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(
      buildVerificationEvent('ver-new', 'user-1')
    );
    await handler.handleButtonInteraction(second);
    expect(first.showModal).toHaveBeenCalledTimes(1);
    expect(second.showModal).toHaveBeenCalledTimes(1);
    const firstId = (first.showModal as jest.Mock).mock.calls[0][0].toJSON().custom_id;
    const secondId = (second.showModal as jest.Mock).mock.calls[0][0].toJSON().custom_id;
    expect(secondId).not.toBe(firstId);
    const stale = moderationSubmission(firstId, 'stale-attempt');
    Object.assign(stale, { user: first.user });
    await handler.handleModalSubmit(stale);
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(stale.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringMatching(/case.*(changed|active|stale)/i) })
    );
  });

  it.each(['ban', 'kick'] as const)(
    'rejects a %s form when the same case reopens at a new revision',
    async (action) => {
      const handler = createHandler();
      const submission = moderationSubmission('', 'stale-revision');
      grantInteractionPermissions(submission);
      await issueModerationModal(handler, submission, action);
      const reopened = { ...buildVerificationEvent('ver-1', 'user-1'), case_revision: 1 };
      verificationEventRepository.findById.mockResolvedValue(reopened);
      verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(reopened);

      await handler.handleModalSubmit(submission);

      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
      expect(submission.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringMatching(/case changed/i),
        })
      );
    }
  );

  it.each(['member', 'departed'] as const)(
    'rejects a %s ban if the case reopens while the Discord lookup is pending',
    async (membership) => {
      const handler = createHandler();
      const submission = moderationSubmission('', 'reopened-during-lookup');
      await issueModerationModal(handler, submission);
      const guild = await client.guilds.fetch('guild-1');
      (guild.members.fetch as jest.Mock).mockImplementationOnce(async () => {
        const reopened = { ...buildVerificationEvent('ver-1', 'user-1'), case_revision: 1 };
        verificationEventRepository.findById.mockResolvedValue(reopened);
        verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(reopened);
        if (membership === 'departed')
          throw Object.assign(new Error('Unknown member'), { code: 10007 });
        return buildMember('guild-1', 'user-1');
      });

      await handler.handleModalSubmit(submission);

      expect(guild.members.fetch).toHaveBeenCalledWith({ user: 'user-1', force: true });
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
      expect(submission.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringMatching(/case changed/i) })
      );
    }
  );

  it.each(['expired', 'wrong_actor', 'wrong_action'] as const)(
    'rejects %s case modal evidence before moderation effects',
    async (failure) => {
      enableModeratorBanActions();
      const handler = createHandler();
      const interaction = {
        guildId: 'guild-1',
        user: { id: 'admin-1' },
        fields: { getTextInputValue: jest.fn(() => 'reason') },
        deferReply: jest.fn(),
        editReply: jest.fn(),
        reply: jest.fn(),
      } as unknown as ModalSubmitInteraction;
      grantInteractionPermissions(interaction);
      await issueModerationModal(handler, interaction);
      const clock =
        failure === 'expired'
          ? jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60 * 1000 + 1)
          : null;
      if (failure === 'wrong_actor') Object.assign(interaction, { user: { id: 'another-admin' } });
      if (failure === 'wrong_action')
        Object.assign(interaction, { customId: interaction.customId + ':kick' });
      try {
        await handler.handleModalSubmit(interaction);
      } finally {
        clock?.mockRestore();
      }
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
    }
  );

  it.each([
    { scenario: 'final notes', notes: 'admin final notes', reason: 'admin final notes' },
    {
      scenario: 'the default reason when notes are blank',
      notes: '   ',
      reason: 'Banned by moderator during verification',
    },
  ])('submits verifier ban modal with $scenario', async ({ notes, reason }) => {
    enableModeratorBanActions();
    const handler = createHandler();
    const interaction = {
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn(() => notes),
      },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
      followUp: jest.fn().mockResolvedValue(undefined),
      replied: false,
      deferred: false,
    } as unknown as ModalSubmitInteraction;
    grantOnlyBanMembersPermission(interaction);

    await issueModerationModal(handler, interaction);
    await handler.handleModalSubmit(interaction);

    expect(userModerationService.banUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      reason,
      interaction.user,
      undefined,
      undefined,
      { caseId: 'ver-1', revision: 0 }
    );
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/banned.*user-1/i),
      })
    );
  });

  it('submits verifier ban modal by ID when the member left', async () => {
    enableModeratorBanActions();
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      id: 'guild-1',
      members: {
        me: { permissions: { has: jest.fn().mockReturnValue(true) } },
        fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
        fetch: jest.fn().mockRejectedValue({ code: 10007 }),
      },
    });
    const handler = createHandler();
    const interaction = {
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn(() => 'ban after leave'),
      },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
      followUp: jest.fn().mockResolvedValue(undefined),
      replied: false,
      deferred: false,
    } as unknown as ModalSubmitInteraction;
    grantOnlyBanMembersPermission(interaction);

    verificationEventRepository.findById.mockResolvedValue(
      buildVerificationEvent('ver-1', 'user-left')
    );
    const effect = await issueModerationModal(handler, interaction, 'ban', 'user-left');
    expect(effect).toMatch(/by ID/i);
    expect(effect).toMatch(/(left|no longer|not a member|outside)/i);
    await handler.handleModalSubmit(interaction);

    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'guild-1' }),
      'user-left',
      'ban after leave',
      interaction.user,
      undefined,
      undefined,
      { caseId: 'ver-1', revision: 0 }
    );
  });

  it('rejects verifier ban modal submission without BanMembers permission', async () => {
    const handler = createHandler();
    const interaction = {
      guildId: 'guild-1',
      user: { id: 'viewer-1' } as User,
      memberPermissions: { has: jest.fn().mockReturnValue(false) },
      fields: {
        getTextInputValue: jest.fn(),
      },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
      followUp: jest.fn().mockResolvedValue(undefined),
      replied: false,
      deferred: false,
    } as unknown as ModalSubmitInteraction;

    grantOnlyBanMembersPermission(interaction);
    await issueModerationModal(handler, interaction);
    grantOnlyModerationPermission(interaction);
    await handler.handleModalSubmit(interaction);

    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(interaction.fields.getTextInputValue).not.toHaveBeenCalled();
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'You need Ban Members permission to ban a user.',
      })
    );
  });

  it('handles observed open case button', async () => {
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_open:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.openObservedDetectionCase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      'det-1',
      interaction.user
    );
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: 'Opened a verification case for <@user-1>.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('does not open cases from old observed restrict custom ID codes', async () => {
    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:cor:o:user-1:det-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.openObservedDetectionCase).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Unknown admin action.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each(['observed_kick', 'confirm_observed_kick'])(
    'shows an observed kick reason modal from %s without another button',
    async (action) => {
      enableObservedKickActions();
      const handler = createHandler();
      const interaction = buildInteraction(
        buildAdminActionCustomId(action, 'observed', 'user-1', 'det-1'),
        'guild-1',
        {
          id: 'admin-1',
        } as User
      );
      grantInteractionPermissions(interaction);

      await handler.handleButtonInteraction(interaction);

      expect(securityActionService.kickObservedDetection).not.toHaveBeenCalled();
      expect(interaction.showModal).toHaveBeenCalledTimes(1);
      const modal = (interaction.showModal as jest.Mock).mock.calls[0][0] as any;
      expect(modal.toJSON().components[0].content).toMatch(
        /removed from the server but can rejoin/i
      );
      expect(modal.toJSON().components[0].content).toContain('user-1');
      expect(modal.toJSON().components[0].content).toContain('guild-1');
      expect(interaction.update).not.toHaveBeenCalled();
    }
  );

  it('reports observed kick failures after modal submission', async () => {
    enableObservedKickActions();
    securityActionService.kickObservedDetection.mockRejectedValueOnce(
      new Error('Discord rejected')
    );
    const handler = createHandler();
    const interaction = {
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn(() => 'observed kick reason'),
      },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
      replied: false,
      deferred: false,
    } as unknown as ModalSubmitInteraction;
    grantInteractionPermissions(interaction);

    await issueModerationModal(handler, interaction, 'observed_kick');
    await handler.handleModalSubmit(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('could not be confirmed'),
      })
    );
  });

  it.each(['kick', 'confirm_kick'])('opens one case kick form from %s', async (action) => {
    const handler = createHandler();
    const interaction = buildInteraction(
      buildAdminActionCustomId(action, 'case', 'user-1'),
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = (interaction.showModal as jest.Mock).mock.calls[0][0] as any;
    expect(modal.toJSON().components[0].content).toMatch(/removed from the server but can rejoin/i);
    expect(modal.toJSON().components[0].content).toMatch(/(resolve|close)/i);
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it('submits case kick modal with the default reason when blank', async () => {
    const handler = createHandler();
    const interaction = {
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn(() => '   '),
      },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
      replied: false,
      deferred: false,
    } as unknown as ModalSubmitInteraction;
    grantInteractionPermissions(interaction);

    await issueModerationModal(handler, interaction, 'kick');
    await handler.handleModalSubmit(interaction);

    expect(userModerationService.kickUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      'Kicked by moderator during verification',
      interaction.user,
      undefined,
      undefined,
      { caseId: 'ver-1', revision: 0 }
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Kicked <@user-1> and resolved pending verification cases as kicked.',
      components: [expect.any(ActionRowBuilder)],
      allowedMentions: { parse: [] },
    });
  });

  it('submits observed kick modal with the provided reason', async () => {
    enableObservedKickActions();
    const handler = createHandler();
    const interaction = {
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn(() => 'observed kick reason'),
      },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
      replied: false,
      deferred: false,
    } as unknown as ModalSubmitInteraction;
    grantInteractionPermissions(interaction);

    await issueModerationModal(handler, interaction, 'observed_kick');
    await handler.handleModalSubmit(interaction);

    expect(securityActionService.kickObservedDetection).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      'det-1',
      interaction.user,
      'observed kick reason'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Kicked <@user-1> from the observed alert.',
      allowedMentions: { parse: [] },
    });
  });

  async function openNativeForm(
    action: 'ban' | 'kick' = 'ban',
    fromMessage = false,
    handler = createHandler()
  ) {
    const commands = new ModerationCommandHandler(
      configService,
      securityActionService,
      jest.fn(),
      undefined,
      undefined,
      handlerApplications.get(handler)
    );
    const guild = await client.guilds.fetch('guild-1');
    const targetUser = { id: 'user-1', tag: 'fictional-user' };
    const invocation = {
      guild: {
        ...guild,
        id: 'guild-1',
        name: 'Fictional Guild',
        client: { user: { id: 'bot-1' } },
      },
      user: { id: 'moderator-1' },
      targetUser,
      targetMessage: { id: 'message-1', channelId: 'channel-1', author: targetUser },
      memberPermissions: { has: () => true },
      reply: jest.fn(),
      showModal: jest.fn(),
    };
    if (fromMessage) {
      if (action === 'ban') await commands.handleBanMessageContextCommand(invocation as never);
      else await commands.handleKickMessageContextCommand(invocation as never);
    } else if (action === 'ban') await commands.handleBanUserContextCommand(invocation as never);
    else await commands.handleKickUserContextCommand(invocation as never);
    expect(invocation.reply).not.toHaveBeenCalled();
    expect(invocation.showModal).toHaveBeenCalledTimes(1);
    const modal = invocation.showModal.mock.calls[0][0].toJSON();
    return { handler, modalId: modal.custom_id, modal };
  }

  function moderationSubmission(modalId: string, requestId: string): ModalSubmitInteraction {
    const interaction = {
      id: requestId,
      customId: modalId,
      guildId: 'guild-1',
      user: { id: 'moderator-1' },
      fields: { getTextInputValue: () => 'Reviewed evidence' },
      reply: jest.fn(),
      deferReply: jest.fn(),
      editReply: jest.fn(),
      replied: false,
      deferred: false,
    } as unknown as ModalSubmitInteraction;
    grantOnlyBanMembersPermission(interaction);
    return interaction;
  }

  it('consumes native pending confirmation once across overlapping valid submissions', async () => {
    const { handler, modalId } = await openNativeForm();
    let releasePolicyRead = (): void => {
      throw new Error('Policy read not arranged');
    };
    let signalPolicyRead = (): void => {
      throw new Error('Policy read signal not arranged');
    };
    const heldPolicyRead = new Promise<void>((resolve) => {
      releasePolicyRead = resolve;
    });
    const policyReadStarted = new Promise<void>((resolve) => {
      signalPolicyRead = resolve;
    });
    (configService.getServerConfig as jest.Mock).mockImplementationOnce(async () => {
      signalPolicyRead();
      await heldPolicyRead;
      return { settings: {} };
    });

    const valid = moderationSubmission(modalId, 'first-confirmation');
    const first = handler.handleModalSubmit(valid);
    await policyReadStarted;
    const second = moderationSubmission(modalId, 'second-confirmation');
    try {
      expect(valid.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      await handler.handleModalSubmit(second);
    } finally {
      releasePolicyRead();
      await first;
    }

    expect(userModerationService.banUser).toHaveBeenCalledTimes(1);
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(second.reply).toHaveBeenCalledWith({
      content: 'That confirmation expired. Start the action again if you still want to continue.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('consumes valid native confirmation when policy denies it before a later retry', async () => {
    const { handler, modalId } = await openNativeForm();
    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings: { moderator_ban_action_enabled: false },
    });
    const denied = moderationSubmission(modalId, 'denied-confirmation');
    await handler.handleModalSubmit(denied);
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(denied.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Drasil ban actions are disabled for this server or the bot lacks Ban Members permission.',
      })
    );

    (configService.getServerConfig as jest.Mock).mockResolvedValue({ settings: {} });
    const retry = moderationSubmission(modalId, 'retried-confirmation');
    await handler.handleModalSubmit(retry);
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(retry.reply).toHaveBeenCalledWith({
      content: 'That confirmation expired. Start the action again if you still want to continue.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each([
    'ban_reason',
    'kick_reason',
    'expired',
    'wrong_actor',
    'wrong_guild',
    'permission_loss',
    'malformed',
  ] as const)('native confirmation blocks %s before enforcement', async (scenario) => {
    jest.useFakeTimers();
    try {
      const action = scenario === 'kick_reason' ? 'kick' : 'ban';
      const { handler, modalId } = await openNativeForm(action);
      const submit = moderationSubmission(modalId, 'submit-1');
      if (action === 'kick') grantOnlyKickMembersPermission(submit);
      if (scenario.endsWith('reason')) {
        (configService.getServerConfig as jest.Mock).mockResolvedValue({
          settings: {
            moderator_ban_action_requires_reason: true,
            moderator_kick_action_requires_reason: true,
          },
        });
        Object.assign(submit, { fields: { getTextInputValue: () => '  ' } });
      }
      if (scenario === 'expired') jest.advanceTimersByTime(10 * 60 * 1000 + 1);
      if (scenario === 'wrong_actor') Object.assign(submit, { user: { id: 'other' } });
      if (scenario === 'wrong_guild') Object.assign(submit, { guildId: 'other' });
      if (scenario === 'permission_loss') grantOnlyModerationPermission(submit);
      if (scenario === 'malformed') Object.assign(submit, { customId: modalId + ':other' });
      await handler.handleModalSubmit(submit);
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
      if (scenario.endsWith('reason') || scenario === 'permission_loss') {
        expect(submit.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect((submit.editReply as jest.Mock).mock.calls[0][0].content).toMatch(
          scenario === 'permission_loss' ? /permission/i : /reason is required/i
        );
      } else
        expect(submit.reply).toHaveBeenCalledWith(
          expect.objectContaining({
            flags: MessageFlags.Ephemeral,
            content: expect.stringMatching(/expired/i),
          })
        );
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails closed if fresh settings are unavailable and consumes the submitted form', async () => {
    const { handler, modalId } = await openNativeForm();
    configService.getServerConfig.mockRejectedValueOnce(new Error('config read failed'));
    const submit = moderationSubmission(modalId, 'unavailable');
    await handler.handleModalSubmit(submit);
    expect(submit.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/could not check|could not verify/i),
      })
    );
    await handler.handleModalSubmit(moderationSubmission(modalId, 'retry'));
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
  });

  it('expires shipped intermediate confirmation buttons without granting an action', async () => {
    const handler = createHandler();
    const button = buildInteraction('moderation_action_confirm:confirm:old', 'guild-1', {
      id: 'moderator-1',
    } as User);
    grantInteractionPermissions(button);
    await handler.handleButtonInteraction(button);
    expect(button.reply).toHaveBeenCalledWith({
      content: expect.stringMatching(/expired/i),
      flags: MessageFlags.Ephemeral,
    });
    expect(button.showModal).not.toHaveBeenCalled();
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
  });

  it.each([
    ['ban', false, '   ', 'Banned by moderator action'],
    ['ban', true, 'Reviewed evidence', 'Reviewed evidence'],
    ['kick', true, '', 'Kicked by moderator action'],
    ['kick', false, 'Reviewed evidence', 'Reviewed evidence'],
  ] as const)(
    'submits one %s form from a message=%s without a second confirmation',
    async (action, fromMessage, input, expectedReason) => {
      const fetchMessage = jest
        .fn()
        .mockResolvedValue({ guildId: 'guild-1', author: { id: 'user-1' } });
      (client.channels.fetch as jest.Mock).mockResolvedValue({ messages: { fetch: fetchMessage } });
      const { handler, modalId } = await openNativeForm(action, fromMessage);
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
      const submit = moderationSubmission(modalId, 'submit-1');
      if (action === 'kick') grantOnlyKickMembersPermission(submit);
      Object.assign(submit, { fields: { getTextInputValue: () => input } });
      await handler.handleModalSubmit(submit);
      expect(submit.reply).not.toHaveBeenCalled();
      expect(submit.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      expect(submit.editReply).toHaveBeenCalledWith({
        content:
          action === 'ban'
            ? 'Banned <@user-1> from this server.'
            : 'Kicked <@user-1> from this server.',
        allowedMentions: { parse: [] },
      });
      if (fromMessage) {
        expect(client.channels.fetch).toHaveBeenCalledWith('channel-1');
        expect(fetchMessage).toHaveBeenCalledWith('message-1');
      }
      const chosen =
        action === 'ban' ? userModerationService.banUser : userModerationService.kickUser;
      const other =
        action === 'kick' ? userModerationService.banUser : userModerationService.kickUser;
      expect(chosen).toHaveBeenCalledTimes(1);
      expect(chosen).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        expectedReason,
        submit.user
      );
      expect(other).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['kicked', 'persistence', 'Kicked <@user-1>. Drasil could not save all moderation updates.'],
    ['kicked', 'notification', 'Kicked <@user-1>. Drasil could not deliver all notifications.'],
    [
      'failed',
      'kick',
      'Discord rejected the kick for <@user-1>. Check permissions and role hierarchy.',
    ],
    ['failed', 'persistence', 'Drasil could not prepare the kick for <@user-1>. No kick was sent.'],
    [
      'unknown',
      'kick',
      'The kick outcome for <@user-1> could not be confirmed. Check the member and audit log before trying again.',
    ],
  ] as const)(
    'reports a %s kick at %s without leaking private details',
    async (outcome, step, expected) => {
      const { handler, modalId } = await openNativeForm('kick');
      const submit = moderationSubmission(modalId, 'kick-outcome');
      grantOnlyKickMembersPermission(submit);
      userModerationService.kickUser.mockRejectedValueOnce(
        new KickExecutionError(outcome, step, new Error('Internal details and Reviewed evidence'))
      );

      await handler.handleModalSubmit(submit);

      expect(userModerationService.kickUser).toHaveBeenCalledTimes(1);
      expect(submit.editReply).toHaveBeenCalledWith({
        content: expected,
        allowedMentions: { parse: [] },
      });
    }
  );

  it('cancelling a reason form has no effect and reopening gets a distinct nonce', async () => {
    const first = await openNativeForm();
    const second = await openNativeForm('ban', false, first.handler);
    expect(second.modalId).not.toBe(first.modalId);
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
  });

  it('rejects a mismatched selected message before acting', async () => {
    const { handler, modalId } = await openNativeForm('ban', true);
    (client.channels.fetch as jest.Mock).mockResolvedValue({
      messages: { fetch: async () => ({ guildId: 'guild-1', author: { id: 'other' } }) },
    });
    const submit = moderationSubmission(modalId, 'changed-message');
    await handler.handleModalSubmit(submit);
    expect(submit.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/changed|no longer/i),
      })
    );
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
  });

  it.each([
    'moderation_action_reason:ban:user-1',
    'moderation_action_reason:kick:user-1:channel-1:message-1',
    'moderation_action_confirm:modal:old',
    'observed:ban_modal:user-1:det-1',
    'observed:kick_modal:user-1:det-1',
    'verification:ban_modal:user-1',
    'verification:kick_modal:user-1',
    'report_ban:report-1:user-1',
  ])('expires previously issued modal %s without granting a new confirmation', async (oldId) => {
    const handler = createHandler();
    const submit = moderationSubmission(oldId, 'submit-1');
    grantInteractionPermissions(submit);
    await handler.handleModalSubmit(submit);
    expect(submit.reply).toHaveBeenCalledWith({
      content: expect.stringMatching(/expired/i),
      flags: MessageFlags.Ephemeral,
    });
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(securityActionService.kickObservedDetection).not.toHaveBeenCalled();
  });

  it('blocks confirmed case kick when the case kick policy is disabled', async () => {
    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings: { [MODERATOR_KICK_ACTION_ENABLED_SETTING_KEY]: false },
    });
    const handler = createHandler();
    const interaction = buildInteraction('admin_actions:confirm_kick:case:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content:
        'Drasil case kick actions are disabled for this server or the bot lacks Kick Members permission.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('blocks confirmed observed kick when the observed kick policy is disabled', async () => {
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_kick:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.kickObservedDetection).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content:
        'Drasil observed alert kick actions are disabled for this server or the bot lacks Kick Members permission.',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('refuses an observed kick control bound to a case surface', async () => {
    const handler = createHandler();
    const click = buildInteraction(
      buildAdminActionCustomId('observed_kick', 'case', 'user-1', 'det-1', 'ver-1'),
      'guild-1',
      { id: 'moderator-1' } as User
    );
    grantOnlyKickMembersPermission(click);
    await handler.handleButtonInteraction(click);
    expect(click.showModal).not.toHaveBeenCalled();
    expect(click.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral })
    );
  });

  it('rejects an observed kick if its linked report changes while the form is open', async () => {
    enableObservedKickActions();
    const detection = { id: 'det-1', server_id: 'guild-1', user_id: 'user-1' };
    const findById = jest.fn().mockResolvedValue(detection);
    const handler = createHandler({ detectionEventsRepository: { findById } as never });
    const submit = moderationSubmission('', 'changed-link');
    grantOnlyKickMembersPermission(submit);
    await issueModerationModal(handler, submit, 'observed_kick');
    findById.mockResolvedValue({ ...detection, metadata: { reportIntakeId: 'other-report' } });

    await handler.handleModalSubmit(submit);
    expect(securityActionService.kickObservedDetection).not.toHaveBeenCalled();
    expect(submit.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/alert changed/i),
      })
    );
  });

  it.each(['submitted', 'dismissed', 'foreign', 'changed', 'busy'])(
    'binds queued report bans to the accepted target and rejects %s stale state',
    async (state) => {
      enableModeratorBanActions();
      const requests = { enqueue: jest.fn().mockResolvedValue({ id: 'request-1' }) };
      const detections = {
        findById: jest.fn().mockResolvedValue({
          id: 'det-1',
          server_id: 'guild-1',
          user_id: 'user-1',
          metadata: { reportIntakeId: 'report-1' },
        }),
      };
      const reports = {
        findById: jest.fn().mockResolvedValue({
          id: 'report-1',
          server_id: state === 'foreign' ? 'other-guild' : 'guild-1',
          status: state === 'dismissed' ? 'dismissed' : 'submitted',
          confirmed_target_user_id: state === 'changed' ? 'other-user' : 'user-1',
          metadata: state === 'busy' ? { report_ban_operation_id: 'other-operation' } : {},
        }),
      };
      const handler = createHandler({
        detectionEventsRepository: detections as never,
        actionRequests: requests as never,
        reportIntakes: reports as never,
      });
      const interaction = {
        guildId: 'guild-1',
        user: { id: 'admin-1' },
        fields: { getTextInputValue: () => 'Confirmed spam' },
        deferReply: jest.fn(),
        editReply: jest.fn(),
        reply: jest.fn().mockResolvedValue(undefined),
        followUp: jest.fn(),
        replied: false,
        deferred: false,
      } as unknown as ModalSubmitInteraction;
      grantOnlyBanMembersPermission(interaction);
      const effect = await issueModerationModal(handler, interaction, 'observed_ban');
      expect(effect).toMatch(/will queue the ban/i);
      const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await handler.handleModalSubmit(interaction);
        if (state === 'submitted') {
          expect(requests.enqueue).toHaveBeenCalledWith(
            expect.objectContaining({
              actionType: 'ban_observed_detection',
              targetUserId: 'user-1',
              detectionEventId: 'det-1',
              reportIntakeId: 'report-1',
              metadata: { reason: 'Confirmed spam', requested_action: 'ban_user' },
            })
          );
          expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
          expect(interaction.editReply).toHaveBeenCalledWith(
            expect.objectContaining({
              content: expect.stringContaining('Ban queued for <@user-1>. Operation:'),
            })
          );
        } else expect(requests.enqueue).not.toHaveBeenCalled();
        expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
        expect(errors).toHaveBeenCalledTimes(state === 'submitted' ? 0 : 1);
      } finally {
        errors.mockRestore();
      }
    }
  );

  it.each([
    'submitted',
    'empty-reason',
    'whitespace-reason',
    'dismissed',
    'foreign',
    'changed',
    'busy',
    'channel-changed',
    'unrelated-channel',
  ])('accepts the intake-menu modal by ID and rejects %s stale state', async (state) => {
    enableModeratorBanActions();
    const requests = { enqueue: jest.fn().mockResolvedValue({ id: 'request-1' }) };
    const detections = {
      findById: jest.fn().mockResolvedValue({
        id: 'det-1',
        server_id: 'guild-1',
        user_id: 'user-1',
        metadata: { reportIntakeId: 'report-1' },
      }),
    };
    Object.assign(detections, { findByReportIntakeId: detections.findById });
    const reports = {
      findById: jest.fn().mockResolvedValue({
        id: 'report-1',
        thread_id: 'report-thread',
        server_id: state === 'foreign' ? 'other-guild' : 'guild-1',
        status: state === 'dismissed' ? 'dismissed' : 'submitted',
        confirmed_target_user_id: state === 'changed' ? 'other-user' : 'user-1',
        metadata: state === 'busy' ? { report_ban_operation_id: 'other-operation' } : {},
      }),
    };
    const handler = createHandler({
      detectionEventsRepository: detections as never,
      actionRequests: requests as never,
      reportIntakes: reports as never,
    });
    const originalReport = await reports.findById();
    reports.findById.mockResolvedValueOnce({
      ...originalReport,
      server_id: 'guild-1',
      status: 'submitted',
      confirmed_target_user_id: 'user-1',
      metadata: {},
    });
    const open = buildInteraction('report_intake_admin:b:report-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    Object.assign(open, { channelId: 'report-thread' });
    grantOnlyBanMembersPermission(open);
    await handler.handleButtonInteraction(open);
    const interaction = {
      customId: (open.showModal as jest.Mock).mock.calls[0][0].toJSON().custom_id,
      channelId:
        state === 'channel-changed'
          ? 'old-admin-channel'
          : state === 'unrelated-channel'
            ? 'unrelated-channel'
            : 'report-thread',
      guildId: 'guild-1',
      user: { id: 'admin-1' },
      fields: {
        getTextInputValue: () =>
          state === 'empty-reason' ? '' : state === 'whitespace-reason' ? '   ' : 'Confirmed spam',
      },
      deferReply: jest.fn(),
      editReply: jest.fn(),
      reply: jest.fn().mockResolvedValue(undefined),
      followUp: jest.fn(),
      replied: false,
      deferred: false,
    } as unknown as ModalSubmitInteraction;
    (configService.getAdminChannel as jest.Mock).mockResolvedValue({ id: 'current-admin-channel' });
    grantOnlyBanMembersPermission(interaction);
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await handler.handleModalSubmit(interaction);
      if (['submitted', 'empty-reason', 'whitespace-reason'].includes(state)) {
        expect(requests.enqueue).toHaveBeenCalledWith(
          expect.objectContaining({
            actionType: 'ban_observed_detection',
            targetUserId: 'user-1',
            detectionEventId: 'det-1',
            reportIntakeId: 'report-1',
            metadata: {
              reason: state === 'submitted' ? 'Confirmed spam' : '',
              requested_action: 'ban_user',
            },
          })
        );
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(interaction.editReply).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringContaining('Ban queued for <@user-1>. Operation:'),
          })
        );
      } else expect(requests.enqueue).not.toHaveBeenCalled();
      expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledTimes(
        ['submitted', 'empty-reason', 'whitespace-reason'].includes(state) ? 0 : 1
      );
    } finally {
      errors.mockRestore();
    }
  });

  it.each([
    'submitted',
    'admin-channel',
    'unrelated-channel',
    'changed',
    'dismissed',
    'reporter',
    'foreign',
    'busy',
  ])('opens a report-bound ban confirmation only for an eligible moderator: %s', async (state) => {
    enableModeratorBanActions();
    const detections = {
      findByReportIntakeId: jest.fn().mockResolvedValue({
        id: 'det-1',
        server_id: 'guild-1',
        user_id: state === 'changed' ? 'other' : 'user-1',
        metadata: { reportIntakeId: 'report-1' },
      }),
    };
    const reports = {
      findById: jest.fn().mockResolvedValue({
        id: 'report-1',
        server_id: state === 'foreign' ? 'other' : 'guild-1',
        reporter_id: 'reporter-1',
        thread_id: 'channel-1',
        status: state === 'dismissed' ? 'dismissed' : 'submitted',
        confirmed_target_user_id: 'user-1',
        metadata: state === 'busy' ? { report_ban_operation_id: 'operation-1' } : {},
      }),
    };
    const handler = createHandler({
      detectionEventsRepository: detections as never,
      reportIntakes: reports as never,
    });
    const interaction = buildInteraction('report_intake_admin:b:report-1', 'guild-1', {
      id: state === 'reporter' ? 'reporter-1' : 'admin-1',
    } as User);
    Object.assign(client, {
      users: {
        fetch: jest.fn().mockResolvedValue({ id: 'user-1', username: 'Reported member' }),
      },
    });
    (configService.getAdminChannel as jest.Mock).mockResolvedValue({ id: 'admin-channel' });
    Object.assign(interaction, { channelId: state.endsWith('-channel') ? state : 'channel-1' });
    if (state !== 'reporter') grantOnlyBanMembersPermission(interaction);
    await handler.handleButtonInteraction(interaction);
    if (state === 'submitted' || state === 'admin-channel') {
      expect(interaction.showModal).toHaveBeenCalledTimes(1);
      const modal = (interaction.showModal as jest.Mock).mock.calls[0][0].toJSON();
      expect(modal.components[0].content).toContain('Reported member');
      expect(modal.components[0].content).toContain('user-1');
      expect(modal.components[0].content).toContain('guild-1');
      expect(modal.components[0].content).toMatch(/will queue the ban/i);
    } else expect(interaction.showModal).not.toHaveBeenCalled();
    expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
  });

  it.each([false, true, 'detection-changed', 'replayed'])(
    'runs the admin notification menu through modal submission (channel changed: %s)',
    async (changed) => {
      enableModeratorBanActions();
      const report = {
        id: 'report-1',
        server_id: 'guild-1',
        thread_id: 'report-thread',
        status: 'submitted',
        confirmed_target_user_id: 'user-1',
        metadata: {},
      };
      const reports = { findById: jest.fn().mockResolvedValue(report) };
      const reportService = { findIntakeById: reports.findById };
      const detection = {
        id: 'det-1',
        server_id: 'guild-1',
        user_id: 'user-1',
        metadata: { reportIntakeId: report.id },
      };
      const detections = {
        findById: jest.fn().mockResolvedValue(detection),
        findByReportIntakeId: jest.fn().mockResolvedValue(detection),
      };
      const requests = { enqueue: jest.fn().mockResolvedValue({ id: 'request-1' }) };
      const adminChannel = { id: 'admin-channel', send: jest.fn().mockResolvedValue(undefined) };
      (configService.getAdminChannel as jest.Mock).mockResolvedValue(adminChannel);
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        id: 'guild-1',
        roles: { fetch: jest.fn().mockResolvedValue(undefined) },
        members: {
          fetch: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
          fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
        },
      });
      Object.assign(client, {
        users: {
          fetch: jest.fn().mockResolvedValue({ id: 'user-1', username: 'Reported member' }),
        },
        channels: { fetch: jest.fn().mockResolvedValue(null) },
      });
      const handler = createHandler({
        reportIntakeService: reportService as never,
        detectionEventsRepository: detections as never,
        actionRequests: requests as never,
        reportIntakes: reports as never,
      });
      const reporter = buildMember('guild-1', 'reporter');
      const reportActions = createBotReportActions(
        {
          client: {
            guilds: { fetch: async () => ({ members: { fetch: async () => reporter } }) },
            channels: {
              fetch: async () => ({
                id: 'intake-channel',
                guildId: 'guild-1',
                type: ChannelType.GuildText,
              }),
            },
          } as unknown as Client,
          configService,
          securityActionService,
          reportIntakeService: {
            findOpenIntakeForReporter: async () => null,
            openIntakeFromThread: async () => ({ ...report, reporter_id: 'reporter' }),
          } as never,
          threadManager: {
            createReportIntakeThread: async () => ({
              id: 'report-thread',
              guildId: 'guild-1',
              url: 'https://example.test/thread',
            }),
            activateReportIntakeThread: async () => true,
          } as never,
        },
        {
          loadFresh: async (guildId, userId) => ({
            guildId,
            userId,
            present: true,
            owner: false,
            permissions: '0',
            roleIds: [],
          }),
        }
      );
      await reportActions.execute(
        {
          guildId: 'guild-1',
          requestId: 'start-report',
          source: 'discord_interaction',
          actor: { kind: 'user', userId: 'reporter' },
        },
        { kind: 'start_report_intake', channelId: 'intake-channel' }
      );
      const notification = adminChannel.send.mock.calls[0][0];
      const menu = buildInteraction(
        notification.components[0].toJSON().components[0].custom_id,
        'guild-1',
        { id: 'admin-1' } as User
      );
      Object.assign(menu, { channelId: adminChannel.id });
      grantOnlyBanMembersPermission(menu);
      await handler.handleButtonInteraction(menu);
      const ban = (menu.editReply as jest.Mock).mock.calls[0][0].components[0].toJSON()
        .components[1];
      expect(ban).toMatchObject({ label: 'Ban', disabled: false });
      const click = buildInteraction(ban.custom_id, 'guild-1', menu.user);
      Object.assign(click, { channelId: adminChannel.id });
      grantOnlyBanMembersPermission(click);
      await handler.handleButtonInteraction(click);
      const modal = (click.showModal as jest.Mock).mock.calls[0][0].toJSON();
      if (changed === true)
        (configService.getAdminChannel as jest.Mock).mockResolvedValue({ id: 'new-admin-channel' });
      if (changed === 'detection-changed')
        detections.findByReportIntakeId.mockResolvedValue({
          ...detection,
          id: 'replacement-detection',
        });
      const submit = {
        customId: modal.custom_id,
        guildId: 'guild-1',
        channelId: adminChannel.id,
        user: menu.user,
        fields: { getTextInputValue: () => 'Reviewed report evidence' },
        deferReply: jest.fn(),
        editReply: jest.fn(),
        reply: jest.fn(),
        followUp: jest.fn(),
        replied: false,
        deferred: false,
      } as unknown as ModalSubmitInteraction;
      grantOnlyBanMembersPermission(submit);
      await handler.handleModalSubmit(submit);
      if (changed === 'replayed') await handler.handleModalSubmit(submit);
      expect(requests.enqueue).toHaveBeenCalledTimes(
        changed === true || changed === 'detection-changed' ? 0 : 1
      );
    }
  );

  it('shows observed ban modal using configured reason policy', async () => {
    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings: {
        [MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY]: true,
        [MODERATOR_BAN_ACTION_REQUIRES_REASON_SETTING_KEY]: true,
      },
    });
    const handler = createHandler();
    const interaction = buildInteraction('observed:ban:user-1:det-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = (interaction.showModal as jest.Mock).mock.calls[0][0] as any;
    expect(modal.toJSON().components[0].content).toMatch(/will queue the ban/i);
    expect(modal.toJSON().components[1].component.required).toBe(true);
  });

  it('handles observed false positive dismissal', async () => {
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_false_positive:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.dismissObservedDetection).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'det-1',
      interaction.user,
      AdminActionType.FALSE_POSITIVE
    );
    expect(client.guilds.fetch).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Marked the detection for <@user-1> as a false positive.',
      components: [],
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it('closes automatic response through the Discord binding without fetching the absent target', async () => {
    const response = {
      action: 'kick',
      outcome: 'kicked',
      caseId: null,
      attention: 'resolved',
      failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
      updatedAt: '2026-11-11T00:00:00.000Z',
    };
    const args: ConstructorParameters<typeof InteractionHandler> = [
      client,
      notificationManager,
      userModerationService,
      securityActionService,
      configService,
      verificationEventRepository,
      threadManager,
      adminActionRepository,
    ];
    args[14] = {
      findById: jest.fn(async () => ({
        server_id: 'guild-1',
        user_id: 'user-1',
        metadata: {
          observed_action: 'kick',
          automatic_moderation_response: response,
        },
      })),
    } as unknown as NonNullable<(typeof args)[14]>;
    const handler = buildHandler(...args);
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_dismiss:observed:user-1:det-1',
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantInteractionPermissions(interaction);
    await handler.handleButtonInteraction(interaction);
    expect(securityActionService.dismissObservedDetection).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'det-1',
      interaction.user,
      AdminActionType.DISMISS
    );
    expect(client.guilds.fetch).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Closed the review alert for <@user-1>. Its recorded outcome stays in history.',
      components: [],
    });
  });

  it('handles observed close report confirmation as an observed dismissal', async () => {
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_close_report:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.dismissObservedDetection).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'det-1',
      interaction.user,
      AdminActionType.DISMISS
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Closed the report for <@user-1>.',
      components: [],
    });
  });

  it('confirms the direct observed close report button as a report closeout', async () => {
    const handler = createHandler();
    const interaction = buildInteraction('observed:close_report:user-1:det-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Close this report for <@user-1> without additional moderation action?',
        flags: MessageFlags.Ephemeral,
      })
    );
    const components = (interaction.reply as jest.Mock).mock.calls[0][0].components;
    const buttons = components.flatMap(
      (row: ActionRowBuilder<ButtonBuilder>) => row.toJSON().components
    ) as Array<{ custom_id?: string; label?: string }>;
    expect(buttons[0]).toMatchObject({
      custom_id: 'admin_actions:cocr:o:user-1:det-1',
      label: 'Confirm Close Report',
    });
    expect(securityActionService.dismissObservedDetection).not.toHaveBeenCalled();
  });

  it('acknowledges observed dismiss menu before fetching permissions', async () => {
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockResolvedValue({
          permissions: { has: jest.fn().mockReturnValue(true) },
        }),
      },
    });
    const handler = createHandler();
    const interaction = buildInteraction('observed:dismiss_menu:user-1:det-1', 'guild-1', {
      id: 'admin-1',
    } as User);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect((interaction.deferReply as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (client.guilds.fetch as jest.Mock).mock.invocationCallOrder[0]
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Dismiss only closes this alert. False Positive records that this specific detection was incorrect; future independent detections can still notify.',
      components: expect.any(Array),
    });
  });

  it('shows confirmation for observed popup action before fetching permissions', async () => {
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockResolvedValue({
          permissions: { has: jest.fn().mockReturnValue(true) },
        }),
      },
    });
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:observed_false_positive:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );

    await handler.handleButtonInteraction(interaction);

    expect(interaction.update).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Mark this observed alert'),
        components: expect.any(Array),
      })
    );
    expect(client.guilds.fetch).not.toHaveBeenCalled();
    expect(securityActionService.dismissObservedDetection).not.toHaveBeenCalled();
  });

  it('keeps confirmed observed action permission denial private', async () => {
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockResolvedValue({
          permissions: { has: jest.fn().mockReturnValue(false) },
        }),
      },
    });
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_dismiss:observed:user-1:det-1',
      'guild-1',
      {
        id: 'viewer-1',
      } as User
    );

    await handler.handleButtonInteraction(interaction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'You need moderation permissions to use this observed action.',
      flags: MessageFlags.Ephemeral,
    });
    expect(securityActionService.dismissObservedDetection).not.toHaveBeenCalled();
  });

  it('handles observed false positive undo', async () => {
    securityActionService.undoObservedDetectionAction.mockResolvedValueOnce(
      AdminActionType.FALSE_POSITIVE
    );
    const handler = createHandler();
    const interaction = buildInteraction(
      'admin_actions:confirm_observed_undo_dismiss:observed:user-1:det-1',
      'guild-1',
      {
        id: 'admin-1',
      } as User
    );
    grantInteractionPermissions(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(securityActionService.undoObservedDetectionAction).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'det-1',
      interaction.user
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Undid the dismissal and reverted the false-positive indication for <@user-1>.',
      components: [],
    });
  });

  it('handles setup verification modal and updates config', async () => {
    const channelFetch = jest.fn().mockImplementation(async (id: string) => {
      if (id === '123456789012345679' || id === '123456789012345680') {
        return { id, type: 0 };
      }
      return null;
    });

    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockResolvedValue({
          permissions: {
            has: jest.fn().mockReturnValue(true),
          },
        }),
      },
      roles: {
        fetch: jest.fn().mockResolvedValue({ id: '123456789012345678' }),
      },
      channels: {
        fetch: channelFetch,
      },
    });

    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });

    const interaction = buildSetupInteraction(
      jest.fn((id: string) => {
        if (id === SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID) {
          return '123456789012345678';
        }
        if (id === SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID) {
          return '123456789012345679';
        }
        if (id === SETUP_VERIFICATION_CHANNEL_FIELD_ID) {
          return '123456789012345680';
        }
        return '';
      })
    );

    await handler.handleModalSubmit(interaction);

    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: '123456789012345678',
      adminChannelId: '123456789012345679',
      verificationChannelId: '123456789012345680',
      settingsPatch: {},
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Setup complete.\nCase role: <@&123456789012345678>\nAdmin channel: <#123456789012345679>\nVerification channel: <#123456789012345680>',
      allowedMentions: { parse: [] },
    });
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
  });

  it('auto-creates verification channel when field is blank', async () => {
    (notificationManager.setupVerificationChannel as jest.Mock).mockImplementation(
      async (_guild, _roleId, _persist, onChannelCreated) => {
        onChannelCreated?.('123456789012345681');
        return '123456789012345681';
      }
    );

    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockResolvedValue({
          permissions: {
            has: jest.fn().mockReturnValue(true),
          },
        }),
      },
      roles: {
        fetch: jest.fn().mockResolvedValue({ id: '123456789012345678' }),
      },
      channels: {
        fetch: jest
          .fn()
          .mockResolvedValue({ id: '123456789012345679', type: ChannelType.GuildText }),
      },
    });

    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });

    const interaction = buildSetupInteraction(
      jest.fn((id: string) => {
        if (id === SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID) {
          return '123456789012345678';
        }
        if (id === SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID) {
          return '123456789012345679';
        }
        return '';
      })
    );

    await handler.handleModalSubmit(interaction);

    expect(notificationManager.setupVerificationChannel).toHaveBeenCalledWith(
      expect.anything(),
      '123456789012345678',
      false,
      expect.any(Function)
    );
    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: '123456789012345678',
      adminChannelId: '123456789012345679',
      verificationChannelId: '123456789012345681',
      settingsPatch: {},
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Setup complete.\nCase role: <@&123456789012345678>\nAdmin channel: <#123456789012345679>\nCreated verification channel: <#123456789012345681>',
      allowedMentions: { parse: [] },
    });
  });

  it('rejects setup verification modal when diagnostics are unavailable', async () => {
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockResolvedValue({
          permissions: {
            has: jest.fn().mockReturnValue(true),
          },
        }),
      },
    });

    const handler = createHandler();

    const interaction = buildSetupInteraction(
      jest.fn((id: string) => {
        if (id === SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID) {
          return '123456789012345678';
        }
        if (id === SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID) {
          return '123456789012345679';
        }
        return '';
      })
    );

    await handler.handleModalSubmit(interaction);

    expect(configService.updateServerConfig).not.toHaveBeenCalled();
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Setup diagnostics are not available in this runtime.',
    });
  });

  it('rolls back an auto-created verification channel when final setup diagnostics fail', async () => {
    const createdChannel = {
      id: '123456789012345681',
      type: ChannelType.GuildText,
      delete: jest.fn().mockResolvedValue(undefined),
    };
    (notificationManager.setupVerificationChannel as jest.Mock).mockImplementation(
      async (_guild, _roleId, _persist, onChannelCreated) => {
        onChannelCreated?.('123456789012345681');
        return '123456789012345681';
      }
    );
    const setupDiagnosticsService = {
      validateSetupCandidate: jest
        .fn()
        .mockResolvedValueOnce({
          guildId: 'guild-1',
          checkedAt: new Date('2026-01-01T00:00:00.000Z'),
          issues: [],
          errorCount: 0,
          warningCount: 0,
        })
        .mockResolvedValueOnce({
          guildId: 'guild-1',
          checkedAt: new Date('2026-01-01T00:00:00.000Z'),
          issues: [
            {
              severity: 'error',
              code: 'verification-channel-send',
              message: 'Drasil is missing Send Messages in the verification channel.',
            },
          ],
          errorCount: 1,
          warningCount: 0,
        }),
    } as any;

    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockResolvedValue({
          permissions: {
            has: jest.fn().mockReturnValue(true),
          },
        }),
      },
      roles: {
        fetch: jest.fn().mockResolvedValue({ id: '123456789012345678' }),
      },
      channels: {
        fetch: jest.fn((id: string) => {
          if (id === '123456789012345679') {
            return Promise.resolve({ id, type: ChannelType.GuildText });
          }
          if (id === '123456789012345681') {
            return Promise.resolve(createdChannel);
          }
          return Promise.resolve(null);
        }),
      },
    });

    const handler = createHandler({ setupDiagnosticsService });
    const interaction = buildSetupInteraction(
      jest.fn((id: string) => {
        if (id === SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID) {
          return '123456789012345678';
        }
        if (id === SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID) {
          return '123456789012345679';
        }
        return '';
      })
    );

    await handler.handleModalSubmit(interaction);

    expect(configService.updateServerConfig).not.toHaveBeenCalled();
    expect(createdChannel.delete).toHaveBeenCalledWith(
      'Rolling back Drasil setup after final validation failed'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining(
        'Created verification channel <#123456789012345681> was removed.'
      ),
      allowedMentions: { parse: [] },
    });
  });

  it('rejects setup verification modal when role is invalid', async () => {
    const handler = createHandler();

    const interaction = {
      customId: SETUP_VERIFICATION_MODAL_ID,
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn((id: string) => {
          if (id === SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID) {
            return 'not-a-role';
          }
          return '123456789012345678';
        }),
      },
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(interaction);

    expect(configService.updateServerConfig).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Please provide a valid case role ID or role mention (for example `<@&123...>`).',
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each([true, false])(
    'acknowledges quarantine preview before live reads (update=%s)',
    async (update) => {
      const verificationEvent = buildVerificationEvent('quarantine-responsive', 'user-1');
      verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
      verificationEventRepository.findById.mockResolvedValue(verificationEvent);
      const service = {
        preview: jest.fn().mockResolvedValue(readyAccountQuarantinePreview),
        quarantine: jest.fn(),
      };
      const handler = createHandler({ accountQuarantineService: service as any });
      const interaction = buildInteraction('preview', 'guild-1', { id: 'admin-1' } as User);
      Object.assign(interaction, {
        guild: {
          members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) },
        },
      });
      await (handler as any).showAdminActionConfirmation(
        interaction,
        {
          surface: 'case',
          action: 'quarantine',
          userId: 'user-1',
          verificationEventId: verificationEvent.id,
        },
        { message: 'Confirm quarantine', label: 'Continue', style: ButtonStyle.Danger },
        { update }
      );
      const acknowledgement = (
        update ? interaction.deferUpdate : interaction.deferReply
      ) as jest.Mock;
      expect(acknowledgement).toHaveBeenCalled();
      expect(acknowledgement.mock.invocationCallOrder[0]).toBeLessThan(
        verificationEventRepository.findActiveByUserAndServer.mock.invocationCallOrder[0]
      );
      expect(interaction.editReply).toHaveBeenCalled();
    }
  );

  it.each(['bound', 'unissued', 'another_actor'])(
    'binds compromised-account quarantine to its runtime preview (%s)',
    async (binding) => {
      const verificationEvent = {
        ...buildVerificationEvent('ver-quarantine', 'user-1'),
        thread_id: 'thread-1',
        case_kind: CaseKind.STANDARD,
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
      };
      verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
      verificationEventRepository.findById.mockResolvedValue(verificationEvent);
      securityActionService.repairActiveCase.mockResolvedValue({
        repaired: true,
        notificationReady: true,
        threadCreated: false,
        threadId: 'thread-1',
        verificationEventId: verificationEvent.id,
        userAdded: true,
        promptSent: false,
        promptAlreadyPresent: true,
        message: 'Active case ready.',
      });
      const accountQuarantineService = {
        preview: jest.fn().mockResolvedValue(readyAccountQuarantinePreview),
        quarantine: jest.fn().mockResolvedValue({
          status: 'parked',
          verificationEvent: {
            ...verificationEvent,
            case_kind: CaseKind.COMPROMISED_ACCOUNT,
            attention_state: CaseAttentionState.PARKED,
            containment_status: CaseContainmentStatus.CONTAINED,
          },
          roleResult: {
            status: 'quarantined',
            mode: 'on',
            purpose: RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT,
            snapshotId: 'snapshot-1',
            originalRoleIds: [],
            plannedRoleIds: [],
            removedRoleIds: [],
            skippedRoles: [],
            failedRemovals: [],
          },
          lockdown: { plannedActions: [] },
          memberAudit: {
            memberId: 'user-1',
            bypasses: [],
            retainedPrivilegedRoleIds: [],
            retainedAdministratorRoleIds: [],
            unremovablePrivilegeReasons: [],
          },
        }),
      };
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        id: 'guild-1',
        members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) },
      });
      const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });
      const interaction = {
        customId: buildAccountQuarantineModalCustomId(handler, verificationEvent),
        guildId: 'guild-1',
        user: { id: 'admin-1' } as User,
        memberPermissions: { has: jest.fn().mockReturnValue(true) },
        fields: { getTextInputValue: jest.fn().mockReturnValue('Reported compromise') },
        deferReply: jest.fn().mockResolvedValue(undefined),
        editReply: jest.fn().mockResolvedValue(undefined),
        reply: jest.fn().mockResolvedValue(undefined),
      } as unknown as ModalSubmitInteraction;

      if (binding === 'unissued') {
        Object.assign(interaction, {
          customId: `verification:qa:user-1:${verificationEvent.id}:${'0'.repeat(20)}`,
        });
      }
      if (binding === 'another_actor')
        Object.assign(interaction, { user: { id: 'another-admin' } });
      await handler.handleModalSubmit(interaction);
      if (binding !== 'bound') {
        expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
        expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
        expect(interaction.editReply).toHaveBeenCalledWith(
          expect.objectContaining({ content: expect.stringContaining('preview is missing') })
        );
        return;
      }

      expect(securityActionService.repairActiveCase).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' })
      );
      expect(accountQuarantineService.quarantine).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        verificationEvent,
        interaction.user,
        'Reported compromise'
      );
      expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('parked the case') })
      );
    }
  );

  it('rejects a quarantine when live containment changes after the modal preview', async () => {
    const verificationEvent = buildVerificationEvent('ver-quarantine-drift', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    const changedPreview: AccountQuarantinePreview = {
      ...readyAccountQuarantinePreview,
      rolePreview: {
        ...readyAccountQuarantinePreview.rolePreview,
        originalRoleIds: ['role-1', 'late-role'],
        plannedRoleIds: ['role-1', 'late-role'],
      },
    };
    const accountQuarantineService = {
      preview: jest.fn().mockResolvedValue(changedPreview),
      quarantine: jest.fn(),
    };
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      id: 'guild-1',
      members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) },
    });
    const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });
    const interaction = {
      customId: buildAccountQuarantineModalCustomId(handler, verificationEvent),
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      memberPermissions: { has: jest.fn().mockReturnValue(true) },
      fields: { getTextInputValue: jest.fn().mockReturnValue('Reported compromise') },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(interaction);

    expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('containment state changed'),
    });
  });

  it('rejects a quarantine when case repair changes the previewed containment state', async () => {
    const verificationEvent = buildVerificationEvent('ver-quarantine-repair-drift', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    securityActionService.repairActiveCase.mockResolvedValue({
      repaired: true,
      notificationReady: true,
      threadCreated: false,
      threadId: 'thread-1',
      verificationEventId: verificationEvent.id,
      userAdded: true,
      promptSent: false,
      promptAlreadyPresent: true,
      message: 'Active case repaired.',
    });
    const changedPreview: AccountQuarantinePreview = {
      ...readyAccountQuarantinePreview,
      rolePreview: {
        ...readyAccountQuarantinePreview.rolePreview,
        originalRoleIds: ['role-1', 'repaired-role'],
        plannedRoleIds: ['role-1', 'repaired-role'],
      },
    };
    const accountQuarantineService = {
      preview: jest
        .fn()
        .mockResolvedValueOnce(readyAccountQuarantinePreview)
        .mockResolvedValueOnce(changedPreview),
      quarantine: jest.fn(),
    };
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      id: 'guild-1',
      members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) },
    });
    const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });
    const interaction = {
      customId: buildAccountQuarantineModalCustomId(handler, verificationEvent),
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      memberPermissions: { has: jest.fn().mockReturnValue(true) },
      fields: { getTextInputValue: jest.fn().mockReturnValue('Reported compromise') },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(interaction);

    expect(securityActionService.repairActiveCase).toHaveBeenCalled();
    expect(accountQuarantineService.preview).toHaveBeenCalledTimes(2);
    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('containment state changed'),
    });
  });

  it('binds modal submission to the containment preview shown before Continue', async () => {
    const verificationEvent = buildVerificationEvent('ver-quarantine-confirmation-drift', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    const changedPreview: AccountQuarantinePreview = {
      ...readyAccountQuarantinePreview,
      rolePreview: {
        ...readyAccountQuarantinePreview.rolePreview,
        originalRoleIds: ['role-1', 'late-role'],
        plannedRoleIds: ['role-1', 'late-role'],
      },
    };
    const accountQuarantineService = {
      preview: jest
        .fn()
        .mockResolvedValueOnce(readyAccountQuarantinePreview)
        .mockResolvedValueOnce(changedPreview),
      quarantine: jest.fn(),
    };
    const member = buildMember('guild-1', 'user-1');
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      id: 'guild-1',
      members: { fetch: jest.fn().mockResolvedValue(member) },
    });
    const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });
    const previewInteraction = buildInteraction('admin_actions:q:c:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    Object.assign(previewInteraction, {
      guild: { members: { fetch: jest.fn().mockResolvedValue(member) } },
    });

    await (handler as any).showAdminActionConfirmation(
      previewInteraction,
      { action: 'quarantine', surface: 'case', userId: 'user-1' },
      { label: 'Continue', message: 'Confirm quarantine', style: ButtonStyle.Danger }
    );

    const previewResponse = (previewInteraction.editReply as jest.Mock).mock.calls[0][0];
    const continueCustomId = previewResponse.components[0].toJSON().components[0].custom_id;
    const continueInteraction = buildInteraction(continueCustomId, 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyModerationPermission(continueInteraction);
    await handler.handleButtonInteraction(continueInteraction);

    expect(accountQuarantineService.preview).toHaveBeenCalledTimes(1);
    const modal = (continueInteraction.showModal as jest.Mock).mock.calls[0][0];
    const submitInteraction = {
      customId: modal.toJSON().custom_id,
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      memberPermissions: { has: jest.fn().mockReturnValue(true) },
      fields: { getTextInputValue: jest.fn().mockReturnValue('Reported compromise') },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: jest.fn().mockResolvedValue(undefined),
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(submitInteraction);

    expect(accountQuarantineService.preview).toHaveBeenCalledTimes(2);
    expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
    expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
    expect(submitInteraction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('containment state changed'),
    });
  });

  it('does not offer Continue when the live quarantine preview fails', async () => {
    const accountQuarantineService = {
      preview: jest.fn().mockRejectedValue(new Error('Preview unavailable')),
    };
    const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });
    const interaction = buildInteraction('admin_actions:q:c:user-1', 'guild-1', {
      id: 'admin-1',
    } as User);
    Object.assign(interaction, {
      guild: { members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) } },
    });
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(
      buildVerificationEvent('ver-preview', 'user-1')
    );

    await (handler as any).showAdminActionConfirmation(
      interaction,
      { action: 'quarantine', surface: 'case', userId: 'user-1' },
      { label: 'Continue', message: 'Confirm quarantine', style: ButtonStyle.Danger }
    );

    const response = (interaction.editReply as jest.Mock).mock.calls[0][0];
    const renderedComponents = JSON.stringify(
      response.components.map((component: { toJSON: () => unknown }) => component.toJSON())
    );
    expect(renderedComponents).toContain('Cancel');
    expect(renderedComponents).not.toContain('Continue');
  });

  it.each([
    {
      prerequisite: 'recovery thread',
      caseId: 'ver-thread-required',
      repairResult: {
        repaired: false,
        threadId: null,
        userAdded: false,
        promptAlreadyPresent: false,
        message: 'Thread unavailable.',
      },
      error: 'usable user verification thread is required',
    },
    {
      prerequisite: 'persistent admin notification',
      caseId: 'ver-notification-required',
      repairResult: {
        repaired: true,
        notificationReady: false,
        threadId: 'thread-ver-notification-required',
        userAdded: true,
        promptAlreadyPresent: true,
        message: 'Thread repaired, but notification unavailable.',
      },
      error: 'usable persistent admin notification is required',
    },
  ])(
    'requires a usable $prerequisite before applying quarantine',
    async ({ caseId, repairResult, error }) => {
      const verificationEvent = buildVerificationEvent(caseId, 'user-1');
      verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
      verificationEventRepository.findById.mockResolvedValue(verificationEvent);
      securityActionService.repairActiveCase.mockResolvedValue({
        threadCreated: false,
        verificationEventId: verificationEvent.id,
        promptSent: false,
        ...repairResult,
      });
      const accountQuarantineService = {
        preview: jest.fn().mockResolvedValue(readyAccountQuarantinePreview),
        quarantine: jest.fn(),
      };
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        id: 'guild-1',
        members: { fetch: jest.fn().mockResolvedValue(buildMember('guild-1', 'user-1')) },
      });
      const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });
      const interaction = {
        customId: buildAccountQuarantineModalCustomId(handler, verificationEvent),
        guildId: 'guild-1',
        user: { id: 'admin-1' } as User,
        memberPermissions: { has: jest.fn().mockReturnValue(true) },
        fields: { getTextInputValue: jest.fn().mockReturnValue('Reported compromise') },
        deferReply: jest.fn().mockResolvedValue(undefined),
        editReply: jest.fn().mockResolvedValue(undefined),
        reply: jest.fn().mockResolvedValue(undefined),
      } as unknown as ModalSubmitInteraction;

      await handler.handleModalSubmit(interaction);

      expect(accountQuarantineService.quarantine).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith({
        content: expect.stringContaining(error),
      });
    }
  );

  it('bounds a large compromised-account preview to Discord message limits', async () => {
    const verificationEvent = buildVerificationEvent('ver-quarantine-preview', 'user-1');
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(verificationEvent);
    verificationEventRepository.findById.mockResolvedValue(verificationEvent);
    const member = buildMember('guild-1', 'user-1');
    const accountQuarantineService = {
      preview: jest.fn().mockResolvedValue({
        canContain: false,
        rolePreview: {
          plannedRoleIds: [],
          privilegedRoleIds: [],
          skippedRoles: Array.from({ length: 100 }, (_, index) => ({
            role_id: `role-${index}`,
            reason: `managed role with a long blocker reason ${index}`,
          })),
        },
        memberAudit: { bypasses: [], unremovablePrivilegeReasons: [] },
        lockdown: { plannedActions: [] },
      }),
    };
    const handler = createHandler({ accountQuarantineService: accountQuarantineService as any });

    const preview = await (handler as any).buildAccountQuarantineConfirmationMessage(
      {
        id: 'preview-interaction',
        user: { id: 'admin-1' },
        guildId: 'guild-1',
        guild: { members: { fetch: jest.fn().mockResolvedValue(member) } },
      },
      { userId: 'user-1' },
      'Confirm quarantine'
    );

    expect(preview.message.length).toBeLessThanOrEqual(1900);
    expect(preview.message).toContain('truncated');
    expect(preview.message).toContain('Roles Drasil cannot remove: 100');
    expect(preview.verificationEventId).toBe(verificationEvent.id);
  });

  it('rejects setup verification modal when submitter is not admin', async () => {
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockResolvedValue({
          permissions: {
            has: jest.fn().mockReturnValue(false),
          },
        }),
      },
    });

    const handler = createHandler();

    const interaction = buildSetupInteraction(
      jest.fn((id: string) => {
        if (id === SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID) {
          return '123456789012345678';
        }
        if (id === SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID) {
          return '123456789012345679';
        }
        return '';
      })
    );

    await handler.handleModalSubmit(interaction);

    expect(configService.updateServerConfig).not.toHaveBeenCalled();
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'You need administrator permissions to complete setup.',
    });
  });
});
