import { Client, ModalSubmitInteraction } from 'discord.js';
import { ModerationCommandHandler } from '../../controllers/ModerationCommandHandler';
import { InteractionHandler } from '../../controllers/InteractionHandler';
import { INotificationManager } from '../../services/NotificationManager';
import { IUserModerationService } from '../../services/UserModerationService';
import { ISecurityActionService } from '../../services/SecurityActionService';
import { IRoleGateService } from '../../services/RoleGateService';
import { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { IThreadManager } from '../../services/ThreadManager';
import { IAdminActionRepository } from '../../repositories/AdminActionRepository';
import { AdminActionType, VerificationEvent } from '../../repositories/types';
import { IConfigService } from '../../config/ConfigService';
import {
  MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY,
  OBSERVED_ACTION_KICK_ENABLED_SETTING_KEY,
} from '../../utils/detectionResponseSettings';
import type { IAccountQuarantineService } from '../../services/AccountQuarantineService';
import type { ISetupDiagnosticsService } from '../../services/SetupDiagnosticsService';
import type { IReportIntakeService } from '../../services/ReportIntakeService';
import type { IDetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import type { ICaptchaChallengeService } from '../../services/CaptchaChallengeService';
import type { IModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import type { IReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import {
  buildGuildMemberFetchMock,
  buildVerificationEvent,
  buildHandler,
  handlerApplications,
  grantOnlyBanMembersPermission,
} from './interactionHandlerFixtures';
import { capturePublicWebUrls } from '../fakes/publicWebUrls';
import {
  caseNotificationMocks,
  captchaDeliveryMocks,
  threadMaintenanceMocks,
  moderationActionMocks,
} from '../fakes/moderationMocks';

export function setupInteractions() {
  const webUrls = capturePublicWebUrls();

  let client: Client;
  let userModerationService: jest.Mocked<IUserModerationService>;
  let securityActionService: jest.Mocked<ISecurityActionService>;
  let notificationManager: jest.Mocked<INotificationManager>;
  let configService: jest.Mocked<IConfigService>;
  let verificationEventRepository: jest.Mocked<IVerificationEventRepository>;
  let threadManager: jest.Mocked<IThreadManager>;
  let adminActionRepository: jest.Mocked<IAdminActionRepository>;

  beforeEach(() => {
    webUrls.clear();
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
      ...moderationActionMocks(),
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
      ...caseNotificationMocks(),
      upsertObservedDetectionNotification: jest.fn().mockResolvedValue(null),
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
      ...threadMaintenanceMocks(),
      ...captchaDeliveryMocks(),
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
      resolveVerificationThread: jest.fn(),
      reopenVerificationThread: jest.fn(),
    };
    adminActionRepository = {
      findByUserAndServer: jest.fn(),
      findByAdmin: jest.fn(),
      findByVerificationEvent: jest.fn(),
      createAction: jest.fn(),
      getActionHistory: jest.fn(),
    };
  });

  afterEach(webUrls.restore);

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

  return {
    getContext: () => ({
      client,
      userModerationService,
      securityActionService,
      notificationManager,
      configService,
      verificationEventRepository,
      threadManager,
      adminActionRepository,
    }),
    createHandler,
    enableModeratorBanActions,
    enableObservedKickActions,
    openNativeForm,
    moderationSubmission,
  };
}
