import {
  ActionRowBuilder,
  ButtonBuilder,
  EmbedBuilder,
  GuildMember,
  Message,
  ThreadChannel,
} from 'discord.js';
import { DetectionResult } from './DetectionOrchestrator';
import type { VerificationThreadAnalysisResult } from './GPTService';
import {
  AdminActionType,
  CaptchaChallenge,
  DetectionEvent,
  Server,
  VerificationEvent,
  VerificationStatus,
} from '../repositories/types';
import {
  THREAD_ANALYSIS_FIELD_NAME,
  LATEST_ADMIN_ACTION_FIELD_NAME,
  MODERATION_ACTION_WARNING_FIELD_NAME,
  RESOLUTION_FIELD_NAME,
  ACCOUNT_QUARANTINE_FIELD_NAME,
  CAPTCHA_FIELD_NAME,
} from './notificationPresentation/fields';
import {
  createSuspiciousUserEmbed,
  createObservedDetectionEmbed,
  createReportIntakeStartedEmbed,
} from './notificationPresentation/detectionEmbeds';
import type {
  AdminActionRowOptions,
  ObservedActionRowOptions,
  CaseMembershipState,
} from './notificationPresentation/contracts';
import {
  createActionRow,
  createAdminNotificationActionRows,
  createAutomaticResponseCloseRow,
  createObservedActionRows,
  createAdminAllowedMentions,
  getCaseNotificationRoleIds,
  formatRoleMentions,
} from './notificationPresentation/buttons';
import {
  addObservedActionTakenField,
  addObservedActionRevertedField,
  upsertAdminActionLog,
  upsertThreadAnalysisField,
  upsertVerificationActionFailureField,
  upsertAccountQuarantinePresentation,
  upsertCaptchaChallengePresentation,
} from './notificationPresentation/updates';
import { upsertResolvedCasePresentation } from './notificationPresentation/resolution';
import { getCaseMembershipState } from './notificationPresentation/membership';

export class NotificationPresentationBuilder {
  public static readonly THREAD_ANALYSIS_FIELD_NAME = THREAD_ANALYSIS_FIELD_NAME;

  public static readonly LATEST_ADMIN_ACTION_FIELD_NAME = LATEST_ADMIN_ACTION_FIELD_NAME;

  public static readonly MODERATION_ACTION_WARNING_FIELD_NAME =
    MODERATION_ACTION_WARNING_FIELD_NAME;

  public static readonly RESOLUTION_FIELD_NAME = RESOLUTION_FIELD_NAME;

  public static readonly ACCOUNT_QUARANTINE_FIELD_NAME = ACCOUNT_QUARANTINE_FIELD_NAME;

  public static readonly CAPTCHA_FIELD_NAME = CAPTCHA_FIELD_NAME;

  public createSuspiciousUserEmbed(
    member: GuildMember,
    detectionResult: DetectionResult,
    verificationEvent: VerificationEvent,
    detectionEvents: DetectionEvent[],
    sourceMessage?: Message,
    captchaChallenge?: CaptchaChallenge | null
  ): EmbedBuilder {
    return createSuspiciousUserEmbed(
      member,
      detectionResult,
      verificationEvent,
      detectionEvents,
      sourceMessage,
      captchaChallenge
    );
  }

  public createObservedDetectionEmbed(
    member: GuildMember,
    detectionResult: DetectionResult,
    detectionEvents: DetectionEvent[],
    sourceMessage?: Message
  ): EmbedBuilder {
    return createObservedDetectionEmbed(member, detectionResult, detectionEvents, sourceMessage);
  }

  public createReportIntakeStartedEmbed(
    reporter: GuildMember,
    thread: ThreadChannel
  ): EmbedBuilder {
    return createReportIntakeStartedEmbed(reporter, thread);
  }

  public createActionRow(
    userId: string,
    options: AdminActionRowOptions = {}
  ): ActionRowBuilder<ButtonBuilder> {
    return createActionRow(userId, options);
  }

  public createAdminNotificationActionRows(
    userId: string,
    options: AdminActionRowOptions = {}
  ): ActionRowBuilder<ButtonBuilder>[] {
    return createAdminNotificationActionRows(userId, options);
  }

  public createAutomaticResponseCloseRow(
    userId: string,
    detectionEventId: string
  ): ActionRowBuilder<ButtonBuilder> {
    return createAutomaticResponseCloseRow(userId, detectionEventId);
  }

  public createObservedActionRows(
    userId: string,
    detectionEventId: string,
    guildId?: string,
    options: ObservedActionRowOptions = {}
  ): ActionRowBuilder<ButtonBuilder>[] {
    return createObservedActionRows(userId, detectionEventId, guildId, options);
  }

  public createAdminAllowedMentions(roleIds?: string[] | string | null): {
    parse: [];
    roles: string[];
    users: [];
    repliedUser: false;
  } {
    return createAdminAllowedMentions(roleIds);
  }

  public getCaseNotificationRoleIds(serverConfig: Server): string[] {
    return getCaseNotificationRoleIds(serverConfig);
  }

  public formatRoleMentions(roleIds: readonly string[]): string | undefined {
    return formatRoleMentions(roleIds);
  }

  public addObservedActionTakenField(
    embed: EmbedBuilder,
    actionDescription: string,
    adminId: string,
    timestamp: number,
    actionType?: AdminActionType
  ): void {
    return addObservedActionTakenField(embed, actionDescription, adminId, timestamp, actionType);
  }

  public addObservedActionRevertedField(
    embed: EmbedBuilder,
    actionDescription: string,
    adminId: string,
    timestamp: number
  ): void {
    return addObservedActionRevertedField(embed, actionDescription, adminId, timestamp);
  }

  public upsertAdminActionLog(
    embed: EmbedBuilder,
    actionTaken: AdminActionType,
    adminId: string,
    timestamp: number,
    threadUrl?: string,
    hasGuild?: boolean,
    trapReceipt?: VerificationEvent
  ): void {
    return upsertAdminActionLog(
      embed,
      actionTaken,
      adminId,
      timestamp,
      threadUrl,
      hasGuild,
      trapReceipt
    );
  }

  public upsertThreadAnalysisField(
    embed: EmbedBuilder,
    analysis: VerificationThreadAnalysisResult,
    analyzedMessageCount: number
  ): void {
    return upsertThreadAnalysisField(embed, analysis, analyzedMessageCount);
  }

  public upsertVerificationActionFailureField(
    embed: EmbedBuilder,
    verificationEvent: VerificationEvent
  ): void {
    return upsertVerificationActionFailureField(embed, verificationEvent);
  }

  public upsertAccountQuarantinePresentation(
    embed: EmbedBuilder,
    verificationEvent: VerificationEvent
  ): void {
    return upsertAccountQuarantinePresentation(embed, verificationEvent);
  }

  public upsertCaptchaChallengePresentation(
    embed: EmbedBuilder,
    challenge: CaptchaChallenge | null
  ): void {
    return upsertCaptchaChallengePresentation(embed, challenge);
  }

  public upsertResolvedCasePresentation(
    embed: EmbedBuilder,
    verificationEvent: VerificationEvent,
    status: VerificationStatus
  ): void {
    return upsertResolvedCasePresentation(embed, verificationEvent, status);
  }

  public getCaseMembershipState(verificationEvent: VerificationEvent): CaseMembershipState {
    return getCaseMembershipState(verificationEvent);
  }
}
