import { metadataToRecord } from '../../utils/metadataRecord';
import { GuildMember, User } from 'discord.js';
import { DetectionEvent, VerificationEvent } from '../../repositories/types';
import type { SecurityActionDependencies } from './dependencies';

export function buildUserSnapshot(member: GuildMember): Record<string, string> {
  const user = member.user as User & { globalName?: string | null };
  const snapshot: Record<string, string> = {
    id: user.id,
    tag: user.tag,
    username: user.username,
    captured_at: new Date().toISOString(),
  };

  if (member.displayName) {
    snapshot.display_name = member.displayName;
  }
  if (user.globalName) {
    snapshot.global_name = user.globalName;
  }
  if (member.nickname) {
    snapshot.nickname = member.nickname;
  }
  if (member.joinedAt) {
    snapshot.joined_at = member.joinedAt.toISOString();
  }

  const createdTimestamp = user.createdTimestamp;
  if (Number.isFinite(createdTimestamp)) {
    snapshot.account_created_at = new Date(createdTimestamp).toISOString();
  }

  const memberDisplayAvatarURL = (member as { displayAvatarURL?: unknown }).displayAvatarURL;
  const userDisplayAvatarURL = (user as { displayAvatarURL?: unknown }).displayAvatarURL;
  const avatarUrl =
    typeof memberDisplayAvatarURL === 'function'
      ? (memberDisplayAvatarURL as (options?: { size?: number }) => string).call(member, {
          size: 128,
        })
      : typeof userDisplayAvatarURL === 'function'
        ? (userDisplayAvatarURL as () => string).call(user)
        : null;
  if (avatarUrl) {
    snapshot.avatar_url = avatarUrl;
  }

  return snapshot;
}

export async function refreshVerificationUserSnapshot(
  deps: SecurityActionDependencies,
  verificationEvent: VerificationEvent,
  member: GuildMember
): Promise<VerificationEvent> {
  try {
    const updated = await deps.verificationEventRepository.patchMetadata(
      verificationEvent.id,
      { user_snapshot: buildUserSnapshot(member) },
      { touchUpdatedAt: false }
    );

    return updated ?? verificationEvent;
  } catch (error) {
    console.warn(`Failed to refresh user snapshot for case ${verificationEvent.id}:`, error);
    return verificationEvent;
  }
}

export function getAdminCaseSourceMetadata(
  metadata: Record<string, unknown> | undefined
): VerificationEvent['metadata'] | null {
  const sourceChannelId =
    typeof metadata?.source_channel_id === 'string' ? metadata.source_channel_id : null;
  const sourceMessageId =
    typeof metadata?.source_message_id === 'string' ? metadata.source_message_id : null;
  if (!sourceChannelId || !sourceMessageId) {
    return null;
  }

  return {
    source_channel_id: sourceChannelId,
    source_message_id: sourceMessageId,
    source_messages: [
      {
        source_channel_id: sourceChannelId,
        source_message_id: sourceMessageId,
        ...(typeof metadata?.source === 'string' ? { source: metadata.source } : {}),
      },
    ],
    ...(typeof metadata?.source === 'string' ? { source: metadata.source } : {}),
  } as VerificationEvent['metadata'];
}

function mergeSourceMessages(
  existingMetadata: Record<string, unknown>,
  sourceMetadata: Record<string, unknown>
): Array<Record<string, string>> | undefined {
  const sourceChannelId =
    typeof sourceMetadata.source_channel_id === 'string' ? sourceMetadata.source_channel_id : null;
  const sourceMessageId =
    typeof sourceMetadata.source_message_id === 'string' ? sourceMetadata.source_message_id : null;
  if (!sourceChannelId || !sourceMessageId) {
    return undefined;
  }

  const existingSourceMessages = Array.isArray(existingMetadata.source_messages)
    ? existingMetadata.source_messages.filter(
        (entry): entry is Record<string, string> =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof (entry as Record<string, unknown>).source_channel_id === 'string' &&
          typeof (entry as Record<string, unknown>).source_message_id === 'string'
      )
    : [];
  const nextEntry = {
    source_channel_id: sourceChannelId,
    source_message_id: sourceMessageId,
    ...(typeof sourceMetadata.source === 'string' ? { source: sourceMetadata.source } : {}),
  };
  const alreadyPresent = existingSourceMessages.some(
    (entry) =>
      entry.source_channel_id === nextEntry.source_channel_id &&
      entry.source_message_id === nextEntry.source_message_id
  );

  return alreadyPresent ? existingSourceMessages : [...existingSourceMessages, nextEntry];
}

export async function mergeActiveCaseMetadata(
  deps: SecurityActionDependencies,
  member: GuildMember,
  metadata: VerificationEvent['metadata'] | null
): Promise<void> {
  if (!metadata) {
    return;
  }

  try {
    const activeCase = await deps.verificationEventRepository.findActiveByUserAndServer(
      member.id,
      member.guild.id
    );
    if (!activeCase) {
      return;
    }

    await deps.verificationEventRepository.patchMetadata(
      activeCase.id,
      metadataToRecord(mergeVerificationMetadata(activeCase.metadata, metadata)),
      { touchUpdatedAt: false }
    );
  } catch (error) {
    console.warn(`Failed to persist source metadata for case on ${member.user.tag}:`, error);
  }
}

export function mergeVerificationMetadata(
  existing: VerificationEvent['metadata'],
  next: VerificationEvent['metadata']
): VerificationEvent['metadata'] {
  const existingRecord = metadataToRecord(existing);
  const nextRecord = metadataToRecord(next);
  const sourceMessages = mergeSourceMessages(existingRecord, nextRecord);
  return {
    ...nextRecord,
    ...(sourceMessages ? { source_messages: sourceMessages } : {}),
  } as VerificationEvent['metadata'];
}

export async function adoptObservedNotificationForCase(
  deps: SecurityActionDependencies,
  verificationEvent: VerificationEvent,
  detectionEvent?: DetectionEvent
): Promise<VerificationEvent> {
  if (!detectionEvent || verificationEvent.notification_message_id) {
    return verificationEvent;
  }

  const metadata = metadataToRecord(detectionEvent.metadata);
  const notificationMessageId = metadata.observed_notification_message_id;
  if (typeof notificationMessageId !== 'string') {
    return verificationEvent;
  }

  const notificationChannelId = metadata.observed_notification_channel_id;
  const observedEvidenceThreadId = metadata.observed_evidence_thread_id;
  const adoptedMetadata = {
    case_origin: 'observed_alert',
    observed_detection_event_id: detectionEvent.id,
  } as VerificationEvent['metadata'];
  const adoptedEvent = {
    ...verificationEvent,
    notification_message_id: notificationMessageId,
    notification_channel_id:
      typeof notificationChannelId === 'string' ? notificationChannelId : null,
    private_evidence_thread_id:
      typeof observedEvidenceThreadId === 'string'
        ? observedEvidenceThreadId
        : verificationEvent.private_evidence_thread_id,
    metadata: adoptedMetadata,
  };

  await deps.verificationEventRepository.patchMetadata(
    verificationEvent.id,
    metadataToRecord(adoptedMetadata)
  );
  return (
    (await deps.verificationEventRepository.update(verificationEvent.id, {
      notification_message_id: adoptedEvent.notification_message_id,
      notification_channel_id: adoptedEvent.notification_channel_id,
      private_evidence_thread_id: adoptedEvent.private_evidence_thread_id,
    })) ?? adoptedEvent
  );
}

export function isObservedNotificationAdopted(
  verificationEvent: VerificationEvent,
  detectionEvent: DetectionEvent
): boolean {
  const metadata = metadataToRecord(detectionEvent.metadata);
  return (
    typeof metadata.observed_notification_message_id === 'string' &&
    metadata.observed_notification_message_id === verificationEvent.notification_message_id
  );
}
