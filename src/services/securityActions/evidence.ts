import { withObservation, recordObservation } from '../../observability/langfuse';
import { ProfileAssetSnapshot } from '../ModerationEvidenceService';
import { GuildMember, Message, ThreadChannel, escapeMarkdown } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import {
  DetectionEvent,
  DetectionType,
  MessageContext,
  VerificationEvent,
} from '../../repositories/types';
import type { ProfileImageDescription } from '../GPTService';
import { getVerificationActionFailures } from '../../utils/verificationActionFailures';
import type { SecurityActionDependencies } from './dependencies';
import type { MessageReportContext } from './contracts';
import { recordVerificationActionFailure } from './actionFailures';

const EVIDENCE_BUNDLE_MESSAGE_LIMIT = 1900;

const EVIDENCE_BUNDLE_RECENT_MESSAGE_LIMIT = 10;

const EVIDENCE_BUNDLE_DETECTION_HISTORY_LIMIT = 8;

export async function tryCreatePrivateEvidenceThread(
  deps: SecurityActionDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  detectionResult: DetectionResult,
  notificationMessage: Message,
  sourceMessage?: Message,
  reportedMessage?: MessageReportContext
): Promise<VerificationEvent> {
  const existingThreadId = verificationEvent.private_evidence_thread_id;
  const hadEvidenceThreadFailure = getVerificationActionFailures(verificationEvent.metadata).some(
    (failure) => failure.action === 'private_evidence_thread'
  );
  try {
    const thread = await deps.threadManager.createPrivateEvidenceThread(
      member,
      verificationEvent,
      detectionResult,
      notificationMessage,
      sourceMessage,
      ...(reportedMessage ? [reportedMessage] : [])
    );
    if (!thread) {
      throw new Error(`Failed to create admin evidence thread for ${member.user.tag}`);
    }
    if (reportedMessage && thread.id === existingThreadId) return verificationEvent;
    const withEvidence = await sendCaseEvidenceBundle(
      deps,
      thread,
      member,
      verificationEvent,
      detectionResult
    );
    if (!reportedMessage || !hadEvidenceThreadFailure) return withEvidence;
    const actionFailures = getVerificationActionFailures(withEvidence.metadata).filter(
      (failure) => failure.action !== 'private_evidence_thread'
    );
    return (
      (await deps.verificationEventRepository.patchMetadata(
        withEvidence.id,
        { action_failures: actionFailures },
        { expectedRepairState: withEvidence.metadata }
      )) ??
      (await deps.verificationEventRepository.findById(withEvidence.id)) ??
      withEvidence
    );
  } catch (error) {
    if (reportedMessage) {
      recordObservation('tool', {
        metadata: { report_evidence_delivery: 'thread_setup_failed' },
      });
      console.warn('Could not set up the admin evidence thread for a report.');
      return verificationEvent;
    }
    return recordVerificationActionFailure(
      deps,
      verificationEvent,
      'private_evidence_thread',
      error
    );
  }
}

export async function sendCaseEvidenceBundle(
  deps: SecurityActionDependencies,
  thread: ThreadChannel,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  detectionResult: DetectionResult
): Promise<VerificationEvent> {
  return withObservation(
    'case-evidence',
    'chain',
    async (): Promise<VerificationEvent> => {
      try {
        const snapshot = await deps.evidenceService.capture({
          guildId: member.guild.id,
          userId: member.id,
          member,
          describeImages: true,
        });
        const profileAssets = snapshot.profile_assets ?? { captured_at: snapshot.captured_at };
        const detectionEvents = snapshot.detection_history;
        const recentMessages = snapshot.recent_messages;
        const profileImageDescription = snapshot.profile_image_description;
        const metadata = {
          profile_assets: profileAssets,
          profile_image_description: profileImageDescription
            ? serializeProfileImageDescription(profileImageDescription)
            : null,
          evidence_bundle: {
            posted_at: new Date().toISOString(),
            recent_message_count: recentMessages.length,
            detection_history_count: detectionEvents.length,
          },
        };
        const updatedEvent = await deps.verificationEventRepository.patchMetadata(
          verificationEvent.id,
          metadata
        );
        const bundle = formatCaseEvidenceBundle(
          member,
          verificationEvent,
          detectionResult,
          profileAssets,
          profileImageDescription,
          detectionEvents,
          recentMessages
        );
        await thread.send({
          content: bundle,
          allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
        });

        recordObservation('chain', {
          output: { evidence_delivered: true },
          metadata: { case_id: verificationEvent.id },
        });
        return updatedEvent ?? verificationEvent;
      } catch (error) {
        recordObservation('chain', {
          level: 'WARNING',
          statusMessage: 'evidence_delivery_failed',
          metadata: { evidence_delivered: false },
        });
        console.warn(
          `Failed to post evidence bundle for verification event ${verificationEvent.id}; continuing case flow:`,
          error
        );
        return verificationEvent;
      }
    },
    { metadata: { case_id: verificationEvent.id } },
    undefined
  );
}

function serializeProfileImageDescription(
  description: ProfileImageDescription
): Record<string, unknown> {
  return {
    summary: description.summary,
    analyzed_image_count: description.analyzedImageCount,
    model: description.model,
    prompt_version: description.promptVersion,
    is_fallback: description.isFallback,
  };
}

function formatCaseEvidenceBundle(
  member: GuildMember,
  verificationEvent: VerificationEvent,
  detectionResult: DetectionResult,
  profileAssets: ProfileAssetSnapshot,
  profileImageDescription: ProfileImageDescription | null,
  detectionEvents: DetectionEvent[],
  recentMessages: MessageContext[]
): string {
  const visibleAvatarHash = profileAssets.guild_avatar_hash ?? profileAssets.avatar_hash;
  const lines = [
    'Case evidence snapshot',
    `User: <@${member.id}> (${member.id})`,
    `Case: ${verificationEvent.id}`,
    `Trigger: ${formatDetectionTypeLabel(detectionResult.triggerSource)} (${detectionResult.confidence.toFixed(2)})`,
    detectionResult.reasons.length > 0
      ? `Reasons: ${detectionResult.reasons.slice(0, 3).join('; ')}`
      : null,
    '',
    'Profile assets:',
    `- Avatar: ${profileAssets.avatar_is_default ? 'default' : 'custom'}${visibleAvatarHash ? `; hash ${visibleAvatarHash}` : ''}`,
    profileAssets.avatar_byte_sha256
      ? `- Avatar SHA-256: ${profileAssets.avatar_byte_sha256}`
      : null,
    profileAssets.banner_hash ? `- Banner hash: ${profileAssets.banner_hash}` : null,
    profileAssets.banner_byte_sha256
      ? `- Banner SHA-256: ${profileAssets.banner_byte_sha256}`
      : null,
    profileAssets.avatar_decoration_url ? '- Avatar decoration: present' : null,
    profileAssets.accent_color ? `- Accent color: ${profileAssets.accent_color}` : null,
    profileAssets.avatar_url ? `- Avatar URL: ${profileAssets.avatar_url}` : null,
    profileAssets.guild_avatar_url && profileAssets.guild_avatar_url !== profileAssets.avatar_url
      ? `- Server avatar URL: ${profileAssets.guild_avatar_url}`
      : null,
    profileAssets.banner_url ? `- Banner URL: ${profileAssets.banner_url}` : null,
    '',
    ...formatProfileImageDescription(profileImageDescription),
    '',
    ...formatRecentMessages(recentMessages, member.guild.id),
    '',
    ...formatEvidenceDetectionHistory(detectionEvents, member.guild.id),
  ].filter((line): line is string => line !== null);

  return enforceEvidenceBundleLimit(lines.join('\n'));
}

function formatProfileImageDescription(description: ProfileImageDescription | null): string[] {
  if (!description) {
    return ['Profile image description: unavailable.'];
  }

  return [`Profile image description: ${escapeMarkdown(description.summary)}`];
}

function formatRecentMessages(messages: MessageContext[], guildId: string): string[] {
  if (messages.length === 0) {
    return ['Stored message context: none available.'];
  }

  return [
    `Stored message context (${messages.length} recent):`,
    ...messages.slice(-EVIDENCE_BUNDLE_RECENT_MESSAGE_LIMIT).map((message) => {
      const link = message.channel_id
        ? `https://discord.com/channels/${guildId}/${message.channel_id}/${message.message_id}`
        : null;
      const preview = truncateEvidenceText(message.content_preview, 180);
      return `- ${message.created_at.toISOString()}: ${preview}${link ? ` (${link})` : ''}`;
    }),
  ];
}

function formatEvidenceDetectionHistory(events: DetectionEvent[], guildId: string): string[] {
  if (events.length === 0) {
    return ['Detection history: none recorded.'];
  }

  const sortedEvents = [...events].sort(
    (left, right) => new Date(right.detected_at).getTime() - new Date(left.detected_at).getTime()
  );
  const lines = [
    `Detection history (${sortedEvents.length} total, ${Math.min(sortedEvents.length, EVIDENCE_BUNDLE_DETECTION_HISTORY_LIMIT)} shown):`,
    ...sortedEvents.slice(0, EVIDENCE_BUNDLE_DETECTION_HISTORY_LIMIT).map((event) => {
      const link =
        event.channel_id && event.message_id
          ? ` https://discord.com/channels/${guildId}/${event.channel_id}/${event.message_id}`
          : '';
      return `- ${new Date(event.detected_at).toISOString()}: ${formatDetectionTypeLabel(event.detection_type)} (${event.confidence.toFixed(2)})${link}`;
    }),
  ];
  return lines;
}

function truncateEvidenceText(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 3)}...`;
}

function enforceEvidenceBundleLimit(content: string): string {
  if (content.length <= EVIDENCE_BUNDLE_MESSAGE_LIMIT) {
    return content;
  }

  return `${content.slice(0, EVIDENCE_BUNDLE_MESSAGE_LIMIT - 58)}\n[Evidence snapshot truncated to fit Discord message limits.]`;
}

function formatDetectionTypeLabel(type: DetectionType): string {
  return type.replace(/_/g, ' ');
}

export async function ensurePrivateEvidenceThread(
  deps: SecurityActionDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  detectionResult: DetectionResult,
  notificationMessage: Message,
  sourceMessage?: Message
): Promise<VerificationEvent> {
  if (verificationEvent.private_evidence_thread_id) {
    return verificationEvent;
  }

  return tryCreatePrivateEvidenceThread(
    deps,
    member,
    verificationEvent,
    detectionResult,
    notificationMessage,
    sourceMessage
  );
}
