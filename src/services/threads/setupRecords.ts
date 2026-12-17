import type { GuildMember, TextChannel } from 'discord.js';
import type { ThreadDependencies } from './dependencies';

export async function resolveReviewChannel(
  deps: ThreadDependencies,
  member: GuildMember
): Promise<TextChannel | null> {
  const channel =
    (await deps.configService.getVerificationChannel(member.guild.id)) ||
    (await deps.configService.getAdminChannel(member.guild.id));

  if (!channel) {
    console.error('No verification or admin channel ID configured');
    return null;
  }
  return channel;
}

export async function prepareThreadMember(
  deps: ThreadDependencies,
  member: GuildMember
): Promise<void> {
  await deps.serverRepository.getOrCreateServer(member.guild.id);
  await deps.userRepository.getOrCreateUser(member.id, member.user.username);
  await deps.serverMemberRepository.getOrCreateMember(
    member.guild.id,
    member.id,
    member.joinedAt ?? undefined
  );
}
