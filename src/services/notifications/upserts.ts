import { metadataToRecord } from '../../utils/metadataRecord';
import { readAutomaticModerationResponse } from '@drasil/application';
import { isAdvertisingReview } from '../../utils/detectionEventAccounting';
import {
  type ActionRowBuilder,
  type ButtonBuilder,
  EmbedBuilder,
  GuildMember,
  Message,
  User,
} from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import {
  type DetectionEvent,
  CaptchaChallenge,
  DetectionType,
  AdminActionType,
  VerificationEvent,
} from '../../repositories/types';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import type { NotificationDependencies } from './dependencies';
import { NotificationPreparationError, type ObservedDetectionMetadata } from './contracts';
import {
  getModerationNotificationChannel,
  getStoredNotificationChannel,
  findRecentObservedDetectionNotification,
  getObservedActionKind,
} from './channels';

/**
 * Creates or updates a notification about a suspicious user
 * @param member The suspicious guild member
 * @param detectionResult The detection result
 * @param existingMessageId Optional ID of an existing message to update
 * @param sourceMessage Optional message that triggered the detection
 * @returns Promise resolving to the sent/updated message or null if failed
 */
export async function upsertSuspiciousUserNotification(
  deps: NotificationDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  verificationEvent: VerificationEvent,
  sourceMessage?: Message,
  captchaChallenge?: CaptchaChallenge | null
): Promise<Message | null> {
  const serverConfig = await deps.configService.getServerConfig(member.guild.id).catch(() => {
    throw new NotificationPreparationError('notification_config');
  });
  const responseSettings = getDetectionResponseSettings(serverConfig.settings);
  const notificationChannel = await getModerationNotificationChannel(
    deps,
    member.guild.id,
    responseSettings
  );
  if (!notificationChannel) {
    console.error('No moderation notification channel configured');
    return null;
  }

  const detectionEvents = await deps.detectionEventsRepository
    .findByServerAndUser(member.guild.id, member.id)
    .catch(() => {
      throw new NotificationPreparationError('notification_history');
    });
  try {
    const embed = deps.presentationBuilder.createSuspiciousUserEmbed(
      member,
      detectionResult,
      verificationEvent,
      detectionEvents,
      sourceMessage,
      captchaChallenge
    );
    deps.presentationBuilder.upsertAccountQuarantinePresentation(embed, verificationEvent);
    const actionRows = deps.presentationBuilder.createAdminNotificationActionRows(member.id, {
      guildId: member.guild.id,
      verificationEventId: verificationEvent.id,
      verificationStatus: verificationEvent.status,
      caseKind: verificationEvent.case_kind,
      caseMembershipState: deps.presentationBuilder.getCaseMembershipState(verificationEvent),
      caseAttentionState: verificationEvent.attention_state,
      includeBanAction: responseSettings.moderatorBanActionEnabled,
    });

    // If we have an existing message, update it, otherwise create new
    if (verificationEvent.notification_message_id) {
      const existingChannel = await getStoredNotificationChannel(
        deps,
        member.guild.id,
        verificationEvent.notification_channel_id,
        notificationChannel
      );
      const existingMessage = await existingChannel.messages
        .fetch(verificationEvent.notification_message_id)
        .catch(() => null);
      if (existingMessage) {
        return await existingMessage.edit({
          allowedMentions: { parse: [] },
          embeds: [embed],
          components: actionRows,
        });
      }
    }

    // Create a new message
    const notificationRoleIds = deps.presentationBuilder.getCaseNotificationRoleIds(serverConfig);
    return await notificationChannel.send({
      content: deps.presentationBuilder.formatRoleMentions(notificationRoleIds),
      allowedMentions: deps.presentationBuilder.createAdminAllowedMentions(notificationRoleIds),
      embeds: [embed],
      components: actionRows,
    });
  } catch (error) {
    console.error('Failed to upsert suspicious user notification:', error);
    return null;
  }
}

function observedActionRows(
  deps: NotificationDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  detectionEvents: DetectionEvent[],
  responseSettings: ReturnType<typeof getDetectionResponseSettings>
): ActionRowBuilder<ButtonBuilder>[] {
  const actionDetectionEventId = detectionResult.detectionEventId ?? detectionEvents[0]?.id;
  const response = readAutomaticModerationResponse(
    detectionEvents.find((event) => event.id === actionDetectionEventId)?.metadata
  );
  const components =
    actionDetectionEventId &&
    (!response ||
      (response.action !== 'kick' && response.caseId === null && response.attention !== 'resolved'))
      ? deps.presentationBuilder.createObservedActionRows(
          member.id,
          actionDetectionEventId,
          member.guild.id,
          {
            includeBanAction: responseSettings.moderatorBanActionEnabled,
            closeResponse: Boolean(response),
            kind: detectionResult.triggerSource === DetectionType.USER_REPORT ? 'report' : 'alert',
          }
        )
      : actionDetectionEventId && response?.caseId === null && response.attention !== 'resolved'
        ? [
            deps.presentationBuilder.createAutomaticResponseCloseRow(
              member.id,
              actionDetectionEventId
            ),
          ]
        : [];
  return components;
}

async function findActionTarget(
  deps: NotificationDependencies,
  detectionEventId: string
): Promise<{
  detectionEvent: DetectionEvent;
  serverId: string;
  messageId: string;
  channelId: string | undefined;
} | null> {
  const detectionEvent = await deps.detectionEventsRepository.findById(detectionEventId);
  if (!detectionEvent?.server_id) {
    return null;
  }

  const metadata = metadataToRecord(detectionEvent.metadata) as ObservedDetectionMetadata;
  if (!metadata.observed_notification_message_id) {
    return null;
  }
  return {
    detectionEvent,
    serverId: detectionEvent.server_id,
    messageId: metadata.observed_notification_message_id,
    channelId: metadata.observed_notification_channel_id,
  };
}

export async function upsertObservedDetectionNotification(
  deps: NotificationDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): Promise<Message | null> {
  try {
    const serverConfig = await deps.configService.getServerConfig(member.guild.id);
    const responseSettings = getDetectionResponseSettings(serverConfig.settings);
    const notificationChannel = await getModerationNotificationChannel(
      deps,
      member.guild.id,
      responseSettings
    );
    if (!notificationChannel) {
      console.error('No observed detection notification channel configured');
      return null;
    }

    const detectionEvents = await deps.detectionEventsRepository.findByServerAndUser(
      member.guild.id,
      member.id
    );

    const currentEvent = detectionEvents.find(
      (event) => event.id === detectionResult.detectionEventId
    );
    const reviewOnly = !!currentEvent && isAdvertisingReview(currentEvent);
    const existingNotification = findRecentObservedDetectionNotification(
      detectionEvents.filter((event) => isAdvertisingReview(event) === reviewOnly),
      responseSettings.observedNotificationWindowMinutes
    );
    const embed = deps.presentationBuilder.createObservedDetectionEmbed(
      member,
      detectionResult,
      detectionEvents,
      sourceMessage
    );
    const components = observedActionRows(
      deps,
      member,
      detectionResult,
      detectionEvents,
      responseSettings
    );
    let notificationMessage: Message | null = null;
    if (existingNotification?.observed_notification_message_id) {
      const existingMessage = await notificationChannel.messages
        .fetch(existingNotification.observed_notification_message_id)
        .catch(() => null);
      if (existingMessage) {
        notificationMessage = await existingMessage.edit({
          allowedMentions: deps.presentationBuilder.createAdminAllowedMentions(),
          embeds: [embed],
          components,
        });
      }
    }

    if (!notificationMessage) {
      const notificationRoleIds = deps.presentationBuilder.getCaseNotificationRoleIds(serverConfig);
      notificationMessage = await notificationChannel.send({
        content: deps.presentationBuilder.formatRoleMentions(notificationRoleIds),
        allowedMentions: deps.presentationBuilder.createAdminAllowedMentions(notificationRoleIds),
        embeds: [embed],
        components,
      });
    }

    if (detectionResult.detectionEventId) {
      await deps.detectionEventsRepository.patchMetadata(detectionResult.detectionEventId, {
        observed_notification_channel_id: notificationMessage.channelId,
        observed_notification_message_id: notificationMessage.id,
        observed_notification_last_notified_at: new Date().toISOString(),
      });
    }

    return notificationMessage;
  } catch (error) {
    console.error('Failed to upsert observed detection notification:', error);
    return null;
  }
}

export async function markObservedDetectionActionTaken(
  deps: NotificationDependencies,
  detectionEventId: string,
  actionDescription: string,
  admin: User,
  actionType?: AdminActionType
): Promise<boolean> {
  try {
    const target = await findActionTarget(deps, detectionEventId);
    if (!target) return false;
    const { detectionEvent, serverId, messageId, channelId } = target;
    const notificationChannel = await deps.getExistingNotificationChannel(serverId, channelId);
    const serverConfig = await deps.configService.getServerConfig(serverId).catch(() => null);
    const responseSettings = getDetectionResponseSettings(serverConfig?.settings ?? {});
    if (!notificationChannel) {
      return false;
    }

    const message = await notificationChannel.messages.fetch(messageId);
    if (!message.embeds.length) {
      await message.edit({ allowedMentions: { parse: [] }, components: [] });
      return false;
    }

    const updatedEmbed = EmbedBuilder.from(message.embeds[0]);
    const timestamp = Math.floor(Date.now() / 1000);
    deps.presentationBuilder.addObservedActionTakenField(
      updatedEmbed,
      actionDescription,
      admin.id,
      timestamp,
      actionType
    );

    const components = deps.presentationBuilder.createObservedActionRows(
      detectionEvent.user_id,
      detectionEvent.id,
      serverId,
      {
        includeBanAction: responseSettings.moderatorBanActionEnabled,
        actioned: true,
        kind: getObservedActionKind(detectionEvent),
      }
    );

    await message.edit({
      allowedMentions: { parse: [] },
      embeds: [updatedEmbed],
      components,
    });
    return true;
  } catch (error) {
    // A deleted presentation needs no further update; ambiguous failures stay retryable.
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 10008 || error.code === 10003)
    )
      return true;
    console.error('Failed to mark observed detection action:', error);
    return false;
  }
}

export async function restoreObservedDetectionActions(
  deps: NotificationDependencies,
  detectionEventId: string,
  actionDescription: string,
  admin: User
): Promise<boolean> {
  try {
    const target = await findActionTarget(deps, detectionEventId);
    if (!target) return false;
    const { detectionEvent, serverId, messageId, channelId } = target;
    const serverConfig = await deps.configService.getServerConfig(serverId);
    const responseSettings = getDetectionResponseSettings(serverConfig.settings);
    const fallbackChannel = await getModerationNotificationChannel(
      deps,
      serverId,
      responseSettings
    );
    const notificationChannel = fallbackChannel
      ? await getStoredNotificationChannel(deps, serverId, channelId, fallbackChannel)
      : null;
    if (!notificationChannel) {
      return false;
    }

    const message = await notificationChannel.messages.fetch(messageId).catch(() => null);
    if (!message) {
      return false;
    }

    const components = deps.presentationBuilder.createObservedActionRows(
      detectionEvent.user_id,
      detectionEvent.id,
      serverId,
      {
        includeBanAction: responseSettings.moderatorBanActionEnabled,
        kind: getObservedActionKind(detectionEvent),
      }
    );
    if (!message.embeds.length) {
      await message.edit({ allowedMentions: { parse: [] }, components });
      return true;
    }

    const updatedEmbed = EmbedBuilder.from(message.embeds[0]);
    const timestamp = Math.floor(Date.now() / 1000);
    deps.presentationBuilder.addObservedActionRevertedField(
      updatedEmbed,
      actionDescription,
      admin.id,
      timestamp
    );

    await message.edit({
      allowedMentions: { parse: [] },
      embeds: [updatedEmbed],
      components,
    });
    return true;
  } catch (error) {
    console.error('Failed to restore observed detection actions:', error);
    return false;
  }
}
