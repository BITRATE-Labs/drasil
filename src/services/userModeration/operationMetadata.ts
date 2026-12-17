import { metadataToRecord } from '../../utils/metadataRecord';
import { GuildMember, PartialGuildMember, User } from 'discord.js';
import { VerificationEvent } from '../../repositories/types';

export const ACTIVE_MODERATION_OPERATION_METADATA_KEY = 'active_moderation_operation';

export const COMBINED_BAN_CLEANUP_OPERATION_KIND = 'ban_with_message_cleanup';

export function withUserSnapshot(
  metadata: VerificationEvent['metadata'],
  user: User,
  member?: GuildMember
): VerificationEvent['metadata'] {
  return {
    ...metadataToRecord(metadata),
    user_snapshot: buildUserSnapshot(user, member),
  } as VerificationEvent['metadata'];
}

export function buildUserSnapshot(
  user: User,
  member?: GuildMember | PartialGuildMember
): Record<string, string> {
  const snapshot: Record<string, string> = {
    id: user.id,
    tag: user.tag,
    username: user.username,
  };

  if (member?.displayName) {
    snapshot.display_name = member.displayName;
  }

  const createdTimestamp = (user as { createdTimestamp?: unknown }).createdTimestamp;
  if (typeof createdTimestamp === 'number' && Number.isFinite(createdTimestamp)) {
    snapshot.account_created_at = new Date(createdTimestamp).toISOString();
  }

  if (member?.joinedAt) {
    snapshot.joined_at = member.joinedAt.toISOString();
  }

  const displayAvatarURL = (user as { displayAvatarURL?: unknown }).displayAvatarURL;
  if (typeof displayAvatarURL === 'function') {
    const avatarUrl = (displayAvatarURL as () => string).call(user);
    if (avatarUrl) {
      snapshot.avatar_url = avatarUrl;
    }
  }

  return snapshot;
}

export function getActiveModerationOperation(
  metadata: VerificationEvent['metadata'] | Record<string, unknown>
): { operationId: string; caseFinalized: boolean } | null {
  const record = metadataToRecord(metadata as VerificationEvent['metadata']);
  const operation = record[ACTIVE_MODERATION_OPERATION_METADATA_KEY];
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
    return null;
  }

  const operationRecord = operation as Record<string, unknown>;
  if (
    operationRecord.kind !== COMBINED_BAN_CLEANUP_OPERATION_KIND ||
    typeof operationRecord.operation_id !== 'string'
  ) {
    return null;
  }

  return {
    operationId: operationRecord.operation_id,
    caseFinalized: typeof operationRecord.case_finalized_at === 'string',
  };
}

export function withCompletedCombinedBanCleanup(
  metadata: VerificationEvent['metadata'],
  cleanupJobId: string,
  finalizedAt: Date
): VerificationEvent['metadata'] {
  const record = metadataToRecord(metadata);
  const operation = record[ACTIVE_MODERATION_OPERATION_METADATA_KEY];
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
    throw new Error('Combined ban cleanup operation marker is missing.');
  }
  const operationRecord = operation as Record<string, unknown>;
  if (
    operationRecord.kind !== COMBINED_BAN_CLEANUP_OPERATION_KIND ||
    operationRecord.operation_id !== cleanupJobId
  ) {
    throw new Error('Combined ban cleanup operation marker does not match the cleanup job.');
  }
  record[ACTIVE_MODERATION_OPERATION_METADATA_KEY] = {
    ...operationRecord,
    case_finalized_at: finalizedAt.toISOString(),
  };
  return record as VerificationEvent['metadata'];
}

export function withoutActiveModerationOperation(
  metadata: VerificationEvent['metadata']
): VerificationEvent['metadata'] {
  const record = metadataToRecord(metadata);
  delete record[ACTIVE_MODERATION_OPERATION_METADATA_KEY];
  return record as VerificationEvent['metadata'];
}
