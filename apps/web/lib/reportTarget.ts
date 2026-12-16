import { discordProfileImage } from './discordProfileImage';

// In a report queue row the user can be the reporter. Only the confirmed target
// may supply the reviewed member's name or portrait.
export const reportTargetColumns = `target.username as target_display_name,
    coalesce(target.metadata->>'avatar_url', target.metadata->>'avatarUrl') as target_avatar_url`;

export const linkedReportTargetColumns = `${reportTargetColumns},
    coalesce(linked_case.metadata #>> '{user_snapshot,avatar_url}',
             linked_case.metadata #>> '{user_snapshot,avatarUrl}') as case_avatar_url`;

export interface ReportTargetRow {
  readonly case_avatar_url?: string | null;
  readonly server_id: string;
  readonly target_display_name?: string | null;
  readonly target_avatar_url?: string | null;
}

// Ordinary reports can have a portrait saved at intake even when the user row has none.
function confirmedPortrait(metadata: unknown, userId: string, guildId: string): string | null {
  if (!metadata || typeof metadata !== 'object' || !('candidate_suggestions' in metadata))
    return null;
  const candidates = metadata.candidate_suggestions;
  if (!Array.isArray(candidates)) return null;
  for (const candidate of candidates as unknown[]) {
    if (
      candidate &&
      typeof candidate === 'object' &&
      'serverId' in candidate &&
      candidate.serverId === guildId &&
      'discordUserId' in candidate &&
      candidate.discordUserId === userId &&
      'avatarUrl' in candidate &&
      typeof candidate.avatarUrl === 'string'
    )
      return discordProfileImage(candidate.avatarUrl, userId, guildId);
  }
  return null;
}

export function savedReportTarget(row: ReportTargetRow, userId: string | null, metadata: unknown) {
  return {
    targetDisplayName: userId ? row.target_display_name?.trim() || null : null,
    targetAvatarUrl:
      discordProfileImage(row.case_avatar_url, userId, row.server_id) ??
      discordProfileImage(row.target_avatar_url, userId, row.server_id) ??
      (userId ? confirmedPortrait(metadata, userId, row.server_id) : null),
  };
}
