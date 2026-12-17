import { metadataToRecord } from '../../utils/metadataRecord';
import {
  ButtonInteraction,
  ButtonBuilder,
  MessageFlags,
  GuildMember,
  ActionRowBuilder,
  ButtonStyle,
  StringSelectMenuInteraction,
} from 'discord.js';
import { type VerificationEvent } from '../../repositories/types';
import {
  buildAdminActionCustomId,
  type ParsedAdminActionCustomId,
} from '../../utils/adminActionCustomIds';
import { reviewComponents } from '../../utils/caseReviewPresentation';
import type { InteractionDependencies } from './dependencies';

export async function respondToReview(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  guildId: string,
  content: string,
  withNext = true
): Promise<void> {
  const payload = {
    content,
    allowedMentions: { parse: [] },
    components: reviewComponents(guildId, withNext),
  };
  if (interaction.deferred) await interaction.editReply(payload);
  else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

export async function resolveUserDisplayLabel(
  deps: InteractionDependencies,
  guildId: string,
  userId: string
): Promise<string> {
  const labels = await resolveUserDisplayLabels(deps, guildId, [userId]);
  return labels.get(userId) ?? userId;
}

export async function resolveUserDisplayLabels(
  deps: InteractionDependencies,
  guildId: string,
  userIds: string[]
): Promise<Map<string, string>> {
  const uniqueUserIds = [...new Set(userIds)];
  const labels = new Map(
    uniqueUserIds.map((userId) => [userId, formatUserDisplayLabel(userId, null)])
  );
  const guild = await deps.client.guilds.fetch(guildId).catch(() => null);
  if (!guild) {
    return labels;
  }

  const fetchedMembers = await guild.members.fetch({ user: uniqueUserIds }).catch(() => null);
  const fetchedMemberMap = fetchedMembers as {
    get?: (userId: string) => GuildMember | null;
  } | null;
  if (fetchedMemberMap && typeof fetchedMemberMap.get === 'function') {
    for (const userId of uniqueUserIds) {
      labels.set(
        userId,
        formatUserDisplayLabel(userId, getMemberDisplayName(fetchedMemberMap.get(userId)))
      );
    }
    return labels;
  }

  if (uniqueUserIds.length === 1 && fetchedMembers) {
    const userId = uniqueUserIds[0];
    labels.set(
      userId,
      formatUserDisplayLabel(userId, getMemberDisplayName(fetchedMembers as unknown as GuildMember))
    );
  }

  return labels;
}

function getMemberDisplayName(member: GuildMember | null): string | null {
  return (
    [member?.displayName, member?.nickname, member?.user.globalName, member?.user.username].find(
      (name) => typeof name === 'string' && name.trim().length > 0
    ) ?? null
  );
}

function formatUserDisplayLabel(userId: string, displayName: string | null): string {
  const trimmedDisplayName = displayName?.trim();
  if (!trimmedDisplayName || trimmedDisplayName === userId) {
    return userId;
  }

  return `${trimmedDisplayName} (${userId})`;
}

export async function getAdminChannelId(
  deps: InteractionDependencies,
  guildId: string
): Promise<string | null> {
  const cachedAdminChannelId = deps.configService.getCachedServerConfig(guildId)?.admin_channel_id;
  if (cachedAdminChannelId) {
    return cachedAdminChannelId;
  }

  const server = await deps.configService.getServerConfig(guildId).catch(() => null);
  return server?.admin_channel_id ?? null;
}

export function formatVerificationCaseLinks(
  guildId: string,
  event: VerificationEvent,
  adminChannelId: string | null
): string[] {
  return [
    (event.notification_channel_id ?? adminChannelId) && event.notification_message_id
      ? `admin: https://discord.com/channels/${guildId}/${event.notification_channel_id ?? adminChannelId}/${event.notification_message_id}`
      : null,
    event.private_evidence_thread_id
      ? `evidence: https://discord.com/channels/${guildId}/${event.private_evidence_thread_id}`
      : null,
    event.thread_id ? `case: https://discord.com/channels/${guildId}/${event.thread_id}` : null,
    formatSourceMessageLink(guildId, event),
  ].filter((value): value is string => Boolean(value));
}

export function hasMemberLeft(event: VerificationEvent): boolean {
  return metadataToRecord(event.metadata).membership_state === 'left_or_removed';
}

function formatSourceMessageLink(guildId: string, event: VerificationEvent): string | null {
  const metadata = metadataToRecord(event.metadata);
  const sourceChannelId = readString(metadata.source_channel_id);
  const sourceMessageId = readString(metadata.source_message_id);
  if (!sourceChannelId || !sourceMessageId) {
    return null;
  }

  return `source: https://discord.com/channels/${guildId}/${sourceChannelId}/${sourceMessageId}`;
}

export function readString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

export function truncateSelectText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  return value.slice(0, maxLength);
}

export function adminActionButton(
  parsed: ParsedAdminActionCustomId,
  action: string,
  label: string,
  style: ButtonStyle
): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(
      buildAdminActionCustomId(
        action,
        parsed.surface,
        parsed.userId,
        parsed.detectionEventId,
        parsed.verificationEventId,
        parsed.confirmationFingerprint,
        parsed.captchaChallengeId,
        parsed.captchaGeneration
      )
    )
    .setLabel(label)
    .setStyle(style);
}

export function webLinkButton(label: string, url: string): ButtonBuilder {
  return new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url);
}

export function createButtonRows(buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let index = 0; index < buttons.length; index += 5) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons.slice(index, index + 5))
    );
  }
  return rows;
}
