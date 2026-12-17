import {
  type AutomaticModerationResponse,
  type RoleIntakeResult,
  type ObservedBanResult,
} from '@drasil/application';
import { IModerationActionRequestRepository } from '../repositories/ModerationActionRequestRepository';

import { injectable, inject, optional } from 'inversify';
import { ModerationEvidenceService } from './ModerationEvidenceService';
import { GuildMember, Guild, Message, Client, User, APIUser, ThreadChannel } from 'discord.js';
import { TYPES } from '../di/symbols';
import { INotificationManager } from './NotificationManager';
import { DetectionResult } from './DetectionOrchestrator';
import { IDetectionEventsRepository } from '../repositories/DetectionEventsRepository';
import { IMessageContextRepository } from '../repositories/MessageContextRepository';
import {
  DiscordMemberPendingStateUpdate,
  IServerMemberRepository,
} from '../repositories/ServerMemberRepository';
import {
  AdminActionType,
  DetectionEvent,
  ModerationActionRequest,
  ModerationOutcome,
  VerificationEvent,
} from '../repositories/types';
import { IVerificationEventRepository } from '../repositories/VerificationEventRepository';
import { IServerRepository } from '../repositories/ServerRepository';
import { IUserRepository } from '../repositories/UserRepository';
import { IThreadManager } from './ThreadManager';
import { ICombinedBanLifecycleService, IUserModerationService } from './UserModerationService';
import { IAdminActionService } from './AdminActionService';
import type { IGPTService } from './GPTService';
import {
  IProductAnalyticsService,
  NOOP_PRODUCT_ANALYTICS_SERVICE,
} from './ProductAnalyticsService';
import { ReportAiAnalyzer } from './ReportAiAnalyzer';
import type { JevService } from './JevService';
import { ReportDetectionBuilder } from './ReportDetectionBuilder';
import { RoleIntakeProcessor } from './RoleIntakeProcessor';
import type { ICaptchaChallengeService } from './CaptchaChallengeService';
import { IModerationQueueService } from './ModerationQueueService';
import type { IMessageDeletionService } from './MessageDeletionService';
import { IReportIntakeRepository } from '../repositories/ReportIntakeRepository';
import type {
  ISecurityActionService,
  HoneypotRoleAssignmentContext,
  AdminCaseOptions,
  AdminCaseResult,
  ActiveCaseRepairResult,
  CaseNotificationRefreshResult,
  RoleIntakeOptions,
  ConfirmedReportIntakeContext,
  MessageReportContext,
  ReportBanReviewReference,
} from './securityActions/contracts';
import type { SecurityActionDependencies } from './securityActions/dependencies';
import {
  recordDiscordPendingMemberState,
  recordRejoinAfterKickDetection,
} from './securityActions/detectionRecords';
import { upsertNotification, refreshCaseNotification } from './securityActions/caseNotifications';
import { sendCaseEvidenceBundle } from './securityActions/evidence';
import { runDelayedThreadRepair, repairActiveCase } from './securityActions/threadRepair';
import {
  observeSuspiciousMessage,
  recordSuspiciousMessage,
} from './securityActions/observedAlerts';
import { recordAutomaticResponseFailure } from './securityActions/automaticResponses';
import {
  handleSuspiciousMessage,
  handleSuspiciousJoin,
  openCaseForSuspiciousMessage,
  openCaseForSuspiciousJoin,
  handleHoneypotRoleAssignment,
} from './securityActions/suspiciousMembers';
import {
  openAdminCase,
  intakeRoleMembers,
  handleManualFlag,
  reopenVerification,
} from './securityActions/adminCases';
import {
  handleUserReport,
  hasConfirmedReportIntakeReceipt,
  handleConfirmedReportIntake,
} from './securityActions/reportRouting';
import { handleMessageReport } from './securityActions/messageReports';
import {
  openObservedDetectionCase,
  restrictObservedDetection,
  kickObservedDetection,
  dismissObservedDetection,
  undoObservedDetectionAction,
} from './securityActions/observedModeration';
import {
  banObservedDetection,
  banObservedDetectionById,
  prepareReportBanReview,
  reviewUncertainReportBan,
  reconcileReportBan,
} from './securityActions/observedBans';
import { changeDetectionAccounting } from './securityActions/accounting';

export type {
  RoleIntakeFailure,
  RoleIntakeResult,
  RoleIntakeProgress,
  ObservedBanResult,
} from '@drasil/application';

/**
 * SecurityActionService - Coordinates calls to various services based upon actions that occurred
 * This is the service to put all that fancy business logic
 */
@injectable()
export class SecurityActionService implements ISecurityActionService {
  private notificationManager: INotificationManager;
  private detectionEventsRepository: IDetectionEventsRepository;
  private serverMemberRepository: IServerMemberRepository;
  private verificationEventRepository: IVerificationEventRepository;
  private userRepository: IUserRepository;
  private serverRepository: IServerRepository;
  private adminActionService: IAdminActionService;
  private threadManager: IThreadManager;
  private userModerationService: IUserModerationService & ICombinedBanLifecycleService;
  private client: Client;
  private gptService?: IGPTService;
  private evidenceService: ModerationEvidenceService;
  private productAnalyticsService: IProductAnalyticsService;
  private moderationQueueService?: IModerationQueueService;
  private messageDeletionService?: IMessageDeletionService;
  private reportIntakeRepository?: IReportIntakeRepository;
  private captchaChallengeService?: ICaptchaChallengeService;
  private reportAiAnalyzer: ReportAiAnalyzer;
  private reportDetectionBuilder: ReportDetectionBuilder;
  private roleIntakeProcessor: RoleIntakeProcessor;

  private readonly scheduledThreadRepairEventIds = new Set<string>();

  constructor(
    @inject(TYPES.NotificationManager) notificationManager: INotificationManager,
    @inject(TYPES.DetectionEventsRepository) detectionEventsRepository: IDetectionEventsRepository,
    @inject(TYPES.ServerMemberRepository) serverMemberRepository: IServerMemberRepository,
    @inject(TYPES.VerificationEventRepository)
    verificationEventRepository: IVerificationEventRepository,
    @inject(TYPES.UserRepository) userRepository: IUserRepository,
    @inject(TYPES.ServerRepository) serverRepository: IServerRepository,
    @inject(TYPES.AdminActionService) adminActionService: IAdminActionService,
    @inject(TYPES.ThreadManager) threadManager: IThreadManager,
    @inject(TYPES.UserModerationService)
    userModerationService: IUserModerationService & ICombinedBanLifecycleService,
    @inject(TYPES.DiscordClient) client: Client,
    @optional() @inject(TYPES.GPTService) gptService?: IGPTService,
    @inject(TYPES.ProductAnalyticsService)
    @optional()
    productAnalyticsService?: IProductAnalyticsService,
    @inject(TYPES.ModerationQueueService)
    @optional()
    moderationQueueService?: IModerationQueueService,
    @inject(TYPES.MessageContextRepository)
    @optional()
    messageContextRepository?: IMessageContextRepository,
    @inject(TYPES.MessageDeletionService)
    @optional()
    messageDeletionService?: IMessageDeletionService,
    @inject(TYPES.ReportIntakeRepository)
    @optional()
    reportIntakeRepository?: IReportIntakeRepository,
    @inject(TYPES.CaptchaChallengeService)
    @optional()
    captchaChallengeService?: ICaptchaChallengeService,
    @inject(TYPES.JevService) @optional() jevService?: JevService,
    @inject(TYPES.ModerationEvidenceService)
    @optional()
    evidenceService?: ModerationEvidenceService,
    @inject(TYPES.ModerationActionRequestRepository)
    @optional()
    private readonly actionRequests?: IModerationActionRequestRepository
  ) {
    this.notificationManager = notificationManager;
    this.detectionEventsRepository = detectionEventsRepository;
    this.serverMemberRepository = serverMemberRepository;
    this.verificationEventRepository = verificationEventRepository;
    this.userRepository = userRepository;
    this.serverRepository = serverRepository;
    this.adminActionService = adminActionService;
    this.threadManager = threadManager;
    this.userModerationService = userModerationService;
    this.client = client;
    this.gptService = gptService;
    this.evidenceService =
      evidenceService ??
      new ModerationEvidenceService(
        detectionEventsRepository,
        messageContextRepository,
        gptService,
        verificationEventRepository
      );
    this.productAnalyticsService = productAnalyticsService ?? NOOP_PRODUCT_ANALYTICS_SERVICE;
    this.moderationQueueService = moderationQueueService;
    this.messageDeletionService = messageDeletionService;
    this.reportIntakeRepository = reportIntakeRepository;
    this.captchaChallengeService = captchaChallengeService;
    this.reportAiAnalyzer = new ReportAiAnalyzer(
      this.serverRepository,
      this.gptService,
      jevService
    );
    this.reportDetectionBuilder = new ReportDetectionBuilder(
      this.detectionEventsRepository,
      this.reportAiAnalyzer
    );
    this.roleIntakeProcessor = new RoleIntakeProcessor(
      this.verificationEventRepository,
      (member, moderator, options) => this.openAdminCase(member, moderator, options)
    );
  }

  private get dependencies(): SecurityActionDependencies {
    return {
      notificationManager: this.notificationManager,
      detectionEventsRepository: this.detectionEventsRepository,
      serverMemberRepository: this.serverMemberRepository,
      verificationEventRepository: this.verificationEventRepository,
      userRepository: this.userRepository,
      serverRepository: this.serverRepository,
      adminActionService: this.adminActionService,
      threadManager: this.threadManager,
      userModerationService: this.userModerationService,
      client: this.client,
      evidenceService: this.evidenceService,
      productAnalyticsService: this.productAnalyticsService,
      moderationQueueService: this.moderationQueueService,
      messageDeletionService: this.messageDeletionService,
      reportIntakeRepository: this.reportIntakeRepository,
      captchaChallengeService: this.captchaChallengeService,
      reportAiAnalyzer: this.reportAiAnalyzer,
      reportDetectionBuilder: this.reportDetectionBuilder,
      roleIntakeProcessor: this.roleIntakeProcessor,
      scheduledThreadRepairEventIds: this.scheduledThreadRepairEventIds,
      actionRequests: this.actionRequests,
      actions: this,
    };
  }

  public recordDiscordPendingMemberState(
    member: GuildMember,
    pending: boolean
  ): Promise<DiscordMemberPendingStateUpdate | null> {
    return recordDiscordPendingMemberState(this.dependencies, member, pending);
  }

  private upsertNotification(
    member: GuildMember,
    detectionResult: DetectionResult,
    verificationEvent: VerificationEvent,
    sourceMessage?: Message,
    knownNotification?: Message
  ): Promise<{ message: Message; event: VerificationEvent }> {
    return upsertNotification(
      this.dependencies,
      member,
      detectionResult,
      verificationEvent,
      sourceMessage,
      knownNotification
    );
  }

  public recordRejoinAfterKickDetection(
    member: GuildMember,
    priorKick: ModerationOutcome
  ): Promise<DetectionResult> {
    return recordRejoinAfterKickDetection(this.dependencies, member, priorKick);
  }

  private sendCaseEvidenceBundle(
    thread: ThreadChannel,
    member: GuildMember,
    verificationEvent: VerificationEvent,
    detectionResult: DetectionResult
  ): Promise<VerificationEvent> {
    return sendCaseEvidenceBundle(
      this.dependencies,
      thread,
      member,
      verificationEvent,
      detectionResult
    );
  }

  private runDelayedThreadRepair(
    member: GuildMember,
    verificationEventId: string,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<void> {
    return runDelayedThreadRepair(
      this.dependencies,
      member,
      verificationEventId,
      detectionResult,
      sourceMessage
    );
  }

  public observeSuspiciousMessage(
    member: GuildMember,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<boolean> {
    return observeSuspiciousMessage(this.dependencies, member, detectionResult, sourceMessage);
  }

  public recordSuspiciousMessage(
    member: GuildMember,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<string> {
    return recordSuspiciousMessage(this.dependencies, member, detectionResult, sourceMessage);
  }

  public recordAutomaticResponseFailure(
    member: GuildMember,
    detectionResult: DetectionResult,
    response: AutomaticModerationResponse,
    sourceMessage?: Message
  ): Promise<void> {
    return recordAutomaticResponseFailure(
      this.dependencies,
      member,
      detectionResult,
      response,
      sourceMessage
    );
  }

  public handleSuspiciousMessage(
    member: GuildMember,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<boolean> {
    return handleSuspiciousMessage(this.dependencies, member, detectionResult, sourceMessage);
  }

  public handleSuspiciousJoin(
    member: GuildMember,
    detectionResult: DetectionResult
  ): Promise<boolean> {
    return handleSuspiciousJoin(this.dependencies, member, detectionResult);
  }

  public openCaseForSuspiciousMessage(
    member: GuildMember,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<boolean> {
    return openCaseForSuspiciousMessage(this.dependencies, member, detectionResult, sourceMessage);
  }

  public openCaseForSuspiciousJoin(
    member: GuildMember,
    detectionResult: DetectionResult
  ): Promise<boolean> {
    return openCaseForSuspiciousJoin(this.dependencies, member, detectionResult);
  }

  public handleHoneypotRoleAssignment(
    member: GuildMember,
    context: HoneypotRoleAssignmentContext
  ): Promise<boolean> {
    return handleHoneypotRoleAssignment(this.dependencies, member, context);
  }

  public openAdminCase(
    member: GuildMember,
    moderator: User,
    options: AdminCaseOptions
  ): Promise<AdminCaseResult> {
    return openAdminCase(this.dependencies, member, moderator, options);
  }

  public repairActiveCase(member: GuildMember): Promise<ActiveCaseRepairResult> {
    return repairActiveCase(this.dependencies, member);
  }

  public refreshCaseNotification(
    guildId: string,
    user: User,
    verificationEventId?: string
  ): Promise<CaseNotificationRefreshResult> {
    return refreshCaseNotification(this.dependencies, guildId, user, verificationEventId);
  }

  public intakeRoleMembers(options: RoleIntakeOptions): Promise<RoleIntakeResult> {
    return intakeRoleMembers(this.dependencies, options);
  }

  public handleManualFlag(member: GuildMember, moderator: User, reason?: string): Promise<boolean> {
    return handleManualFlag(this.dependencies, member, moderator, reason);
  }

  public handleUserReport(member: GuildMember, reporter: User, reason?: string): Promise<boolean> {
    return handleUserReport(this.dependencies, member, reporter, reason);
  }

  public hasConfirmedReportIntakeReceipt(
    intakeId: string,
    targetUserId: string,
    token: string,
    serverId: string
  ): Promise<boolean> {
    return hasConfirmedReportIntakeReceipt(
      this.dependencies,
      intakeId,
      targetUserId,
      token,
      serverId
    );
  }

  public handleConfirmedReportIntake(
    member: GuildMember,
    reporter: User,
    report: ConfirmedReportIntakeContext
  ): Promise<boolean> {
    return handleConfirmedReportIntake(this.dependencies, member, reporter, report);
  }

  public handleMessageReport(
    targetUser: User | APIUser,
    reporter: User | APIUser,
    report: MessageReportContext
  ): Promise<boolean> {
    return handleMessageReport(this.dependencies, targetUser, reporter, report);
  }

  public openObservedDetectionCase(
    member: GuildMember,
    detectionEventId: string,
    moderator: User
  ): Promise<boolean> {
    return openObservedDetectionCase(this.dependencies, member, detectionEventId, moderator);
  }

  public restrictObservedDetection(
    member: GuildMember,
    detectionEventId: string,
    moderator: User
  ): Promise<boolean> {
    return restrictObservedDetection(this.dependencies, member, detectionEventId, moderator);
  }

  public banObservedDetection(
    member: GuildMember,
    detectionEventId: string,
    moderator: User,
    reason: string,
    request: ModerationActionRequest
  ): Promise<ObservedBanResult> {
    return banObservedDetection(
      this.dependencies,
      member,
      detectionEventId,
      moderator,
      reason,
      request
    );
  }

  public kickObservedDetection(
    member: GuildMember,
    detectionEventId: string,
    moderator: User,
    reason: string
  ): Promise<boolean> {
    return kickObservedDetection(this.dependencies, member, detectionEventId, moderator, reason);
  }

  public banObservedDetectionById(
    guild: Guild,
    userId: string,
    detectionEventId: string,
    moderator: User,
    reason: string,
    request: ModerationActionRequest
  ): Promise<ObservedBanResult> {
    return banObservedDetectionById(
      this.dependencies,
      guild,
      userId,
      detectionEventId,
      moderator,
      reason,
      request
    );
  }

  public prepareReportBanReview(
    guild: Guild,
    operationId: string,
    moderator: User
  ): Promise<ReportBanReviewReference> {
    return prepareReportBanReview(this.dependencies, guild, operationId, moderator);
  }

  public reviewUncertainReportBan(
    guild: Guild,
    reference: ReportBanReviewReference,
    moderator: User,
    reason: string
  ): Promise<void> {
    return reviewUncertainReportBan(this.dependencies, guild, reference, moderator, reason);
  }

  public reconcileReportBan(request: ModerationActionRequest): Promise<ObservedBanResult> {
    return reconcileReportBan(this.dependencies, request);
  }

  public dismissObservedDetection(
    guildId: string,
    userId: string,
    detectionEventId: string,
    moderator: User,
    actionType: AdminActionType.DISMISS | AdminActionType.FALSE_POSITIVE
  ): Promise<boolean> {
    return dismissObservedDetection(
      this.dependencies,
      guildId,
      userId,
      detectionEventId,
      moderator,
      actionType
    );
  }

  public undoObservedDetectionAction(
    guildId: string,
    userId: string,
    detectionEventId: string,
    moderator: User
  ): Promise<AdminActionType.DISMISS | AdminActionType.FALSE_POSITIVE | null> {
    return undoObservedDetectionAction(
      this.dependencies,
      guildId,
      userId,
      detectionEventId,
      moderator
    );
  }

  public excludeDetectionFromAccounting(
    guildId: string,
    detectionEventId: string,
    moderator: User,
    reason?: string
  ): Promise<DetectionEvent | null> {
    return changeDetectionAccounting(
      this.dependencies,
      guildId,
      detectionEventId,
      moderator,
      'exclude',
      reason
    );
  }

  public restoreDetectionAccounting(
    guildId: string,
    detectionEventId: string,
    moderator: User,
    reason?: string
  ): Promise<DetectionEvent | null> {
    return changeDetectionAccounting(
      this.dependencies,
      guildId,
      detectionEventId,
      moderator,
      'restore',
      reason
    );
  }

  public reopenVerification(
    verificationEvent: VerificationEvent,
    moderator: User
  ): Promise<boolean> {
    return reopenVerification(this.dependencies, verificationEvent, moderator);
  }
}

export {
  type ReportBanReviewReference,
  type ISecurityActionService,
  type MessageReportContext,
  type MessageReportAttachment,
  type ConfirmedReportIntakeContext,
  type AdminCaseAction,
  type AdminCaseOptions,
  type AdminCaseResult,
  type ActiveCaseRepairResult,
  type CaseNotificationRefreshResult,
  type RoleIntakeOptions,
  type HoneypotRoleAssignmentContext,
} from './securityActions/contracts';
