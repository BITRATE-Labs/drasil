import { ChannelType, Guild, GuildMember, PermissionFlagsBits, TextChannel } from 'discord.js';
import type { SetupDiagnosticSeverity, SetupDiagnosticIssue } from './SetupDiagnosticsService';
import { cachedValues } from '../utils/cachedValues';

const ADMIN_CHANNEL_STAFF_PERMISSIONS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
] as const;

export async function checkReportInstructionsPublicVisibility(
  guild: Guild,
  channelId: string,
  severity: SetupDiagnosticSeverity,
  issues: SetupDiagnosticIssue[]
): Promise<void> {
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (channel?.type !== ChannelType.GuildText) {
    return;
  }
  const everyonePermissions = channel.permissionsFor(guild.roles.everyone);
  if (!everyonePermissions.has(PermissionFlagsBits.ViewChannel)) {
    issues.push({
      severity,
      code: 'report-instructions-channel-public-view',
      message:
        'The report instructions channel must be visible to @everyone so members can read how to report concerns.',
    });
  }
}

export async function checkAdminChannelPrivateVisibility(
  guild: Guild,
  botMember: GuildMember,
  channelId: string | null | undefined,
  issues: SetupDiagnosticIssue[]
): Promise<void> {
  if (!channelId) {
    return;
  }
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (channel?.type !== ChannelType.GuildText) {
    return;
  }
  if (channel.permissionsFor(guild.roles.everyone).has(PermissionFlagsBits.ViewChannel)) {
    issues.push({
      severity: 'warning',
      code: 'admin-channel-public-view',
      message:
        `Privacy: Admin notification channel <#${channel.id}> grants View Channel to @everyone. ` +
        'Every server member may be able to see moderation alerts and evidence. Review this channel or its category permissions if that access is not intentional.',
    });
  }

  await checkAdminPermissionOverrides(guild, botMember, channel, issues);
}

async function checkAdminPermissionOverrides(
  guild: Guild,
  botMember: GuildMember,
  channel: TextChannel,
  issues: SetupDiagnosticIssue[]
): Promise<void> {
  const botRoleIds = new Set(
    cachedValues<{ id: string }>((botMember.roles as { cache?: unknown }).cache).map(
      (role) => role.id
    )
  );
  const overwrites = cachedValues<{
    id: string;
    type: number;
    allow: { bitfield: bigint };
  }>((channel.permissionOverwrites as { cache?: unknown }).cache);
  for (const overwrite of overwrites) {
    if ((overwrite.allow.bitfield & PermissionFlagsBits.ViewChannel) === 0n) {
      continue;
    }
    if (overwrite.type === 1) {
      if (overwrite.id !== botMember.id) {
        issues.push({
          severity: 'warning',
          code: 'admin-channel-non-moderator-view',
          message:
            `Privacy: Admin notification channel <#${channel.id}> grants View Channel directly to <@${overwrite.id}>. ` +
            'That member may be able to see moderation alerts and evidence. Review this channel or its category permissions if that access is not intentional.',
        });
      }
      continue;
    }
    if (overwrite.id === guild.id) {
      continue;
    }
    const role = await guild.roles.fetch(overwrite.id).catch(() => null);
    if (botRoleIds.has(overwrite.id) && role?.managed) {
      continue;
    }
    if (
      !role ||
      !ADMIN_CHANNEL_STAFF_PERMISSIONS.some((permission) => role.permissions.has(permission))
    ) {
      issues.push({
        severity: 'warning',
        code: 'admin-channel-non-moderator-view',
        message:
          `Privacy: Admin notification channel <#${channel.id}> grants View Channel to <@&${overwrite.id}>, which has no recognized moderator permissions. ` +
          'Members with that role may be able to see moderation alerts and evidence. Review this channel or its category permissions if that access is not intentional.',
      });
    }
  }
}
