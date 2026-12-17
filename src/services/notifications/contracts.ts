import {
  GuildMember,
  Message,
  User,
  ThreadChannel,
  Guild,
  ButtonInteraction,
  type MessageCreateOptions,
} from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import {
  CaptchaChallenge,
  VerificationStatus,
  AdminActionType,
  VerificationEvent,
  type VerificationChannelPermissionSyncState,
} from '../../repositories/types';
import type { VerificationThreadAnalysisResult } from '../GPTService';

export interface MirroredThreadImageFileResult {
  readonly files: NonNullable<MessageCreateOptions['files']>;
  readonly copiedAttachmentIds: Set<string>;
}

export type AccountQuarantineAttentionReason =
  | 'containment_breach'
  | 'containment_incomplete'
  | 'attention_delivery_incomplete'
  | 'role_restoration_incomplete';

export type CaptchaAttentionReason =
  | 'member_assistance'
  | 'delivery_failed'
  | 'expired'
  | 'submission_limit'
  | 'evidence_only_pass'
  | 'trap_check_held'
  | 'trap_restriction_review'
  | 'trap_role_review'
  | 'trap_compensation_failed'
  | 'automatic_resolution_held';

/** Delegated setup supplies its resolved choice and exact prior provenance; native callers omit it. */
export interface BoundVerificationSetup {
  readonly choice: { readonly kind: 'create' } | { readonly kind: 'reuse'; readonly id: string };
  readonly previousSyncState: VerificationChannelPermissionSyncState | null;
}

export interface VerificationChannelSetup {
  persistConfig: boolean;
  onChannelCreated?: (
    channelId: string,
    state: VerificationChannelPermissionSyncState
  ) => void | Promise<void>;
  configuredVerificationChannelId?: string;
  onPermissionsUpdated?: (
    snapshot: VerificationPermissionSnapshot,
    state: VerificationChannelPermissionSyncState
  ) => void | Promise<void>;
  previousSyncStateOverride?: VerificationChannelPermissionSyncState;
  binding?: BoundVerificationSetup;
}

export interface INotificationManager {
  /**
   * Creates or updates a notification about a suspicious user
   * @param member The suspicious guild member
   * @param detectionResult The detection result
   * @param verificationEvent The verification event
   * @param sourceMessage Optional message that triggered the detection
   * @returns Promise resolving to the sent/updated message or null if failed
   */
  upsertSuspiciousUserNotification(
    member: GuildMember,
    detectionResult: DetectionResult,
    verificationEvent: VerificationEvent,
    sourceMessage?: Message,
    captchaChallenge?: CaptchaChallenge | null
  ): Promise<Message | null>;

  /**
   * Log an admin action to the notification message
   * @param verificationEvent The verification event
   * @param actionTaken The action that was taken
   * @param admin The admin who took the action
   * @param thread Optional verification thread that was created
   */
  logActionToMessage(
    verificationEvent: VerificationEvent,
    actionTaken: AdminActionType,
    admin: Pick<User, 'id'>,
    thread?: ThreadChannel
  ): Promise<boolean>;

  /**
   * Sets up a verification channel with appropriate permissions
   * @param guild The Discord guild to set up the channel in
   * @param caseRoleId The ID of the case role
   * @returns The ID of the created channel or null if creation failed
   */
  setupVerificationChannel(
    guild: Guild,
    caseRoleId: string,
    persistConfig?: boolean,
    onChannelCreated?: VerificationChannelSetup['onChannelCreated'],
    configuredVerificationChannelId?: string,
    onPermissionsUpdated?: VerificationChannelSetup['onPermissionsUpdated'],
    previousSyncStateOverride?: VerificationChannelPermissionSyncState,
    binding?: BoundVerificationSetup
  ): Promise<string | null>;
  restoreVerificationChannelPermissions?(
    guild: Guild,
    snapshot: VerificationPermissionSnapshot
  ): Promise<boolean>;
  restoreVerificationChannelManagedPermissions?(
    guild: Guild,
    state: VerificationChannelPermissionSyncState,
    onPermissionsUpdated?: (snapshot: VerificationPermissionSnapshot) => void
  ): Promise<boolean>;
  restoreLegacyVerificationChannelPermissions?(
    guild: Guild,
    channelId: string,
    caseRoleId: string,
    onPermissionsUpdated?: (snapshot: VerificationPermissionSnapshot) => void
  ): Promise<boolean>;

  /**
   * Handle the history button interaction by sending a private ephemeral message with full detection history
   * @param interaction The button interaction
   * @param userId The Discord user ID whose history to show
   * @returns Promise resolving to whether the history was successfully sent
   */
  handleHistoryButtonClick(interaction: ButtonInteraction, userId: string): Promise<boolean>;

  updateNotificationButtons(
    verificationEvent: VerificationEvent,
    newStatus: VerificationStatus
  ): Promise<void>;

  updateCaptchaChallengePresentation?(
    verificationEvent: VerificationEvent,
    challenge: CaptchaChallenge
  ): Promise<boolean>;

  updateVerificationThreadAnalysis(
    verificationEvent: VerificationEvent,
    analysis: VerificationThreadAnalysisResult,
    analyzedMessageCount: number
  ): Promise<boolean>;

  mirrorVerificationThreadMessageToEvidenceThread(
    verificationEvent: VerificationEvent,
    message: Message
  ): Promise<boolean>;

  notifyVerificationThreadUserResponse(
    verificationEvent: VerificationEvent,
    message: Message
  ): Promise<boolean>;

  notifyAccountQuarantineAttention(
    verificationEvent: VerificationEvent,
    reason: AccountQuarantineAttentionReason,
    sourceMessage?: Message
  ): Promise<boolean>;

  notifyCaptchaAttention?(
    verificationEvent: VerificationEvent,
    reason: CaptchaAttentionReason
  ): Promise<boolean>;

  upsertObservedDetectionNotification(
    member: GuildMember,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<Message | null>;

  markObservedDetectionActionTaken(
    detectionEventId: string,
    actionDescription: string,
    admin: User,
    actionType?: AdminActionType
  ): Promise<boolean>;

  restoreObservedDetectionActions(
    detectionEventId: string,
    actionDescription: string,
    admin: User
  ): Promise<boolean>;
}

export interface VerificationPermissionSnapshotEntry {
  readonly id: string;
  readonly type: 0 | 1;
  readonly allow: bigint;
  readonly deny: bigint;
}

export interface VerificationPermissionSnapshot {
  readonly channelId: string;
  readonly entries: readonly VerificationPermissionSnapshotEntry[];
}

export interface VerificationPermissionOverwrite {
  readonly id: string;
  readonly type: 0 | 1;
  readonly allow?: readonly bigint[];
  readonly deny?: readonly bigint[];
}

export interface ObservedDetectionMetadata {
  observed_notification_channel_id?: string;
  observed_notification_message_id?: string;
  observed_notification_last_notified_at?: string;
  observed_action?: string;
}

export class NotificationPreparationError extends Error {
  constructor(readonly operation: 'captcha_read' | 'notification_config' | 'notification_history') {
    super('Case notification data could not be loaded.');
    this.name = 'NotificationPreparationError';
  }
}
