import {
  ButtonInteraction,
  MessageFlags,
  PermissionFlagsBits,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import type { InteractionDependencies } from './dependencies';

export async function hasAnyPermission(
  deps: InteractionDependencies,
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction,
  guildId: string,
  permissions: bigint[]
): Promise<boolean> {
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return true;
  }
  if (permissions.some((permission) => interaction.memberPermissions?.has(permission))) {
    return true;
  }

  const guild = await deps.client.guilds.fetch(guildId);
  const member = await guild.members.fetch(interaction.user.id).catch(() => null);
  if (!member) {
    return false;
  }

  if (member.permissions.has(PermissionFlagsBits.Administrator)) {
    return true;
  }
  return permissions.some((permission) => member.permissions.has(permission));
}

async function botHasPermission(
  deps: InteractionDependencies,
  guildId: string,
  permission: bigint
): Promise<boolean> {
  const guild = await deps.client.guilds.fetch(guildId).catch(() => null);
  const botMember =
    guild?.members.me ??
    (guild && typeof guild.members.fetchMe === 'function'
      ? await guild.members.fetchMe().catch(() => null)
      : null);
  return botMember?.permissions.has(permission) ?? false;
}

export async function canUseModeratorBanAction(
  deps: InteractionDependencies,
  guildId: string
): Promise<boolean> {
  const serverConfig = await deps.configService.getServerConfig(guildId);
  const settings = getDetectionResponseSettings(serverConfig.settings);
  if (!settings.moderatorBanActionEnabled) {
    return false;
  }

  return botHasPermission(deps, guildId, PermissionFlagsBits.BanMembers);
}

export async function canUseModeratorKickAction(
  deps: InteractionDependencies,
  guildId: string,
  source: 'case' | 'observed' = 'case'
): Promise<boolean> {
  const serverConfig = await deps.configService.getServerConfig(guildId);
  const settings = getDetectionResponseSettings(serverConfig.settings);
  const policyEnabled =
    source === 'observed'
      ? settings.observedActionKickEnabled
      : settings.moderatorKickActionEnabled;
  if (!policyEnabled) {
    return false;
  }

  return botHasPermission(deps, guildId, PermissionFlagsBits.KickMembers);
}

export async function isUserBanned(
  deps: InteractionDependencies,
  guildId: string,
  userId: string
): Promise<boolean> {
  const guild = await deps.client.guilds.fetch(guildId).catch(() => null);
  const ban = await guild?.bans.fetch(userId).catch(() => null);
  return Boolean(ban);
}

export async function replyPermissionDenied(
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction,
  message: string,
  options?: { clearComponents?: boolean }
): Promise<void> {
  const response = {
    content: message,
    ...(options?.clearComponents ? { components: [] } : {}),
  };
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(response);
    return;
  }
  await interaction.reply({
    ...response,
    flags: MessageFlags.Ephemeral,
  });
}

export function getModerationPermissions(): bigint[] {
  return [PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ModerateMembers];
}

export function getObservedModerationPermissions(): bigint[] {
  return getModerationPermissions();
}
