import { Message, MessageEditOptions } from 'discord.js';
import { ModerationQueueItem } from '../../repositories/types';
import { getModerationQueueSettings } from '../../utils/moderationQueueSettings';
import type { QueueDependencies } from './dependencies';
import type { QueueTextChannel, QueueMessagePayload } from './contracts';

export async function sendOrEditQueueMessage(
  deps: QueueDependencies,
  item: ModerationQueueItem,
  queueChannel: QueueTextChannel,
  payload: QueueMessagePayload
): Promise<Message | null> {
  const editPayload: MessageEditOptions = {
    content: payload.content,
    allowedMentions: payload.allowedMentions,
    embeds: payload.embeds,
    components: payload.components,
  };

  if (item.queue_channel_id && item.queue_message_id) {
    if (item.queue_channel_id !== queueChannel.id) {
      await deps.actions.deleteQueueMessage(item);
    } else {
      const existingMessage = await queueChannel.messages
        .fetch(item.queue_message_id)
        .catch(() => null);
      if (existingMessage) {
        try {
          return await existingMessage.edit(editPayload);
        } catch (error) {
          console.warn(`Failed to edit live moderation queue item ${item.id}:`, error);
          return null;
        }
      }
    }
  }

  try {
    return await queueChannel.send({
      content: payload.content,
      allowedMentions: payload.allowedMentions,
      embeds: payload.embeds,
      components: payload.components,
    });
  } catch (error) {
    console.warn(`Failed to send live moderation queue item ${item.id}:`, error);
    return null;
  }
}

export async function deleteQueueMessage(
  deps: QueueDependencies,
  item: Pick<ModerationQueueItem, 'id' | 'queue_channel_id' | 'queue_message_id'>
): Promise<boolean> {
  if (!item.queue_channel_id || !item.queue_message_id) {
    return true;
  }

  let channel: QueueTextChannel | null;
  try {
    const fetchedChannel = await deps.client.channels.fetch(item.queue_channel_id);
    channel =
      fetchedChannel && 'send' in fetchedChannel && 'messages' in fetchedChannel
        ? (fetchedChannel as unknown as QueueTextChannel)
        : null;
  } catch (error) {
    if (isUnknownDiscordResource(error)) {
      return true;
    }
    console.warn(`Failed to fetch live moderation queue channel for item ${item.id}:`, error);
    return false;
  }
  if (!channel) {
    return true;
  }

  let message: Message;
  try {
    message = await channel.messages.fetch(item.queue_message_id);
  } catch (error) {
    if (isUnknownDiscordResource(error)) {
      return true;
    }
    console.warn(`Failed to fetch live moderation queue message for item ${item.id}:`, error);
    return false;
  }

  return deleteDiscordMessage(message, `queue item ${item.id}`);
}

async function deleteDiscordMessage(message: Message, subject: string): Promise<boolean> {
  try {
    await message.delete();
    return true;
  } catch (error) {
    if (isUnknownDiscordResource(error)) {
      return true;
    }
    console.warn(`Failed to delete live moderation queue message for ${subject}:`, error);
    return false;
  }
}

export function isUnknownDiscordResource(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 10003 || code === 10008;
}

export async function getQueueChannel(
  deps: QueueDependencies,
  settings: Parameters<typeof getModerationQueueSettings>[0]
): Promise<QueueTextChannel | null> {
  const queueChannelId = getModerationQueueSettings(settings).channelId;
  if (!queueChannelId) {
    return null;
  }

  return getTextChannel(deps, queueChannelId);
}

async function getTextChannel(
  deps: QueueDependencies,
  channelId: string
): Promise<QueueTextChannel | null> {
  const channel = await deps.client.channels.fetch(channelId).catch(() => null);
  if (!channel || !('send' in channel) || !('messages' in channel)) {
    return null;
  }

  return channel as unknown as QueueTextChannel;
}
