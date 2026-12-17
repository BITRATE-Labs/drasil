import { MODERATION_REASON_MAX_LENGTH } from '@drasil/application';
import {
  ChatInputCommandInteraction,
  Guild,
  MessageContextMenuCommandInteraction,
  PermissionFlagsBits,
  UserContextMenuCommandInteraction,
} from 'discord.js';
import { IConfigService } from '../config/ConfigService';
import { getDetectionResponseSettings } from '../utils/detectionResponseSettings';
import { type ModeratorUserAction } from '../utils/moderationReasonForms';
import { DISCORD_UNKNOWN_MEMBER_ERROR_CODE, getDiscordErrorCode } from '../utils/discordErrors';

export type ModerationCommandInteraction =
  | ChatInputCommandInteraction
  | UserContextMenuCommandInteraction
  | MessageContextMenuCommandInteraction;
type ModerationTarget = UserContextMenuCommandInteraction['targetUser'];

export function banTargetError(
  targetUser: ModerationTarget | null,
  rawId: string | undefined
): string | undefined {
  if (Boolean(targetUser) === Boolean(rawId)) return 'Specify exactly one target: user or user-id.';
  if (rawId && (!/^[1-9]\d{0,19}$/.test(rawId) || BigInt(rawId) > 18446744073709551615n))
    return 'Enter a valid Discord user ID using digits only.';
  return undefined;
}

export function banReasonError(
  rawId: string | undefined,
  providedReason: string | undefined,
  required: boolean
): string | undefined {
  if (!rawId && providedReason && providedReason.length > MODERATION_REASON_MAX_LENGTH)
    return `Use a ban reason of ${MODERATION_REASON_MAX_LENGTH} characters or fewer.`;
  if (rawId && required && !providedReason) return 'A ban reason is required.';
  return undefined;
}

export function isProtectedTarget(
  interaction: ModerationCommandInteraction,
  guild: Guild,
  target: ModerationTarget
): boolean {
  return (
    target.id === interaction.user.id ||
    target.id === guild.ownerId ||
    target.id === guild.client.user.id
  );
}

export async function hasChannelPermission(
  interaction: ChatInputCommandInteraction,
  guild: Guild,
  permission: bigint
): Promise<boolean> {
  const known = interaction.memberPermissions?.has(permission);
  if (known !== undefined) return known;
  const invokingMember = await guild.members.fetch(interaction.user.id).catch(() => null);
  return invokingMember
    ? invokingMember.permissionsIn(interaction.channelId).has(permission)
    : false;
}

export async function hasGuildPermission(
  interaction: ModerationCommandInteraction,
  guild: Guild,
  permission: bigint
): Promise<boolean> {
  if (
    interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ||
    interaction.memberPermissions?.has(permission)
  ) {
    return true;
  }
  if (interaction.memberPermissions) {
    return false;
  }

  const member = await guild.members.fetch(interaction.user.id).catch(() => null);
  return (
    member?.permissions.has(PermissionFlagsBits.Administrator) === true ||
    member?.permissions.has(permission) === true
  );
}

export async function canUseModeratorAction(
  configService: IConfigService,
  guild: Guild,
  action: ModeratorUserAction
): Promise<boolean> {
  const serverConfig = await configService.getServerConfig(guild.id);
  const settings = getDetectionResponseSettings(serverConfig.settings);
  const enabled =
    action === 'ban' ? settings.moderatorBanActionEnabled : settings.moderatorKickActionEnabled;
  if (!enabled) return false;
  const botMember =
    guild.members.me ??
    (typeof guild.members.fetchMe === 'function'
      ? await guild.members.fetchMe().catch(() => null)
      : null);
  const permission =
    action === 'ban' ? PermissionFlagsBits.BanMembers : PermissionFlagsBits.KickMembers;
  return botMember?.permissions.has(permission) ?? false;
}

type TargetMembership = { allowed: true; departed: boolean } | { allowed: false; message: string };

export async function checkContextTarget(
  interaction: UserContextMenuCommandInteraction | MessageContextMenuCommandInteraction,
  guild: Guild,
  action: ModeratorUserAction,
  targetUser: ModerationTarget,
  sourceMessageId?: string
): Promise<TargetMembership> {
  if (action === 'kick') {
    const targetMember = await guild.members.fetch(targetUser.id).catch(() => null);
    if (!targetMember)
      return { allowed: false, message: `Could not find user ${targetUser.tag} in this server.` };
    return { allowed: true, departed: false };
  }
  if (!sourceMessageId)
    return {
      allowed: true,
      departed: 'targetMember' in interaction && interaction.targetMember === null,
    };
  // Message context commands identify the author but do not supply targetMember.
  try {
    await guild.members.fetch({ user: targetUser.id, force: true });
    return { allowed: true, departed: false };
  } catch (error) {
    if (getDiscordErrorCode(error) === DISCORD_UNKNOWN_MEMBER_ERROR_CODE)
      return { allowed: true, departed: true };
    return {
      allowed: false,
      message: 'Could not verify the message author’s membership. No ban was sent.',
    };
  }
}
