import { ChannelType, PermissionFlagsBits as P, type GuildMember } from 'discord.js';
import type { TrapCheckBinding } from '../../repositories/trapCheck';
import type { IRoleManager } from '../RoleManager';

/** Refresh the membership and all Discord prerequisites. The setup review is not a live permission grant. */
export async function checkTrapMember(
  source: GuildMember,
  trap: TrapCheckBinding,
  roleManager: IRoleManager,
  phase: 'issue' | 'pass' | 'cleaned'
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
      member.guild.id !== trap.serverId ||
      member.id !== trap.userId ||
      member.user.id !== member.id ||
      member.joinedAt?.toISOString() !== trap.joinedAt ||
      member.pending !== false ||
      member.user.bot !== false ||
      !member.manageable ||
      !member.roles.cache.has(trap.caseRoleId) ||
      member.roles.cache.has(trap.roleId) !== (phase !== 'cleaned' && !trap.snapshotId) ||
      (phase !== 'issue' &&
        trap.memberAccessRoleId &&
        !member.roles.cache.has(trap.memberAccessRoleId)) ||
      !bot.permissions.has(P.ManageRoles)
    )
      return null;
    const staffPermissions = [P.ViewChannel, P.SendMessages, P.EmbedLinks];
    if (
      !admin ||
      admin.id !== trap.adminChannelId ||
      admin.guildId !== guild.id ||
      admin.type !== ChannelType.GuildText ||
      !admin.permissionsFor(bot).has(staffPermissions) ||
      !parent ||
      parent.id !== trap.verificationChannelId ||
      parent.guildId !== guild.id ||
      parent.type !== ChannelType.GuildText ||
      !parent
        .permissionsFor(bot)
        .has([
          ...staffPermissions,
          P.ReadMessageHistory,
          P.CreatePrivateThreads,
          P.SendMessagesInThreads,
        ]) ||
      !parent.permissionsFor(member).has(P.ViewChannel) ||
      !thread ||
      thread.id !== trap.threadId ||
      thread.guildId !== guild.id ||
      thread.type !== ChannelType.PrivateThread ||
      thread.parentId !== parent.id ||
      thread.locked ||
      thread.archived ||
      !thread.permissionsFor(bot).has([P.ViewChannel, P.SendMessagesInThreads]) ||
      (await thread.members.fetch({ member: member.id, force: true })).id !== member.id
    )
      return null;
    const roles = [
      trap.roleId,
      trap.caseRoleId,
      ...(trap.memberAccessRoleId ? [trap.memberAccessRoleId] : []),
    ];
    if (new Set(roles).size !== roles.length) return null;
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
        return null;
    }
    await roleManager.assertSafeCaseRole(member, trap.caseRoleId, {
      verificationChannelId: trap.verificationChannelId,
    });
    return member;
  } catch {
    return null;
  }
}
