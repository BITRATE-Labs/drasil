import { Message, GuildMember } from 'discord.js';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import { DetectionResponseSettings } from '../../utils/detectionResponseSettings';
import { getConfidenceBucket } from '../../utils/analyticsHelpers';
import { type MessageContext, type ServerSettings } from '../../repositories/types';
import {
  MESSAGE_CONTEXT_PREVIEW_MAX_LENGTH,
  MESSAGE_CONTEXT_RETENTION_DAYS,
  MESSAGE_CONTEXT_USER_LIMIT,
} from '../../repositories/MessageContextRepository';
import type { EventDependencies } from './dependencies';

const CHANNEL_CONTEXT_MESSAGE_LIMIT = 5;

export const PENDING_MESSAGE_SENDER_LIMIT = 1024;

const MESSAGE_CONTEXT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

type CachedMessageChannel = Message['channel'] & {
  messages: {
    cache: {
      values(): Iterable<Message>;
    };
  };
};

export async function getRecentUserMessages(
  deps: EventDependencies,
  serverId: string,
  userId: string
): Promise<MessageContext[] | undefined> {
  if (!deps.messageContextRepository) return undefined;

  try {
    return await deps.messageContextRepository.findRecentByServerAndUser(
      serverId,
      userId,
      MESSAGE_CONTEXT_USER_LIMIT
    );
  } catch (error) {
    console.warn(
      `Failed to load persistent message context for user ${userId} in guild ${serverId}:`,
      error
    );
    return undefined;
  }
}

export function getGptMessageCheckCount(settings: ServerSettings): number | null {
  const configuredCount = settings.gpt_message_check_count;
  if (
    typeof configuredCount === 'number' &&
    Number.isFinite(configuredCount) &&
    configuredCount > 0
  ) {
    return Math.min(configuredCount, MESSAGE_CONTEXT_USER_LIMIT);
  }

  return null;
}

export function captureForcedGptMessageAnalytics(
  deps: EventDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  responseSettings: DetectionResponseSettings,
  recentMessageCount: number,
  gptMessageCheckCount: number
): void {
  void deps.productAnalyticsService.captureUserEvent(
    member.guild.id,
    member.id,
    'message detection forced gpt analyzed',
    {
      detection_type: detectionResult.triggerSource,
      detection_label: detectionResult.label,
      confidence: detectionResult.confidence,
      confidence_bucket: getConfidenceBucket(detectionResult.confidence),
      detection_response_mode: responseSettings.mode,
      gpt_force_reason: 'first_recent_messages',
      gpt_force_net_new:
        detectionResult.gptTriggerReasons?.length === 1 &&
        detectionResult.gptTriggerReasons[0] === 'first_recent_messages',
      gpt_trigger_reasons: detectionResult.gptTriggerReasons,
      recent_message_count: recentMessageCount,
      gpt_message_check_count: gptMessageCheckCount,
      gpt_used: detectionResult.gptAnalysis !== undefined,
      gpt_result: detectionResult.gptAnalysis?.result,
      gpt_confidence: detectionResult.gptAnalysis?.confidence,
      gpt_confidence_bucket: detectionResult.gptAnalysis
        ? getConfidenceBucket(detectionResult.gptAnalysis.confidence)
        : undefined,
      gpt_primary_signal: detectionResult.gptAnalysis?.primarySignal,
      gpt_reason_codes: detectionResult.gptAnalysis?.reasonCodes,
      gpt_is_fallback: detectionResult.gptAnalysis?.isFallback,
    },
    { detectionEventId: detectionResult.detectionEventId }
  );
}

export function rememberRecentMessage(
  deps: EventDependencies,
  message: Message,
  advertising?: DetectionResult['advertising']
): Promise<void> | undefined {
  if (!deps.messageContextRepository || !message.guild || message.author.bot) {
    return;
  }

  const content = message.content.trim();
  if (!content) {
    return;
  }

  const now = Date.now();
  const expiresAt = new Date(now + MESSAGE_CONTEXT_RETENTION_DAYS * 24 * 60 * 60 * 1000);

  const persisted = deps.messageContextRepository
    .recordMessage({
      serverId: message.guild.id,
      userId: message.author.id,
      messageId: message.id,
      channelId: message.channelId,
      contentPreview: content.slice(0, MESSAGE_CONTEXT_PREVIEW_MAX_LENGTH),
      contentFeatures: {
        ...extractMessageContextFeatures(message, content),
        ...(advertising ? { advertising } : {}),
      },
      createdAt: new Date(message.createdTimestamp || now),
      observedAt: new Date(now),
      expiresAt,
    })
    .catch((error) => {
      console.warn(
        `Failed to persist message context for ${message.author.id} in guild ${message.guild?.id}:`,
        error
      );
    });

  if (now - deps.state.lastMessageContextPruneAt >= MESSAGE_CONTEXT_PRUNE_INTERVAL_MS) {
    deps.state.lastMessageContextPruneAt = now;
    void deps.messageContextRepository.pruneExpired(new Date(now)).catch((error) => {
      console.warn('Failed to prune expired message context:', error);
    });
  }
  return persisted;
}

function extractMessageContextFeatures(message: Message, content: string): Record<string, unknown> {
  const urlMatches = content.match(/https?:\/\/\S+|www\.\S+/gi) ?? [];
  const mentionMatches = content.match(/<[@#&!?]*\d{17,20}>|@(everyone|here)\b/gi) ?? [];
  const attachmentCount = (message as { attachments?: { size: number } }).attachments?.size ?? 0;

  return {
    length: content.length,
    url_count: urlMatches.length,
    mention_count: mentionMatches.length,
    attachment_count: attachmentCount,
    has_discord_invite: /(?:discord\.gg|discord\.com\/invite)\//i.test(content),
    in_thread: message.channel.isThread(),
  };
}

export function getCachedChannelContext(message: Message): Message[] {
  try {
    const cachedMessages = (message.channel as CachedMessageChannel).messages.cache;

    return Array.from(cachedMessages.values())
      .filter(
        (contextMessage) =>
          contextMessage.id !== message.id &&
          contextMessage.createdTimestamp < message.createdTimestamp &&
          contextMessage.author.id !== message.author.id &&
          !contextMessage.author.bot &&
          contextMessage.content.trim()
      )
      .sort((a, b) => b.createdTimestamp - a.createdTimestamp)
      .slice(0, CHANNEL_CONTEXT_MESSAGE_LIMIT)
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  } catch {
    return [];
  }
}
