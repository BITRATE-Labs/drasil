import { expect, it } from 'vitest';
import { assertConversationAccess } from './conversationAccess';
import { DISCORD_PERMISSIONS as P } from './discordPermissions';
import { DiscordApiError } from './discordApi';
import { visibilityFixture, channelId, parentId, botId } from './visibilityTestFixture';
const guildId = '100000000000000001';
const principal = { userId: '100000000000000002' };
function harness() {
  const { state, api } = visibilityFixture(
    guildId,
    principal.userId,
    P.ManageGuild | P.ViewChannel | P.ReadMessageHistory
  );
  return {
    state,
    api,
    read: () => assertConversationAccess({ guildId, actorId: principal.userId, channelId }, api),
  };
}

it('requires current moderator guild eligibility independently of channel visibility', async () => {
  const h = harness();
  h.state.permissions = P.ViewChannel | P.ReadMessageHistory;
  await expect(h.read()).rejects.toMatchObject({ reason: 'denied' });
});
it('denies a guild manager without effective channel history', async () => {
  const h = harness();
  h.state.channel = {
    ...h.state.channel,
    permission_overwrites: [
      { id: principal.userId, type: 1, allow: '0', deny: String(P.ReadMessageHistory) },
    ],
  };
  await expect(h.read()).rejects.toMatchObject({ reason: 'denied' });
});
it('requires actor and bot private thread memberships', async () => {
  const h = harness();
  h.state.channel = { ...h.state.channel, type: 12, parent_id: parentId };
  await expect(h.read()).resolves.toBeUndefined();
  h.state.members.delete(principal.userId);
  await expect(h.read()).rejects.toMatchObject({ reason: 'denied' });
  h.state.members.add(principal.userId);
  h.state.members.delete(botId);
  await expect(h.read()).rejects.toMatchObject({ reason: 'denied' });
});
it.each([P.Administrator, P.ManageGuild | P.ViewChannel | P.ReadMessageHistory | P.ManageThreads])(
  'honors private thread privileges %s',
  async (permissions) => {
    const h = harness();
    h.state.permissions = permissions;
    h.state.botPermissions = P.Administrator;
    h.state.members.clear();
    h.state.channel = { ...h.state.channel, type: 12, parent_id: parentId };
    await expect(h.read()).resolves.toBeUndefined();
  }
);
it('honors owner access but still requires bot access', async () => {
  const h = harness();
  h.state.ownerId = principal.userId;
  h.state.permissions = 0n;
  await expect(h.read()).resolves.toBeUndefined();
  h.state.botPermissions = 0n;
  await expect(h.read()).rejects.toMatchObject({ reason: 'denied' });
});
it('fails closed on cross-guild and missing channel metadata', async () => {
  const h = harness();
  h.state.channel = { ...h.state.channel, guild_id: 'other' };
  await expect(h.read()).rejects.toMatchObject({ reason: 'denied' });
  h.state.channel = { ...h.state.channel, guild_id: guildId, permission_overwrites: undefined };
  await expect(h.read()).rejects.toMatchObject({ reason: 'denied' });
});
it('bounds upstream failures without forwarding private detail', async () => {
  const h = harness();
  h.api.channel = async () => {
    throw new DiscordApiError(503, 'PRIVATE');
  };
  await expect(h.read()).rejects.toMatchObject({
    reason: 'upstream',
    message: 'Conversation unavailable.',
  });
});
it('fails closed when channel type or guild ownership metadata is missing', async () => {
  const h = harness();
  h.state.channel = { ...h.state.channel, type: undefined as unknown as number };
  await expect(h.read()).rejects.toMatchObject({ reason: 'denied' });
  h.state.channel = { ...h.state.channel, type: 0 };
  h.api.guild = async () => ({ id: guildId, owner_id: undefined as unknown as string });
  await expect(h.read()).rejects.toMatchObject({ reason: 'denied' });
});
