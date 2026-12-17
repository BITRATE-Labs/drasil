import {
  type AutomaticModerationResponse,
  type RoleIntakeResult,
  type RoleIntakeProgress,
  type ObservedBanResult,
} from '@drasil/application';
import {
  GuildMember,
  Guild,
  Message,
  User,
  APIUser,
  InteractionContextType,
  Role,
} from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import { DiscordMemberPendingStateUpdate } from '../../repositories/ServerMemberRepository';
import {
  AdminActionType,
  DetectionEvent,
  ModerationActionRequest,
  ModerationOutcome,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { VerificationThreadRepairResult } from '../ThreadManager';
import { ReportAttachmentMetadata } from '../../utils/reportAiSettings';
import { DetectionResponseMode } from '../../utils/detectionResponseSettings';

export interface SuspiciousMemberOptions {
  readonly sourceMessage?: Message;
  readonly useReportReviewThread?: boolean;
  readonly entitiesAlreadyEnsured?: boolean;
  readonly moderator?: User;
  readonly notificationSourceDetectionEvent?: DetectionEvent;
  readonly automaticCaptchaForNewCase?: boolean;
  readonly trapProtocolRevision?: number | null;
  readonly caseRoutingAttempt?: number;
}

/**
 * Interface for the SecurityActionService
 */
export interface ReportBanReviewReference {
  observedBanId?: string;
  operationId: string;
  attemptToken: string;
  updatedAt: Date;
  targetUserId: string;
}

export interface ISecurityActionService {
  recordAutomaticResponseFailure(
    member: GuildMember,
    detectionResult: DetectionResult,
    response: AutomaticModerationResponse,
    sourceMessage?: Message
  ): Promise<void>;
  prepareReportBanReview(
    guild: Guild,
    operationId: string,
    moderator: User
  ): Promise<ReportBanReviewReference>;
  reviewUncertainReportBan(
    guild: Guild,
    reference: ReportBanReviewReference,
    moderator: User,
    reason: string
  ): Promise<void>;
  reconcileReportBan(request: ModerationActionRequest): Promise<ObservedBanResult>;
  /**
   * Handle the response to a suspicious message
   *
   * @param member The guild member who sent the message
   * @param detectionResult The detection result from the orchestrator
   * @param sourceMessage The original message that triggered the detection
   * @returns Whether the action was successfully executed
   */
  handleSuspiciousMessage(
    member: GuildMember,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<boolean>;

  /**
   * Handle the response to a suspicious new join
   *
   * @param member The guild member who joined
   * @param detectionResult The detection result from the orchestrator
   * @returns Whether the action was successfully executed
   */
  handleSuspiciousJoin(member: GuildMember, detectionResult: DetectionResult): Promise<boolean>;

  openCaseForSuspiciousMessage(
    member: GuildMember,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<boolean>;

  openCaseForSuspiciousJoin(
    member: GuildMember,
    detectionResult: DetectionResult
  ): Promise<boolean>;

  recordRejoinAfterKickDetection(
    member: GuildMember,
    priorKick: ModerationOutcome
  ): Promise<DetectionResult>;

  /**
   * Handle a manual flag initiated by an admin
   */
  handleManualFlag(member: GuildMember, moderator: User, reason?: string): Promise<boolean>;

  openAdminCase(
    member: GuildMember,
    moderator: User,
    options: AdminCaseOptions
  ): Promise<AdminCaseResult>;

  refreshCaseNotification(
    guildId: string,
    user: User,
    verificationEventId?: string
  ): Promise<CaseNotificationRefreshResult>;

  repairActiveCase(member: GuildMember): Promise<ActiveCaseRepairResult>;

  recordDiscordPendingMemberState(
    member: GuildMember,
    pending: boolean
  ): Promise<DiscordMemberPendingStateUpdate | null>;

  intakeRoleMembers(options: RoleIntakeOptions): Promise<RoleIntakeResult>;

  /**
   * Handle a user report submitted via modal
   */
  handleUserReport(member: GuildMember, reporter: User, reason?: string): Promise<boolean>;

  hasConfirmedReportIntakeReceipt(
    intakeId: string,
    targetUserId: string,
    token: string,
    serverId: string
  ): Promise<boolean>;
  handleConfirmedReportIntake(
    member: GuildMember,
    reporter: User,
    report: ConfirmedReportIntakeContext
  ): Promise<boolean>;

  handleHoneypotRoleAssignment(
    member: GuildMember,
    context: HoneypotRoleAssignmentContext
  ): Promise<boolean>;

  handleMessageReport(
    targetUser: User | APIUser,
    reporter: User | APIUser,
    report: MessageReportContext
  ): Promise<boolean>;

  openObservedDetectionCase(
    member: GuildMember,
    detectionEventId: string,
    moderator: User
  ): Promise<boolean>;

  observeSuspiciousMessage(
    member: GuildMember,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<boolean>;

  recordSuspiciousMessage(
    member: GuildMember,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<string>;

  restrictObservedDetection(
    member: GuildMember,
    detectionEventId: string,
    moderator: User
  ): Promise<boolean>;

  banObservedDetection(
    member: GuildMember,
    detectionEventId: string,
    moderator: User,
    reason: string,
    request: ModerationActionRequest
  ): Promise<ObservedBanResult>;

  kickObservedDetection(
    member: GuildMember,
    detectionEventId: string,
    moderator: User,
    reason: string
  ): Promise<boolean>;

  banObservedDetectionById(
    guild: Guild,
    userId: string,
    detectionEventId: string,
    moderator: User,
    reason: string,
    request: ModerationActionRequest
  ): Promise<ObservedBanResult>;

  dismissObservedDetection(
    guildId: string,
    userId: string,
    detectionEventId: string,
    moderator: User,
    actionType: AdminActionType.DISMISS | AdminActionType.FALSE_POSITIVE
  ): Promise<boolean>;

  undoObservedDetectionAction(
    guildId: string,
    userId: string,
    detectionEventId: string,
    moderator: User
  ): Promise<AdminActionType.DISMISS | AdminActionType.FALSE_POSITIVE | null>;

  excludeDetectionFromAccounting(
    guildId: string,
    detectionEventId: string,
    moderator: User,
    reason?: string
  ): Promise<DetectionEvent | null>;

  restoreDetectionAccounting(
    guildId: string,
    detectionEventId: string,
    moderator: User,
    reason?: string
  ): Promise<DetectionEvent | null>;

  /**
   * Reopens a verification event and reapplies the case role.
   * @param verificationEvent The verification event to reopen
   * @returns Whether the thread was successfully reopened
   */
  reopenVerification(verificationEvent: VerificationEvent, moderator: User): Promise<boolean>;
}

export interface MessageReportContext {
  messageId: string;
  channelId?: string;
  guildId?: string;
  content?: string;
  reason?: string;
  attachments?: MessageReportAttachment[];
  interactionContext?: InteractionContextType;
}

export type MessageReportAttachment = ReportAttachmentMetadata;

export interface ConfirmedReportIntakeContext {
  submissionToken?: string;
  reason?: string;
  intakeId?: string;
  attachments?: MessageReportAttachment[];
}

export type AdminCaseAction = 'open_case';

export interface AdminCaseOptions {
  reason?: string;
  action: AdminCaseAction;
  metadata?: Record<string, unknown>;
  sourceMessage?: Message;
}

export interface AdminCaseResult {
  opened: boolean;
  caseRoleAttempted: boolean;
  caseRoleActive: boolean;
}

export interface ActiveCaseRepairResult extends VerificationThreadRepairResult {
  repaired: boolean;
  message: string;
  verificationEventId?: string;
  notificationReady?: boolean;
}

export interface CaseNotificationRefreshResult {
  refreshed: boolean;
  message: string;
  verificationEventId?: string;
  status?: VerificationStatus;
  notificationMessageId?: string | null;
  notificationChannelId?: string | null;
}

export interface RoleIntakeOptions {
  role: Role;
  moderator: User;
  reason?: string;
  action: AdminCaseAction;
  execute: boolean;
  limit?: number;
  delayMs?: number;
  memberTimeoutMs?: number;
  onProgress?: (progress: RoleIntakeProgress) => Promise<void> | void;
}

export interface HoneypotRoleAssignmentContext {
  roleId: string;
  roleName: string | null;
  responseMode: DetectionResponseMode;
}
