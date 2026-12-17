import type { GuildMember, Role } from 'discord.js';

export async function getBotMember(member: GuildMember): Promise<GuildMember | null> {
  return member.guild.members.me ?? (await member.guild.members.fetchMe().catch(() => null));
}

export async function getGuildRole(member: GuildMember, roleId: string): Promise<Role | null> {
  const cached = member.guild.roles.cache.get(roleId);
  if (cached) {
    return cached;
  }

  return member.guild.roles.fetch(roleId).catch(() => null);
}
