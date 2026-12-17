import type { VisibilityApi } from './conversationAccess';
import { DiscordApiError, type DiscordChannel } from './discordApi';

export const channelId = '200000000000000001';
export const parentId = '200000000000000002';
export const botId = '200000000000000003';

export function visibilityFixture(guildId: string, actorId: string, permissions: bigint) {
  const state = {
    permissions,
    botPermissions: permissions,
    ownerId: 'owner',
    channel: {
      id: channelId,
      guild_id: guildId,
      name: 'channel',
      type: 0,
      permission_overwrites: [],
    } as DiscordChannel,
    parent: {
      id: parentId,
      guild_id: guildId,
      name: 'parent',
      type: 0,
      permission_overwrites: [],
    } as DiscordChannel,
    members: new Set([actorId, botId]),
  };
  const api: VisibilityApi = {
    guild: async () => ({ id: guildId, owner_id: state.ownerId }),
    roles: async () => [
      { id: guildId, name: 'everyone', permissions: '0', position: 0, managed: false },
      {
        id: 'actor-role',
        name: 'actor',
        permissions: String(state.permissions),
        position: 1,
        managed: false,
      },
      {
        id: 'bot-role',
        name: 'bot',
        permissions: String(state.botPermissions),
        position: 2,
        managed: false,
      },
    ],
    member: async (_guildId, userId) => ({
      user: { id: userId, username: 'name' },
      roles: [userId === botId ? 'bot-role' : 'actor-role'],
    }),
    bot: async () => ({ id: botId, username: 'bot' }),
    channel: async (id) => (id === channelId ? state.channel : state.parent),
    threadMember: async (id, userId) => {
      if (!state.members.has(userId)) throw new DiscordApiError(404, 'missing membership');
      return { id, user_id: userId };
    },
  };
  return { state, api };
}
