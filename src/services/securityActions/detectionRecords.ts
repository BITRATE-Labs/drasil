import { metadataToRecord } from '../../utils/metadataRecord';
import { GuildMember, Message } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import { DiscordMemberPendingStateUpdate } from '../../repositories/ServerMemberRepository';
import {
  DetectionEvent,
  DetectionType,
  ModerationOutcome,
  VerificationEvent,
} from '../../repositories/types';
import type { GPTProfileAnalysis } from '../GPTService';
import { withDetectionTestingMetadata } from '../../utils/detectionEventAccounting';
import {
  ProductAnalyticsIdentifiers,
  ProductAnalyticsProperties,
} from '../ProductAnalyticsService';
import { getConfidenceBucket } from '../../utils/analyticsHelpers';
import type { JevProfileAnalysis } from '../JevService';
import { IModerationQueueService } from '../ModerationQueueService';
import type { SecurityActionDependencies } from './dependencies';

export async function runModerationQueueTask(
  deps: SecurityActionDependencies,
  action: string,
  task: (moderationQueueService: IModerationQueueService) => Promise<void>
): Promise<void> {
  if (!deps.moderationQueueService) {
    return;
  }

  try {
    await task(deps.moderationQueueService);
  } catch (error) {
    console.warn(`Failed to ${action}:`, error);
  }
}

/**
 * Ensures all required entities exist in the database
 * This should be called at the start of handling any security action
 */
export async function ensureEntitiesExist(
  deps: SecurityActionDependencies,
  serverId: string,
  userId: string,
  username?: string,
  joinedAt?: string
): Promise<void> {
  try {
    // First, ensure the server exists
    await deps.serverRepository.getOrCreateServer(serverId);

    // Then, ensure the user exists
    await deps.userRepository.getOrCreateUser(userId, username);

    // Finally, ensure server_member record exists
    // Pass Date object directly, or undefined if null
    await deps.serverMemberRepository.getOrCreateMember(
      serverId,
      userId,
      joinedAt ? new Date(joinedAt) : undefined
    );
  } catch (error) {
    console.error('Failed to ensure entities exist:', error);
    throw error;
  }
}

export async function recordDiscordPendingMemberState(
  deps: SecurityActionDependencies,
  member: GuildMember,
  pending: boolean
): Promise<DiscordMemberPendingStateUpdate | null> {
  await ensureEntitiesExist(
    deps,
    member.guild.id,
    member.id,
    member.user.username,
    member.joinedAt?.toISOString()
  );

  return deps.serverMemberRepository.updateDiscordMemberPendingState(
    member.guild.id,
    member.id,
    pending
  );
}

/**
 * Record a detection event in the database
 *
 * @param serverId The Discord server ID
 * @param userId The Discord user ID
 * @param detectionResult The detection result
 * @param messageContent Optional message content that triggered the detection
 * @param messageId Optional message ID that triggered the detection
 * @param channelId Optional channel ID that triggered the detection
 * @returns The created DetectionEvent
 */
async function recordDetectionEvent(
  deps: SecurityActionDependencies,
  serverId: string,
  userId: string,
  detectionResult: DetectionResult,
  messageContent?: string,
  messageId?: string,
  channelId?: string
): Promise<DetectionEvent> {
  return deps.detectionEventsRepository.create({
    server_id: serverId,
    user_id: userId,
    detection_type: detectionResult.triggerSource,
    confidence: detectionResult.confidence,
    reasons: detectionResult.reasons,
    detected_at: new Date(),
    message_id: messageId,
    channel_id: channelId,
    metadata: withDetectionTestingMetadata(
      messageContent ? { content: messageContent } : undefined,
      'server'
    ),
  });
}

/**
 * Ensure a detection event exists and return its ID.
 * If the detection result already includes an ID, reuse it.
 */
export async function ensureDetectionEventId(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): Promise<string> {
  if (detectionResult.detectionEventId) {
    return detectionResult.detectionEventId;
  }

  const createdEvent = await recordDetectionEvent(
    deps,
    member.guild.id,
    member.id,
    detectionResult,
    sourceMessage?.content,
    sourceMessage?.id,
    sourceMessage?.channelId
  );

  detectionResult.detectionEventId = createdEvent.id;
  return createdEvent.id;
}

function readStoredProfileAnalysis(
  gpt: Record<string, unknown>,
  detectionEvent: DetectionEvent
): GPTProfileAnalysis | undefined {
  if ((gpt.result !== 'OK' && gpt.result !== 'SUSPICIOUS') || typeof gpt.summary !== 'string')
    return undefined;
  return {
    result: gpt.result,
    confidence: typeof gpt.confidence === 'number' ? gpt.confidence : 0,
    reasons: detectionEvent.reasons,
    reasonCodes: Array.isArray(gpt.reason_codes)
      ? gpt.reason_codes.filter((code): code is string => typeof code === 'string')
      : [],
    primarySignal:
      typeof gpt.primary_signal === 'string'
        ? (gpt.primary_signal as GPTProfileAnalysis['primarySignal'])
        : 'none',
    summary: gpt.summary,
    model: typeof gpt.model === 'string' ? gpt.model : '',
    promptVersion: typeof gpt.prompt_version === 'string' ? gpt.prompt_version : '',
    isFallback: gpt.is_fallback === true,
  };
}

export function createDetectionResultFromEvent(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent
): DetectionResult {
  const metadata = metadataToRecord(detectionEvent.metadata);
  const content = typeof metadata.content === 'string' ? metadata.content : undefined;
  const gpt = metadataToRecord(metadata.gpt);
  const jev = metadataToRecord(metadata.jev);
  const gptAnalysis = readStoredProfileAnalysis(gpt, detectionEvent);
  const jevAnalysis: JevProfileAnalysis | undefined =
    jev.result === 'OK' || jev.result === 'SUSPICIOUS' || jev.result === 'UNAVAILABLE'
      ? {
          result: jev.result,
          suspiciousProbability:
            typeof jev.suspicious_probability === 'number' ? jev.suspicious_probability : null,
          reasonCodes: Array.isArray(jev.reason_codes)
            ? jev.reason_codes.filter((code): code is string => typeof code === 'string')
            : [],
          model: typeof jev.model === 'string' ? jev.model : '',
        }
      : undefined;

  return {
    label: 'SUSPICIOUS',
    confidence: detectionEvent.confidence,
    reasons: detectionEvent.reasons,
    triggerSource: detectionEvent.detection_type,
    triggerContent: content ?? '',
    detectionEventId: detectionEvent.id,
    gptAnalysis,
    jevAnalysis,
    reportAiAnalysis: deps.reportAiAnalyzer.getAnalysisFromMetadata(metadata),
  };
}

export async function recordRejoinAfterKickDetection(
  deps: SecurityActionDependencies,
  member: GuildMember,
  priorKick: ModerationOutcome
): Promise<DetectionResult> {
  await ensureEntitiesExist(
    deps,
    member.guild.id,
    member.id,
    member.user.username,
    member.joinedAt?.toISOString()
  );

  const reasons = ['Previously kicked from this server; review required on rejoin.'];
  if (priorKick.reason?.trim()) {
    reasons.push(`Prior kick reason: ${priorKick.reason.trim()}`);
  }

  const detectionEvent = await deps.detectionEventsRepository.create({
    server_id: member.guild.id,
    user_id: member.id,
    detection_type: DetectionType.REJOIN_AFTER_KICK,
    confidence: 1.0,
    reasons,
    detected_at: new Date(),
    metadata: withDetectionTestingMetadata({
      rejoin_after_kick: true,
      prior_kick_outcome_id: priorKick.id,
      prior_kick_source: priorKick.source,
      prior_kick_actor_id: priorKick.actor_id,
      prior_kick_at: priorKick.occurred_at?.toISOString() ?? null,
    }),
  });

  return {
    label: 'SUSPICIOUS',
    confidence: detectionEvent.confidence,
    reasons: detectionEvent.reasons,
    triggerSource: DetectionType.REJOIN_AFTER_KICK,
    triggerContent: 'Rejoined after prior kick',
    detectionEventId: detectionEvent.id,
  };
}

export function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function captureMemberAnalytics(
  deps: SecurityActionDependencies,
  member: GuildMember,
  event: string,
  properties: ProductAnalyticsProperties = {},
  identifiers: ProductAnalyticsIdentifiers = {}
): void {
  void deps.productAnalyticsService.captureUserEvent(
    member.guild.id,
    member.id,
    event,
    properties,
    identifiers
  );
}

export function captureDetectionCaseAnalytics(
  deps: SecurityActionDependencies,
  member: GuildMember,
  event: string,
  detectionResult: DetectionResult,
  verificationEvent: VerificationEvent,
  properties: ProductAnalyticsProperties = {}
): void {
  captureMemberAnalytics(
    deps,
    member,
    event,
    {
      detection_type: detectionResult.triggerSource,
      confidence: detectionResult.confidence,
      confidence_bucket: getConfidenceBucket(detectionResult.confidence),
      restrict_user: properties.restrict_user,
      report_review_thread: properties.report_review_thread,
      active_case_existed: properties.active_case_existed,
    },
    {
      detectionEventId: detectionResult.detectionEventId,
      verificationEventId: verificationEvent.id,
    }
  );
}
