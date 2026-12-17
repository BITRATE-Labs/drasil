import { withReadRequestContext } from '../../readRequestContext';
import { it, expect, vi } from 'vitest';
import { createDiscordContentAuthorizer, createWorkflowContentAuthorizer } from './visibility';
import { DISCORD_PERMISSIONS as P } from '../../discordPermissions';
import { accessFixture, guildId, principal } from '../queryTestFixtures';
import { DiscordApiError } from '../../discordApi';
import { visibilityFixture, channelId, parentId, botId } from '../../visibilityTestFixture';
import { ReadDependencyUnavailableError } from '@drasil/application';
function harness() {
  const { access, state: authorityState, grant } = accessFixture();
  const { state, api } = visibilityFixture(
    guildId,
    principal.userId,
    P.ViewChannel | P.ReadMessageHistory
  );
  return {
    state,
    api,
    authorityState,
    grant,
    access,
    workflow: createWorkflowContentAuthorizer(access, api),
    read: createDiscordContentAuthorizer(access, api),
  };
}
it.each([
  [
    new ReadDependencyUnavailableError({ retryAfterSeconds: 2 }),
    { kind: 'denied', reason: 'unavailable', retryAfterSeconds: 2 },
  ],
  [new DiscordApiError(503, 'PRIVATE_BODY'), { kind: 'denied', reason: 'unavailable' }],
  [new DiscordApiError(429, 'PRIVATE_BODY'), { kind: 'denied', reason: 'unavailable' }],
  [
    Object.assign(new Error('PRIVATE_BACKEND'), { retryAfterSeconds: 2 }),
    { kind: 'denied', reason: 'unavailable' },
  ],
])('provider_unavailability_is_not_permission_denied (%s)', async (error, expected) => {
  const h = harness();
  h.api.channel = vi.fn(async () => {
    throw error;
  });
  expect(await h.read(principal, guildId, channelId)).toEqual(expected);
  expect(h.api.channel).toHaveBeenCalledTimes(1);
});
it.each([403, 404])('authoritative_denial_stays_immediate (%s)', async (status) => {
  const h = harness();
  h.api.channel = vi.fn(async () => {
    throw new DiscordApiError(status, 'PRIVATE_BODY');
  });
  expect(await h.read(principal, guildId, channelId)).toEqual({
    kind: 'denied',
    reason: 'permission_denied',
  });
  expect(h.api.channel).toHaveBeenCalledTimes(1);
});
it('keeps missing permissions, mismatched bindings and absent private membership as authoritative denials', async () => {
  const h = harness();
  h.state.permissions = P.ViewChannel;
  expect(await h.read(principal, guildId, channelId)).toEqual({
    kind: 'denied',
    reason: 'permission_denied',
  });
  h.state.permissions |= P.ReadMessageHistory;
  h.state.channel = { ...h.state.channel, guild_id: 'other' };
  expect(await h.read(principal, guildId, channelId)).toEqual({
    kind: 'denied',
    reason: 'permission_denied',
  });
  h.state.channel = { ...h.state.channel, guild_id: guildId, type: 12, parent_id: parentId };
  h.state.members.delete(principal.userId);
  expect(await h.read(principal, guildId, channelId)).toEqual({
    kind: 'denied',
    reason: 'permission_denied',
  });
  h.state.members.add(principal.userId);
  h.state.members.delete(botId);
  expect(await h.read(principal, guildId, channelId)).toEqual({
    kind: 'denied',
    reason: 'permission_denied',
  });
});
it('refreshes effective overwrites on every request, including role and member precedence', async () => {
  const h = harness();
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'allowed' });
  h.state.channel = {
    ...h.state.channel,
    permission_overwrites: [{ id: guildId, type: 0, allow: '0', deny: String(P.ViewChannel) }],
  };
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'denied' });
  h.state.channel = {
    ...h.state.channel,
    permission_overwrites: [
      { id: guildId, type: 0, allow: '0', deny: String(P.ViewChannel) },
      { id: 'actor-role', type: 0, allow: String(P.ViewChannel), deny: '0' },
      { id: 'bot-role', type: 0, allow: String(P.ViewChannel), deny: '0' },
    ],
  };
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'allowed' });
  h.state.channel = {
    ...h.state.channel,
    permission_overwrites: [
      ...h.state.channel.permission_overwrites!,
      { id: principal.userId, type: 1, allow: '0', deny: String(P.ReadMessageHistory) },
    ],
  };
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'denied' });
});
it('requires independent actor and bot private-thread membership', async () => {
  const h = harness();
  h.state.channel = {
    ...h.state.channel,
    type: 12,
    parent_id: parentId,
    permission_overwrites: undefined,
  };
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'allowed' });
  h.state.members.delete(principal.userId);
  const readHiddenThread = () => h.read(principal, guildId, channelId);
  expect(await readHiddenThread()).toMatchObject({ kind: 'denied' });
  h.state.members.add(principal.userId);
  h.state.members.delete(botId);
  expect(await readHiddenThread()).toMatchObject({ kind: 'denied' });
});
it.each([P.ManageThreads, P.Administrator])(
  'permits privileged private-thread access only with effective visibility (%s)',
  async (permission) => {
    const h = harness();
    h.state.channel = { ...h.state.channel, type: 12, parent_id: parentId };
    h.state.members.clear();
    h.state.permissions |= permission;
    h.state.botPermissions |= permission;
    expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'allowed' });
    h.state.parent = {
      ...h.state.parent,
      permission_overwrites: [
        { id: principal.userId, type: 1, allow: '0', deny: String(P.ViewChannel) },
      ],
    };
    expect(await h.read(principal, guildId, channelId)).toMatchObject({
      kind: permission === P.Administrator ? 'allowed' : 'denied',
    });
  }
);
it('recognizes guild owner but still requires the bot to see the channel', async () => {
  const h = harness();
  h.state.ownerId = principal.userId;
  h.state.permissions = 0n;
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'allowed' });
  h.state.botPermissions = 0n;
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'denied' });
});
it('denies unknown channels, parents, guild bindings and incomplete permissions', async () => {
  const h = harness();
  h.state.channel = { ...h.state.channel, guild_id: 'other' };
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'denied' });
  h.state.channel = { ...h.state.channel, guild_id: guildId, permission_overwrites: undefined };
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'denied' });
  h.state.channel = { ...h.state.channel, type: 11, parent_id: parentId };
  h.state.parent = { ...h.state.parent, guild_id: 'other' };
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'denied' });
  h.api.channel = async () => {
    throw new Error('missing');
  };
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'denied' });
});
it('does not trust mismatched membership lookup results', async () => {
  const h = harness();
  h.state.channel = { ...h.state.channel, type: 12, parent_id: parentId };
  h.api.threadMember = async (id) => ({ id, user_id: 'other' });
  expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'denied' });
});

it.each([
  ['ban_user', P.BanMembers],
  ['kick_user', P.KickMembers],
] as const)(
  'allows exact %s message context without granting case reads',
  async (workflowId, permission) => {
    const h = harness();
    h.authorityState.permissions = String(permission);
    h.authorityState.owner = false;
    h.grant.scopes = ['drasil:read', 'drasil:moderate'];
    const actor = { ...principal, scopes: h.grant.scopes };
    expect(await h.workflow(actor, guildId, channelId, workflowId)).toMatchObject({
      kind: 'allowed',
    });
    expect(await h.read(principal, guildId, channelId)).toMatchObject({ kind: 'denied' });
    h.state.botPermissions = P.ViewChannel;
    expect(await h.workflow(actor, guildId, channelId, workflowId)).toMatchObject({
      kind: 'denied',
    });
  }
);

it('refreshes workflow scope, role, actor overwrites and private-thread membership', async () => {
  const h = harness();
  h.grant.scopes = ['drasil:read', 'drasil:moderate'];
  h.authorityState.owner = false;
  h.authorityState.permissions = String(P.BanMembers);
  const actor = { ...principal, scopes: h.grant.scopes };
  const read = () => h.workflow(actor, guildId, channelId, 'ban_user');
  expect(await read()).toMatchObject({ kind: 'allowed' });
  expect(await h.workflow(principal, guildId, channelId, 'ban_user')).toMatchObject({
    kind: 'denied',
  });
  h.authorityState.permissions = String(P.KickMembers);
  expect(await read()).toMatchObject({ kind: 'denied' });
  h.authorityState.permissions = String(P.BanMembers);
  h.state.channel = { ...h.state.channel, type: 12, parent_id: parentId };
  expect(await read()).toMatchObject({ kind: 'allowed' });
  h.state.members.delete(principal.userId);
  expect(await read()).toMatchObject({ kind: 'denied' });
  h.state.members.add(principal.userId);
  h.state.members.delete(botId);
  expect(await read()).toMatchObject({ kind: 'denied' });
  h.state.members.add(botId);
  h.state.parent = {
    ...h.state.parent,
    permission_overwrites: [
      { id: principal.userId, type: 1, allow: '0', deny: String(P.ViewChannel) },
    ],
  };
  expect(await read()).toMatchObject({ kind: 'denied' });
  h.state.parent = { ...h.state.parent, permission_overwrites: [] };
  h.grant.scopes = ['drasil:moderate'];
  expect(await read()).toMatchObject({ kind: 'denied' });
});

it('records discarded visibility dependency failures without exposing private details', async () => {
  const h = harness();
  h.api.channel = async () => {
    throw Object.assign(new Error('SQL_SENTINEL'), { code: '08006' });
  };
  const lines: string[] = [];
  const log = vi.spyOn(console, 'info').mockImplementation((line: string) => lines.push(line));
  try {
    await withReadRequestContext({ operation: 'get_message_context' }, async () => {
      expect(await h.read(principal, guildId, channelId)).toEqual({
        kind: 'denied',
        reason: 'unavailable',
      });
    });
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        boundary: 'visibility',
        dependency: 'postgres',
        sqlState: '08006',
      }),
    ]);
    expect(lines.join('\n')).not.toContain('SQL_SENTINEL');
  } finally {
    log.mockRestore();
  }
});
