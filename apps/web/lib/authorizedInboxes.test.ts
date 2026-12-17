import { beforeEach, expect, it, vi } from 'vitest';
import { loadAuthorizedInboxes } from './authorizedInboxes';
import { DiscordApiError, fetchDiscordGuilds } from './discordApi';

const state = vi.hoisted(() => ({ directory: vi.fn(), identity: vi.fn(), authority: vi.fn() }));
vi.mock('./setupDashboardService', () => ({
  createSetupDashboardService: () => ({ listManageableGuilds: state.directory }),
}));
vi.mock('./discordApi', async (original) => ({
  ...(await original<typeof import('./discordApi')>()),
  fetchDiscordUser: state.identity,
}));
vi.mock('./application/adapters/authority', async (original) => ({
  ...(await original<typeof import('./application/adapters/authority')>()),
  loadFreshGuildAuthority: state.authority,
}));

const session = {
  userId: 'actor',
  username: 'Moderator',
  avatarUrl: null,
  issuedAt: 0,
  expiresAt: Date.now() + 3_600_000,
};
const token = { accessToken: 'controlled', expiresAt: session.expiresAt };
const first = '910000000000000041';
const second = '910000000000000042';
const third = '910000000000000043';
const candidate = (id: string, readiness = 'ready') => ({ id, name: 'Directory name', readiness });

function authority(guildId: string, permissions = '32') {
  return {
    kind: 'available',
    value: {
      guild: { id: guildId, name: 'Current name', icon: null },
      actor: {
        guildId,
        userId: session.userId,
        present: true,
        owner: false,
        permissions,
        roleIds: [],
      },
    },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  state.identity.mockResolvedValue({ id: session.userId });
  state.directory.mockResolvedValue([candidate(first), candidate(second)]);
  state.authority.mockImplementation(async (id: string) => authority(id));
});

it('checks identity once and reads each installed server once, including incomplete setup', async () => {
  state.directory.mockResolvedValue([
    candidate(first),
    candidate(second, 'needs_setup'),
    candidate(second),
    candidate(third, 'not_installed'),
  ]);
  const read = vi.fn(async (id: string) => (id === first ? [1] : []));

  expect(await loadAuthorizedInboxes(session, token, read)).toEqual({
    kind: 'ready',
    servers: [
      { guild: { id: first, name: 'Current name', icon: null }, data: [1] },
      { guild: { id: second, name: 'Current name', icon: null }, data: [] },
    ],
    unavailable: 0,
  });
  expect(state.identity.mock.calls).toEqual([[token.accessToken]]);
  expect(state.directory.mock.calls).toEqual([[token.accessToken]]);
  expect(state.authority.mock.calls).toEqual([
    [first, session.userId],
    [second, session.userId],
  ]);
  expect(read.mock.calls).toEqual([[first], [second]]);
});

it('rechecks revoked permissions and membership on every visit before reading inboxes', async () => {
  const read = vi.fn(async () => ['private']);
  await loadAuthorizedInboxes(session, token, read);
  read.mockClear();
  state.authority
    .mockResolvedValueOnce(authority(first, '0'))
    .mockResolvedValueOnce({ kind: 'missing', source: 'member' });
  expect(await loadAuthorizedInboxes(session, token, read)).toEqual({
    kind: 'ready',
    servers: [],
    unavailable: 0,
  });
  expect(read).not.toHaveBeenCalled();
  expect(state.identity).toHaveBeenCalledTimes(2);
});

it('counts failed checks and failed data reads without exposing their servers or errors', async () => {
  state.directory.mockResolvedValue([candidate(first), candidate(second), candidate(third)]);
  state.authority.mockResolvedValueOnce({ kind: 'missing', source: 'guild' });
  const read = vi.fn(async (id: string) => {
    if (id === second) throw new Error('Private information');
    return ['available'];
  });
  expect(await loadAuthorizedInboxes(session, token, read)).toEqual({
    kind: 'ready',
    servers: [{ guild: { id: third, name: 'Current name', icon: null }, data: ['available'] }],
    unavailable: 2,
  });
  expect(read).not.toHaveBeenCalledWith(first);
});

it('rejects mismatched identities before looking up any server', async () => {
  state.identity.mockResolvedValue({ id: 'another' });
  const read = vi.fn();
  expect(await loadAuthorizedInboxes(session, token, read)).toEqual({ kind: 'access_denied' });
  expect(state.directory).not.toHaveBeenCalled();
  expect(state.authority).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ['identity', 401, 'authentication_required'],
  ['identity', 503, 'unavailable'],
  ['directory', 401, 'authentication_required'],
  ['directory', 403, 'access_denied'],
  ['directory', 503, 'unavailable'],
] as const)('handles %s failure %s without reading server data', async (source, status, kind) => {
  state[source].mockRejectedValue(new DiscordApiError(status, 'Private information'));
  const read = vi.fn();
  expect(await loadAuthorizedInboxes(session, token, read)).toEqual({ kind });
  expect(state.authority).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('keeps server reads bounded while preserving directory order', async () => {
  const ids = Array.from({ length: 8 }, (_, i) => String(910000000000000050n + BigInt(i)));
  state.directory.mockResolvedValue(ids.map((id) => candidate(id)));
  let active = 0;
  let peak = 0;
  const result = await loadAuthorizedInboxes(session, token, async (id) => {
    active++;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active--;
    return id;
  });
  expect(peak).toBe(3);
  expect(result.kind === 'ready' && result.servers.map(({ data }) => data)).toEqual(ids);
});

it('allows the full server list to arrive after the shorter individual read deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const fetchList = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    return Response.json([{ id: first, name: 'Server', permissions: '32' }]);
  });
  vi.stubGlobal('fetch', fetchList);
  state.directory.mockImplementationOnce(async (token: string) =>
    (await fetchDiscordGuilds(token)).map((guild) => candidate(guild.id))
  );
  try {
    const pending = loadAuthorizedInboxes(session, token, async () => []);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ kind: 'ready', servers: [{ guild: { id: first } }] });
    expect(fetchList).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('discards private results if the session expires while loading', async () => {
  vi.useFakeTimers();
  try {
    const result = await loadAuthorizedInboxes(session, token, async () => {
      vi.setSystemTime(session.expiresAt);
      return ['private'];
    });
    expect(result).toEqual({ kind: 'authentication_required' });
  } finally {
    vi.useRealTimers();
  }
});
