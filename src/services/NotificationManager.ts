import { injectable, inject, unmanaged } from 'inversify';
import {
  Client,
  GuildMember,
  Message,
  User,
  ThreadChannel,
  Guild,
  ButtonInteraction,
  TextChannel,
} from 'discord.js';
import { IConfigService } from '../config/ConfigService';
import { TYPES } from '../di/symbols';
import { DetectionResult } from './DetectionOrchestrator';
import { IDetectionEventsRepository } from '../repositories/DetectionEventsRepository';
import {
  CaptchaChallenge,
  VerificationStatus,
  AdminActionType,
  VerificationEvent,
  type VerificationChannelPermissionSyncState,
} from '../repositories/types';
import type { VerificationThreadAnalysisResult } from './GPTService';
import { NotificationPresentationBuilder } from './NotificationPresentationBuilder';
import type {
  INotificationManager,
  AccountQuarantineAttentionReason,
  CaptchaAttentionReason,
  VerificationPermissionSnapshot,
  VerificationChannelSetup,
  BoundVerificationSetup,
} from './notifications/contracts';
import type { NotificationDependencies } from './notifications/dependencies';
import {
  upsertSuspiciousUserNotification,
  upsertObservedDetectionNotification,
  markObservedDetectionActionTaken,
  restoreObservedDetectionActions,
} from './notifications/upserts';
import { mirrorVerificationThreadMessageToEvidenceThread } from './notifications/mirrors';
import {
  notifyVerificationThreadUserResponse,
  notifyAccountQuarantineAttention,
  notifyCaptchaAttention,
} from './notifications/attention';
import {
  logActionToMessage,
  updateVerificationThreadAnalysis,
  handleHistoryButtonClick,
  updateNotificationButtons,
  updateCaptchaChallengePresentation,
} from './notifications/updates';
import { getExistingNotificationChannel } from './notifications/channels';
import {
  setupVerificationChannel,
  restoreVerificationChannelPermissions,
  restoreVerificationChannelManagedPermissions,
  restoreLegacyVerificationChannelPermissions,
} from './notifications/verificationChannel';

/**
 * Service for managing notifications to admin/summary channels
 * It is NOT intended to perform any action secondary actions
 * STRICTLY only for calling the discord client to manage messages
 */
@injectable()
export class NotificationManager implements INotificationManager {
  private client: Client;
  private configService: IConfigService;
  private detectionEventsRepository: IDetectionEventsRepository;
  private presentationBuilder: NotificationPresentationBuilder;

  constructor(
    @inject(TYPES.DiscordClient) client: Client,
    @inject(TYPES.ConfigService) configService: IConfigService,
    @inject(TYPES.DetectionEventsRepository) detectionEventsRepository: IDetectionEventsRepository,
    @unmanaged()
    presentationBuilder: NotificationPresentationBuilder = new NotificationPresentationBuilder()
  ) {
    this.client = client;
    this.configService = configService;
    this.detectionEventsRepository = detectionEventsRepository;
    this.presentationBuilder = presentationBuilder;
  }

  private get dependencies(): NotificationDependencies {
    return {
      client: this.client,
      configService: this.configService,
      detectionEventsRepository: this.detectionEventsRepository,
      presentationBuilder: this.presentationBuilder,
      actions: this,
      getExistingNotificationChannel: this.getExistingNotificationChannel.bind(this),
    };
  }

  public upsertSuspiciousUserNotification(
    member: GuildMember,
    detectionResult: DetectionResult,
    verificationEvent: VerificationEvent,
    sourceMessage?: Message,
    captchaChallenge?: CaptchaChallenge | null
  ): Promise<Message | null> {
    return upsertSuspiciousUserNotification(
      this.dependencies,
      member,
      detectionResult,
      verificationEvent,
      sourceMessage,
      captchaChallenge
    );
  }

  public upsertObservedDetectionNotification(
    member: GuildMember,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<Message | null> {
    return upsertObservedDetectionNotification(
      this.dependencies,
      member,
      detectionResult,
      sourceMessage
    );
  }

  public markObservedDetectionActionTaken(
    detectionEventId: string,
    actionDescription: string,
    admin: User,
    actionType?: AdminActionType
  ): Promise<boolean> {
    return markObservedDetectionActionTaken(
      this.dependencies,
      detectionEventId,
      actionDescription,
      admin,
      actionType
    );
  }

  public restoreObservedDetectionActions(
    detectionEventId: string,
    actionDescription: string,
    admin: User
  ): Promise<boolean> {
    return restoreObservedDetectionActions(
      this.dependencies,
      detectionEventId,
      actionDescription,
      admin
    );
  }

  public mirrorVerificationThreadMessageToEvidenceThread(
    verificationEvent: VerificationEvent,
    message: Message
  ): Promise<boolean> {
    return mirrorVerificationThreadMessageToEvidenceThread(
      this.dependencies,
      verificationEvent,
      message
    );
  }

  public notifyVerificationThreadUserResponse(
    verificationEvent: VerificationEvent,
    message: Message
  ): Promise<boolean> {
    return notifyVerificationThreadUserResponse(this.dependencies, verificationEvent, message);
  }

  public notifyAccountQuarantineAttention(
    verificationEvent: VerificationEvent,
    reason: AccountQuarantineAttentionReason,
    sourceMessage?: Message
  ): Promise<boolean> {
    return notifyAccountQuarantineAttention(
      this.dependencies,
      verificationEvent,
      reason,
      sourceMessage
    );
  }

  public notifyCaptchaAttention(
    verificationEvent: VerificationEvent,
    reason: CaptchaAttentionReason
  ): Promise<boolean> {
    return notifyCaptchaAttention(this.dependencies, verificationEvent, reason);
  }

  public logActionToMessage(
    verificationEvent: VerificationEvent,
    actionTaken: AdminActionType,
    admin: Pick<User, 'id'>,
    thread?: ThreadChannel
  ): Promise<boolean> {
    return logActionToMessage(this.dependencies, verificationEvent, actionTaken, admin, thread);
  }

  public updateVerificationThreadAnalysis(
    verificationEvent: VerificationEvent,
    analysis: VerificationThreadAnalysisResult,
    analyzedMessageCount: number
  ): Promise<boolean> {
    return updateVerificationThreadAnalysis(
      this.dependencies,
      verificationEvent,
      analysis,
      analyzedMessageCount
    );
  }

  private getExistingNotificationChannel(
    guildId: string,
    storedChannelId?: string | null
  ): Promise<TextChannel | null> {
    return getExistingNotificationChannel(this.dependencies, guildId, storedChannelId);
  }

  public setupVerificationChannel(
    guild: Guild,
    caseRoleId: string,
    persistConfig = true,
    onChannelCreated?: VerificationChannelSetup['onChannelCreated'],
    configuredVerificationChannelId?: string,
    onPermissionsUpdated?: VerificationChannelSetup['onPermissionsUpdated'],
    previousSyncStateOverride?: VerificationChannelPermissionSyncState,
    binding?: BoundVerificationSetup
  ): Promise<string | null> {
    return setupVerificationChannel(this.dependencies, guild, caseRoleId, {
      persistConfig,
      onChannelCreated,
      configuredVerificationChannelId,
      onPermissionsUpdated,
      previousSyncStateOverride,
      binding,
    });
  }

  public restoreVerificationChannelPermissions(
    guild: Guild,
    snapshot: VerificationPermissionSnapshot
  ): Promise<boolean> {
    return restoreVerificationChannelPermissions(guild, snapshot);
  }

  public restoreVerificationChannelManagedPermissions(
    guild: Guild,
    state: VerificationChannelPermissionSyncState,
    onPermissionsUpdated?: (snapshot: VerificationPermissionSnapshot) => void
  ): Promise<boolean> {
    return restoreVerificationChannelManagedPermissions(guild, state, onPermissionsUpdated);
  }

  public restoreLegacyVerificationChannelPermissions(
    guild: Guild,
    channelId: string,
    caseRoleId: string,
    onPermissionsUpdated?: (snapshot: VerificationPermissionSnapshot) => void
  ): Promise<boolean> {
    return restoreLegacyVerificationChannelPermissions(
      this.dependencies,
      guild,
      channelId,
      caseRoleId,
      onPermissionsUpdated
    );
  }

  public handleHistoryButtonClick(
    interaction: ButtonInteraction,
    userId: string
  ): Promise<boolean> {
    return handleHistoryButtonClick(this.dependencies, interaction, userId);
  }

  updateNotificationButtons(
    verificationEvent: VerificationEvent,
    newStatus: VerificationStatus
  ): Promise<void> {
    return updateNotificationButtons(this.dependencies, verificationEvent, newStatus);
  }

  public updateCaptchaChallengePresentation(
    verificationEvent: VerificationEvent,
    challenge: CaptchaChallenge
  ): Promise<boolean> {
    return updateCaptchaChallengePresentation(this.dependencies, verificationEvent, challenge);
  }
}

export {
  type AccountQuarantineAttentionReason,
  type CaptchaAttentionReason,
  type BoundVerificationSetup,
  type INotificationManager,
  type VerificationPermissionSnapshotEntry,
  type VerificationPermissionSnapshot,
  NotificationPreparationError,
} from './notifications/contracts';
