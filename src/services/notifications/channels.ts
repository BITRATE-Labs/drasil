import { metadataToRecord } from '../../utils/metadataRecord';
import { readAutomaticModerationResponse } from '@drasil/application';
import { Message, ChannelType, TextChannel } from 'discord.js';
import { DetectionEvent, DetectionType, VerificationEvent } from '../../repositories/types';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import type { ObservedDetectionMetadata } from './contracts';
import type { NotificationDependencies } from './dependencies';

export function getObservedActionKind(detectionEvent: DetectionEvent): 'alert' | 'report' {
  return detectionEvent.detection_type === DetectionType.USER_REPORT ? 'report' : 'alert';
}

export function findRecentObservedDetectionNotification(
  detectionEvents: DetectionEvent[],
  windowMinutes: number
): ObservedDetectionMetadata | null {
  const cutoff = Date.now() - windowMinutes * 60 * 1000;
  const actionedMessageIds = new Set(
    detectionEvents
      .map((event) => metadataToRecord(event.metadata) as ObservedDetectionMetadata)
      .filter((metadata) => {
        const response = readAutomaticModerationResponse(metadata);
        return metadata.observed_action || response?.attention === 'resolved' || response?.caseId;
      })
      .map((metadata) => metadata.observed_notification_message_id)
      .filter((messageId): messageId is string => typeof messageId === 'string')
  );

  for (const event of detectionEvents) {
    const metadata = metadataToRecord(event.metadata) as ObservedDetectionMetadata;
    if (!metadata.observed_notification_message_id) {
      continue;
    }
    if (actionedMessageIds.has(metadata.observed_notification_message_id)) {
      continue;
    }

    const lastNotifiedAt = metadata.observed_notification_last_notified_at
      ? new Date(metadata.observed_notification_last_notified_at).getTime()
      : 0;
    if (lastNotifiedAt >= cutoff) {
      return metadata;
    }
  }

  return null;
}

export async function getModerationNotificationChannel(
  deps: NotificationDependencies,
  guildId: string,
  responseSettings: ReturnType<typeof getDetectionResponseSettings>
): Promise<TextChannel | null> {
  if (responseSettings.observedNotificationChannelId) {
    const channel = await deps.client.channels
      .fetch(responseSettings.observedNotificationChannelId)
      .catch(() => null);
    return channel && channel.type === ChannelType.GuildText && channel.guildId === guildId
      ? channel
      : null;
  }

  return (await deps.configService.getAdminChannel(guildId)) ?? null;
}

export async function getStoredNotificationChannel(
  deps: NotificationDependencies,
  guildId: string,
  channelId: string | null | undefined,
  fallbackChannel: TextChannel
): Promise<TextChannel> {
  if (!channelId || channelId === fallbackChannel.id) {
    return fallbackChannel;
  }

  const channel = await deps.client.channels.fetch(channelId).catch(() => null);
  return channel && channel.type === ChannelType.GuildText && channel.guildId === guildId
    ? channel
    : fallbackChannel;
}

export async function getExistingNotificationChannel(
  deps: NotificationDependencies,
  guildId: string,
  storedChannelId?: string | null
): Promise<TextChannel | null> {
  // Existing message identity must not migrate to a configured fallback channel.
  let channel;
  if (storedChannelId) channel = await deps.client.channels.fetch(storedChannelId);
  else {
    const config = await deps.configService.getServerConfig(guildId);
    const settings = getDetectionResponseSettings(config.settings);
    channel = settings.observedNotificationChannelId
      ? await deps.client.channels.fetch(settings.observedNotificationChannelId)
      : await deps.configService.getAdminChannel(guildId);
  }
  return channel && channel.type === ChannelType.GuildText && channel.guildId === guildId
    ? channel
    : null;
}

export async function getMessageForVerificationEvent(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent
): Promise<Message> {
  if (!verificationEvent.notification_message_id) {
    throw new Error('No notification message ID found for verification event');
  }

  const notificationChannel = await deps.getExistingNotificationChannel(
    verificationEvent.server_id,
    verificationEvent.notification_channel_id
  );
  if (!notificationChannel)
    throw new Error('No moderation notification channel found for verification event');

  return await notificationChannel.messages.fetch(verificationEvent.notification_message_id);
}
