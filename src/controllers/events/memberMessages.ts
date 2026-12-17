import { withObservation } from '../../observability/langfuse';
import { hashIdentifier } from '../../observability/hash';
import { Message, type GuildMember } from 'discord.js';
import {
  DetectionResult,
  type DetectionMessageOptions,
} from '../../services/DetectionOrchestrator';
import { globalConfig } from '../../config/GlobalConfig';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import { REPORT_INTAKE_THREAD_NAME_PREFIX } from '../../services/ThreadManager';
import { messageAttachmentsToReportMetadata } from '../../utils/reportAttachments';
import {
  findMessageWatchlistMatch,
  type MessageDeletionSettings,
  getMessageDeletionSettings,
} from '../../utils/messageDeletionSettings';
import { MESSAGE_CONTEXT_USER_LIMIT } from '../../repositories/MessageContextRepository';
import { getReportIntakeSettings } from '../../utils/reportIntakeSettings';
import type { EventDependencies } from './dependencies';
import {
  PENDING_MESSAGE_SENDER_LIMIT,
  rememberRecentMessage,
  getRecentUserMessages,
  getCachedChannelContext,
  getGptMessageCheckCount,
  captureForcedGptMessageAnalytics,
} from './messageContext';
import { recordParkedQuarantineBreach } from './quarantine';
import { ensureConfigInitialized, warmServerConfigCache } from './lifecycle';
import { getGlobalMessageWatchlistEntries, createWatchlistDetectionResult } from './watchlist';
import {
  hasAutomaticDetectionExemptPermissions,
  extractUserProfileData,
  handleAutomaticDetection,
} from './detection';
import type { Server } from '../../repositories/types';

async function handleReportThread(
  deps: EventDependencies,
  message: Message,
  guildId: string
): Promise<boolean> {
  try {
    const reportIntakeHandled = await deps.reportIntakeService?.handleThreadMessage(message);
    if (reportIntakeHandled) {
      const config = await deps.configService.getServerConfig(guildId);
      // Staged evidence is already durable; its worker owns scheduling and recovery.
      if (!getReportIntakeSettings(config.settings).stagedEnabled) {
        deps.reportIntakeAgentService?.scheduleAnalysisForThreadMessage(message);
      }
      void rememberRecentMessage(deps, message);
      return true;
    }
  } catch (error) {
    console.error('Error handling report intake thread message:', error);
    if (isLikelyReportIntakeThread(message)) {
      void rememberRecentMessage(deps, message);
      return true;
    }
  }
  return false;
}

async function watchlistSettings(
  deps: EventDependencies,
  serverConfig: Server
): Promise<MessageDeletionSettings> {
  let messageDeletionSettings = getMessageDeletionSettings(serverConfig.settings);
  if (messageDeletionSettings.enabled && messageDeletionSettings.watchlistEnabled) {
    const globalMessageWatchlistEntries = await getGlobalMessageWatchlistEntries(deps);
    if (globalMessageWatchlistEntries.length > 0) {
      messageDeletionSettings = getMessageDeletionSettings(
        serverConfig.settings,
        globalMessageWatchlistEntries
      );
    }
  }
  return messageDeletionSettings;
}

function automaticMessagePolicy(
  serverConfig: Server,
  responseSettings: ReturnType<typeof getDetectionResponseSettings>
): { actionThreshold: number; watchlistMatchOpensCase: boolean } {
  const actionThreshold =
    serverConfig.settings.min_confidence_threshold ??
    globalConfig.getSettings().defaultServerSettings.minConfidenceThreshold;
  const watchlistMatchOpensCase = responseSettings.mode === 'restrict' && 100 >= actionThreshold;
  return { actionThreshold, watchlistMatchOpensCase };
}

function countOutstandingMessages(
  earlier: readonly string[] | null,
  history: Awaited<ReturnType<typeof getRecentUserMessages>>
): number {
  // Reserve each first-message slot once, even across concurrent scans.
  return (
    earlier?.filter((id) => !history?.some((row) => row.message_id === id)).length ??
    MESSAGE_CONTEXT_USER_LIMIT
  );
}

function buildMessageOptions(
  deps: EventDependencies,
  message: Message,
  forceGpt: boolean,
  earlierPostPending: boolean,
  history: Awaited<ReturnType<typeof getRecentUserMessages>>,
  channel: ReturnType<typeof getCachedChannelContext>
): DetectionMessageOptions {
  return {
    ...(forceGpt ? { forceGpt: true } : {}),
    ...(deps.messageContextRepository && message.guildId
      ? {
          advertising: {
            message,
            history,
            channel,
            repository: deps.messageContextRepository,
            ...(earlierPostPending ? { earlierPostPending } : {}),
          },
        }
      : {}),
  };
}

async function respondToMessageDetection(
  deps: EventDependencies,
  member: GuildMember,
  message: Message,
  detectionResult: DetectionResult,
  responseSettings: ReturnType<typeof getDetectionResponseSettings>,
  actionThreshold: number,
  staffMatch: boolean
): Promise<void> {
  // A policy review never enters the case, role, deletion or auto-kick routes.
  if (detectionResult.advertising?.outcome === 'staff' && detectionResult.label === 'OK') {
    if (responseSettings.mode !== 'record_only') {
      await deps.securityActionService.observeSuspiciousMessage(member, detectionResult, message);
    }
    return;
  }

  // Source deletion never applies to staff/admin posters; the general exemption
  // setting only controls ordinary automatic detections.
  if (staffMatch) {
    const staffDetectionResult = {
      ...detectionResult,
      reasons: [
        ...detectionResult.reasons,
        'Poster has moderation or administration permissions; automatic deletion and restriction skipped.',
      ],
      messageAction: detectionResult.messageAction
        ? { ...detectionResult.messageAction, kind: 'review_only' as const }
        : undefined,
    };
    await deps.securityActionService.observeSuspiciousMessage(
      member,
      staffDetectionResult,
      message
    );
    return;
  }

  await handleAutomaticDetection(
    deps,
    member,
    detectionResult,
    responseSettings,
    actionThreshold,
    message
  );
}

export async function handleMessage(deps: EventDependencies, message: Message): Promise<void> {
  // Collect configured welcomes before excluding bot messages from moderation.
  if (message.author.bot) {
    try {
      await deps.welcomeCleanup?.collect(message);
    } catch (error) {
      console.warn('Welcome candidate collection failed:', error);
    }
    return;
  }
  if (!message.guild || !message.member) return;

  // A later provider result may arrive before the prior post is durable.
  // Track only overlapping messages, never their contents or a backlog of scans.
  const key = message.guild.id + ':' + message.author.id;
  if (!deps.messageContextRepository || !message.content.trim())
    return processMemberMessage(deps, message, []);
  const pending = deps.pendingMessageSenders.get(key) ?? new Set<string>();
  if (
    pending.size >= MESSAGE_CONTEXT_USER_LIMIT ||
    pending.has(message.id) ||
    (!pending.size && deps.pendingMessageSenders.size >= PENDING_MESSAGE_SENDER_LIMIT)
  )
    return processMemberMessage(deps, message, null);
  const earlier = [...pending];
  pending.add(message.id);
  deps.pendingMessageSenders.set(key, pending);
  try {
    await processMemberMessage(deps, message, earlier);
  } finally {
    pending.delete(message.id);
    if (!pending.size) deps.pendingMessageSenders.delete(key);
  }
}

async function processMemberMessage(
  deps: EventDependencies,
  message: Message,
  earlier: readonly string[] | null
): Promise<void> {
  if (!message.guild || !message.member) return;
  await recordParkedQuarantineBreach(deps, message);

  if (message.channel.isThread() && (await handleReportThread(deps, message, message.guild.id)))
    return;

  if (message.system) {
    return;
  }

  // Extract user data for detection
  const userId = message.author.id;
  const serverId = message.guild.id;
  const content = message.content;
  let advertising: DetectionResult['advertising'];

  try {
    // Ensure the config cache init attempt has completed before processing messages.
    // (Prevents applying global defaults while initialize() is still running.)
    await ensureConfigInitialized(deps);

    if (message.channel.isThread()) {
      const handled = await deps.verificationThreadAnalysisService.handleThreadMessage(message);
      if (handled) {
        return;
      }
    }

    // Warm the per-guild config cache in the background (no await) so hot-path heuristics
    // can consult the in-memory cache without blocking message handling.
    if (!deps.configService.getCachedServerConfig(serverId)) {
      warmServerConfigCache(deps, serverId);
    }

    const serverConfig = await deps.configService.getServerConfig(serverId);
    const responseSettings = getDetectionResponseSettings(serverConfig.settings, 'message');
    if (responseSettings.mode === 'off') {
      console.log(`Automatic detection is disabled for guild ${serverId}; skipping message scan.`);
      return;
    }

    const messageDeletionSettings = await watchlistSettings(deps, serverConfig);
    const messageAttachments = messageAttachmentsToReportMetadata(message);
    const watchlistMatch = findMessageWatchlistMatch(
      { content, attachments: messageAttachments },
      messageDeletionSettings
    );
    const hasExemptPermissions = hasAutomaticDetectionExemptPermissions(message.member);
    if (
      responseSettings.automaticDetectionExemptModerators &&
      hasExemptPermissions &&
      !watchlistMatch
    ) {
      return;
    }

    const member = message.member;
    return await withObservation(
      'message-moderation',
      'chain',
      async (): Promise<void> => {
        const history = await withObservation('collect-context', 'retriever', () =>
          getRecentUserMessages(deps, serverId, userId)
        );
        const recentMessages = history?.map((row) => row.content_preview) ?? [];
        const channel = getCachedChannelContext(message);
        const gptMessageCheckCount = getGptMessageCheckCount(serverConfig.settings);
        const outstanding = countOutstandingMessages(earlier, history);
        const earlierPostPending = outstanding > 0;
        const forceGpt =
          gptMessageCheckCount !== null &&
          recentMessages.length + outstanding < gptMessageCheckCount;
        const { actionThreshold, watchlistMatchOpensCase } = automaticMessagePolicy(
          serverConfig,
          responseSettings
        );

        // Get user profile data for detection context
        const profileData = extractUserProfileData(member, {
          recentMessages,
          channelContext: channel.map((item) => 'other_user: ' + item.content.trim()),
        });

        if (!responseSettings.automaticDetectionExemptModerators || !hasExemptPermissions) {
          deps.messageScamShadow.observe(serverId, message.id, content, profileData);
        }

        const options = buildMessageOptions(
          deps,
          message,
          forceGpt,
          earlierPostPending,
          history,
          channel
        );
        const detectionResult = watchlistMatch
          ? createWatchlistDetectionResult(
              content,
              watchlistMatch,
              messageDeletionSettings.sourceMessageDeletionEnabled &&
                !hasExemptPermissions &&
                watchlistMatchOpensCase
            )
          : await deps.detectionOrchestrator.detectMessage(
              serverId,
              userId,
              content,
              profileData,
              ...(forceGpt || options.advertising ? [options] : [])
            );
        advertising = detectionResult.advertising;

        if (forceGpt && !watchlistMatch) {
          captureForcedGptMessageAnalytics(
            deps,
            member,
            detectionResult,
            responseSettings,
            recentMessages.length,
            gptMessageCheckCount
          );
        }

        await respondToMessageDetection(
          deps,
          member,
          message,
          detectionResult,
          responseSettings,
          actionThreshold,
          Boolean(watchlistMatch && hasExemptPermissions)
        );
      },
      { metadata: { guild_hash: hashIdentifier(serverId), user_hash: hashIdentifier(userId) } },
      undefined
    );
  } catch (error) {
    console.error('Error detecting spam:', error);
    console.error(
      `Details: serverId=${serverId}, userId=${userId}, content length=${content.length}`
    );
    if (error instanceof Error) {
      console.error(`Error name: ${error.name}, message: ${error.message}, stack: ${error.stack}`);
    }
  } finally {
    await rememberRecentMessage(deps, message, advertising);
  }
}

function isLikelyReportIntakeThread(message: Message): boolean {
  if (!message.channel.isThread()) {
    return false;
  }

  const channelName = (message.channel as { name?: unknown }).name;
  return (
    typeof channelName === 'string' && channelName.startsWith(REPORT_INTAKE_THREAD_NAME_PREFIX)
  );
}
