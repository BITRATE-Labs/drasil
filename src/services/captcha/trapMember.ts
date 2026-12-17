import {
  ChannelType,
  PermissionFlagsBits as P,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
} from 'discord.js';
import type { TrapCheckBinding } from '../../repositories/trapCheck';
import type { IRoleManager } from '../RoleManager';

type TrapPhase = 'issue' | 'pass' | 'cleaned';

const matchesTrapMember = (
  member: GuildMember,
  trap: TrapCheckBinding,
  phase: TrapPhase
): boolean => {
  return (
    member.guild.id === trap.serverId &&
    member.id === trap.userId &&
    member.user.id === member.id &&
    member.joinedAt?.toISOString() === trap.joinedAt &&
    member.pending === false &&
    member.user.bot === false &&
    member.manageable &&
    member.roles.cache.has(trap.caseRoleId) &&
    member.roles.cache.has(trap.roleId) === (phase !== 'cleaned' && !trap.snapshotId) &&
    (phase === 'issue' ||
      !trap.memberAccessRoleId ||
      member.roles.cache.has(trap.memberAccessRoleId))
  );
};

function canUseTrapChannels(
  bot: GuildMember,
  member: GuildMember,
  trap: TrapCheckBinding,
  admin: GuildBasedChannel | null,
  parent: GuildBasedChannel | null
): boolean {
  const staffPermissions = [P.ViewChannel, P.SendMessages, P.EmbedLinks];
  return !(
    !admin ||
    admin.id !== trap.adminChannelId ||
    admin.guildId !== trap.serverId ||
    admin.type !== ChannelType.GuildText ||
    !admin.permissionsFor(bot).has(staffPermissions) ||
    !parent ||
    parent.id !== trap.verificationChannelId ||
    parent.guildId !== trap.serverId ||
    parent.type !== ChannelType.GuildText ||
    !parent
      .permissionsFor(bot)
      .has([
        ...staffPermissions,
        P.ReadMessageHistory,
        P.CreatePrivateThreads,
        P.SendMessagesInThreads,
      ]) ||
    !parent.permissionsFor(member).has(P.ViewChannel)
  );
}

async function canDeliverTrapCheck(
  bot: GuildMember,
  member: GuildMember,
  trap: TrapCheckBinding,
  admin: GuildBasedChannel | null,
  parent: GuildBasedChannel | null,
  thread: GuildBasedChannel | null
): Promise<boolean> {
  if (
    !canUseTrapChannels(bot, member, trap, admin, parent) ||
    !parent ||
    !thread ||
    thread.id !== trap.threadId ||
    thread.guildId !== trap.serverId ||
    thread.type !== ChannelType.PrivateThread ||
    thread.parentId !== parent.id ||
    thread.locked ||
    thread.archived ||
    !thread.permissionsFor(bot).has([P.ViewChannel, P.SendMessagesInThreads])
  )
    return false;

  return (await thread.members.fetch({ member: member.id, force: true })).id === member.id;
}

async function canManageTrapRoles(
  guild: Guild,
  bot: GuildMember,
  trap: TrapCheckBinding
): Promise<boolean> {
  const roles = [
    trap.roleId,
    trap.caseRoleId,
    ...(trap.memberAccessRoleId ? [trap.memberAccessRoleId] : []),
  ];
  if (new Set(roles).size !== roles.length) return false;
  for (const id of roles) {
    const role = await guild.roles.fetch(id, { force: true });
    if (
      !role ||
      role.id !== id ||
      role.guild.id !== guild.id ||
      id === guild.id ||
      bot.roles.cache.has(id) ||
      role.managed ||
      !role.editable ||
      bot.roles.highest.comparePositionTo(role) <= 0
    )
      return false;
  }

  return true;
}

/** Refresh the membership and all Discord prerequisites. The setup review is not a live permission grant. */
export async function checkTrapMember(
  source: GuildMember,
  trap: TrapCheckBinding,
  roleManager: IRoleManager,
  phase: TrapPhase
): Promise<GuildMember | null> {
  const { guild } = source;
  if (guild.id !== trap.serverId || source.id !== trap.userId) return null;
  try {
    const [bot, member, thread, admin, parent] = await Promise.all([
      guild.members.fetchMe({ force: true }),
      guild.members.fetch({ user: trap.userId, force: true }),
      guild.channels.fetch(trap.threadId, { force: true }),
      guild.channels.fetch(trap.adminChannelId, { force: true }),
      guild.channels.fetch(trap.verificationChannelId, { force: true }),
    ]);
    if (
      !matchesTrapMember(member, trap, phase) ||
      !bot.permissions.has(P.ManageRoles) ||
      !(await canDeliverTrapCheck(bot, member, trap, admin, parent, thread)) ||
      !(await canManageTrapRoles(guild, bot, trap))
    )
      return null;
    await roleManager.assertSafeCaseRole(member, trap.caseRoleId, {
      verificationChannelId: trap.verificationChannelId,
    });
    return member;
  } catch {
    return null;
  }
}
