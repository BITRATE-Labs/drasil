import { metadataToRecord } from './postgresValues';
import { type CaseSummary, type CaseSurfaceLink, type CaseUserIdentity } from '@drasil/contracts';
import { discordDesktopUrl, discordMessageUrl } from './discordUrls';
import {
  type CaseSummaryRow,
  readNestedRecord,
  firstString,
  firstUrlString,
  readString,
} from './activeCaseRows';

type CaseSurfaceKind = CaseSurfaceLink['kind'];

interface DiscordSurfaceInput {
  readonly kind: CaseSurfaceKind;
  readonly label: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly messageId?: string | null;
}

// A passed check alone is not an automatic decision. Staff can verify the same case later.
export function verificationSource(row: CaseSummaryRow): CaseSummary['verificationSource'] {
  if (row.status !== 'verified') return;
  if (row.resolved_by === 'drasil:captcha') return 'security_check';
  if (
    row.last_action_type === 'verify' &&
    row.resolved_by &&
    row.resolved_by === row.last_actor_id &&
    /^\d{17,20}$/.test(row.resolved_by)
  )
    return 'moderator';
}

export function closureSource(row: CaseSummaryRow): CaseSummary['closureSource'] {
  if (row.status === 'closed_no_action' && row.resolved_by === 'drasil:stale-case')
    return 'inactivity_policy';
}

function createDiscordSurface(input: DiscordSurfaceInput): CaseSurfaceLink {
  const { kind, label, guildId, channelId, messageId = null } = input;
  const url = discordMessageUrl(guildId, channelId, messageId);
  const desktopUrl = discordDesktopUrl(guildId, channelId, messageId);

  return {
    kind,
    label,
    url,
    desktopUrl,
  };
}

export function resolveUserIdentity(row: CaseSummaryRow): CaseUserIdentity {
  const metadata = metadataToRecord(row.metadata);
  const userMetadata = metadataToRecord(row.user_metadata);
  const snapshot = readNestedRecord(metadata, 'user_snapshot');
  const username = firstString(snapshot.username, userMetadata.username, row.user_username);
  const globalName = firstString(
    snapshot.global_name,
    snapshot.globalName,
    userMetadata.global_name,
    userMetadata.globalName
  );
  const nickname = firstString(snapshot.nickname, userMetadata.nickname);
  const displayName = firstString(
    snapshot.display_name,
    snapshot.displayName,
    snapshot.server_display_name,
    snapshot.serverDisplayName,
    nickname
  );
  const avatarUrl = firstUrlString(
    snapshot.avatar_url,
    snapshot.avatarUrl,
    userMetadata.avatar_url,
    userMetadata.avatarUrl
  );
  const displayLabel = firstString(
    displayName,
    nickname,
    globalName,
    username,
    snapshot.tag,
    row.user_id
  );

  return {
    id: row.user_id,
    username,
    globalName,
    nickname,
    displayName,
    avatarUrl,
    displayLabel: displayLabel ?? row.user_id,
  };
}

function createChannelSurface(
  kind: CaseSurfaceKind,
  label: string,
  guildId: string,
  channelId: string | null
): CaseSurfaceLink | null {
  return channelId ? createDiscordSurface({ kind, label, guildId, channelId }) : null;
}

function createMessageSurface(
  kind: CaseSurfaceKind,
  label: string,
  guildId: string,
  channelId: string | null,
  messageId: string | null
): CaseSurfaceLink | null {
  return channelId && messageId
    ? createDiscordSurface({ kind, label, guildId, channelId, messageId })
    : null;
}

export function buildSurfaces(row: CaseSummaryRow): CaseSurfaceLink[] {
  const metadata = metadataToRecord(row.metadata);
  const notificationChannelId = row.notification_channel_id ?? row.admin_channel_id;
  const reportIntakeThreadId = readString(metadata.report_intake_thread_id);
  const sourceChannelId = readString(metadata.source_channel_id) ?? row.source_channel_id;
  const sourceMessageId = readString(metadata.source_message_id) ?? row.source_message_id;
  const surfaces = [
    createMessageSurface(
      'admin_notification',
      'Admin notification',
      row.server_id,
      notificationChannelId,
      row.notification_message_id
    ),
    createChannelSurface(
      'admin_evidence_thread',
      'Admin evidence',
      row.server_id,
      row.private_evidence_thread_id
    ),
    createChannelSurface(
      'verification_thread',
      'Verification thread',
      row.server_id,
      row.thread_id
    ),
    createChannelSurface(
      'report_intake_thread',
      'Report intake',
      row.server_id,
      reportIntakeThreadId
    ),
    createMessageSurface(
      'source_message',
      'Source message',
      row.server_id,
      sourceChannelId,
      sourceMessageId
    ),
  ];
  return surfaces.filter((surface): surface is CaseSurfaceLink => surface !== null);
}
