import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemberProfile } from '@drasil/contracts';
import { DiscordApiError, fetchDiscordAccount, fetchDiscordGuildMember } from './discordApi';
import { loadDiscordPerson } from './memberDirectory';
import { memberPresenceText, parseMemberId } from './memberCard';
import { fixtureMemberProfile } from './memberProfileFixtures';

const readProfile = vi.hoisted(() =>
  vi.fn<(server: string, user: string) => Promise<MemberProfile | null>>()
);
vi.mock('./memberProfileDataAdapter', () => ({
  createMemberProfileDataAdapter: () => ({ getMemberProfile: readProfile }),
}));
vi.mock('./discordApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./discordApi')>()),
  fetchDiscordAccount: vi.fn(),
  fetchDiscordGuildMember: vi.fn(),
}));

const guild = '910000000000000080';
const other = '910000000000000081';
const member = vi.mocked(fetchDiscordGuildMember);
const account = vi.mocked(fetchDiscordAccount);
let counter = 10;
let id: string;
function history(server = guild): MemberProfile {
  const source = fixtureMemberProfile('guild-1', 'user-100')!;
  return {
    ...source,
    guildId: server,
    userId: id,
    identity: { ...source.identity, id, displayLabel: 'Saved name', avatarUrl: null },
  };
}

describe('member profiles', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    id = '9100000000000000' + ++counter;
    readProfile.mockResolvedValue(null);
  });
  afterEach(() => vi.useRealTimers());

  it('accepts only complete member mentions or IDs for a lookup', () => {
    for (const input of ['  ' + id, '<@' + id + '>', '<@!' + id + '>'])
      expect(parseMemberId(input)).toBe(id);
    for (const input of [
      '<#' + id + '>',
      '<@&' + id + '>',
      '@' + id,
      '12345',
      'about ' + id,
      '<@' + id,
      id + '>',
    ])
      expect(parseMemberId(input)).toBeNull();
  });

  it('rejects invalid routes and ignores a mismatched stored identity before Discord lookup', async () => {
    expect(await loadDiscordPerson(guild, 'not-a-member')).toEqual({ kind: 'not_found' });
    expect(await loadDiscordPerson('server', id)).toEqual({ kind: 'not_found' });
    expect(readProfile).not.toHaveBeenCalled();
    readProfile.mockResolvedValueOnce(history(other));
    expect(await loadDiscordPerson(guild, id)).toEqual({ kind: 'not_found' });
    const saved = history();
    readProfile.mockResolvedValueOnce({ ...saved, identity: { ...saved.identity, id: other } });
    expect(await loadDiscordPerson(guild, id)).toEqual({ kind: 'not_found' });
    expect(member).not.toHaveBeenCalled();
    expect(account).not.toHaveBeenCalled();
  });

  it('does not resolve an unrecorded account globally or confuse an outage with an absence', async () => {
    member
      .mockRejectedValueOnce(new DiscordApiError(404, 'Unknown member'))
      .mockRejectedValueOnce(new DiscordApiError(429, 'Slow down'))
      .mockResolvedValueOnce({ user: { id: other, username: 'wrong account' }, roles: [] });
    expect(await loadDiscordPerson(guild, id)).toEqual({ kind: 'not_found' });
    expect(await loadDiscordPerson(guild, id)).toEqual({ kind: 'unavailable' });
    expect(await loadDiscordPerson(guild, id)).toEqual({ kind: 'unavailable' });
    expect(account).not.toHaveBeenCalled();
  });

  it('reads one current member without storing a roster entry or reusing an old membership check', async () => {
    member
      .mockResolvedValueOnce({
        roles: [],
        nick: 'Rowan',
        user: { id, username: 'rowan', avatar: 'old' },
      })
      .mockRejectedValueOnce(new DiscordApiError(404, 'Unknown member'));
    account.mockResolvedValue({ id, username: 'rowan', avatar: 'portrait', banner: 'sky' });
    const result = await loadDiscordPerson(guild, id);
    expect(result).toMatchObject({
      kind: 'ready',
      history: null,
      card: {
        recorded: false,
        identity: {
          id,
          displayLabel: 'Rowan',
          avatarUrl: 'https://cdn.discordapp.com/avatars/' + id + '/portrait.png?size=128',
        },
        bannerUrl: 'https://cdn.discordapp.com/banners/' + id + '/sky.webp?size=512',
        recentCases: [],
      },
    });
    expect(await loadDiscordPerson(guild, id)).toEqual({ kind: 'not_found' });
    expect(account).toHaveBeenCalledTimes(1);
  });

  it('reuses artwork for a verified member but checks membership on every visit', async () => {
    member.mockResolvedValue({ roles: [], user: { id, username: 'rowan' } });
    account.mockResolvedValue({ id, username: 'rowan', banner: 'sky' });
    for (let i = 0; i < 2; i++) {
      expect(await loadDiscordPerson(guild, id)).toMatchObject({
        kind: 'ready',
        card: { recorded: false, bannerUrl: expect.stringContaining('/sky.webp') },
      });
    }
    member.mockRejectedValueOnce(new DiscordApiError(404, 'Unknown member'));
    expect(await loadDiscordPerson(guild, id)).toEqual({ kind: 'not_found' });
    expect(member).toHaveBeenCalledTimes(3);
    expect(account).toHaveBeenCalledTimes(1);
  });

  it('shares in-flight artwork, keeps server nicknames separate and refreshes stored history independently', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    readProfile.mockImplementation(async (server) => history(server));
    member.mockImplementation(async (server) => ({
      user: { id, username: 'river' },
      nick: server === guild ? 'River' : 'Fern',
      roles: [],
      avatar: 'portrait',
      banner: 'flag',
    }));
    const [first, second] = await Promise.all([
      loadDiscordPerson(guild, id),
      loadDiscordPerson(guild, id),
    ]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      kind: 'ready',
      card: {
        recorded: true,
        identity: {
          displayLabel: 'River',
          avatarUrl:
            'https://cdn.discordapp.com/guilds/' +
            guild +
            '/users/' +
            id +
            '/avatars/portrait.webp?size=128',
        },
        bannerUrl:
          'https://cdn.discordapp.com/guilds/' +
          guild +
          '/users/' +
          id +
          '/banners/flag.webp?size=512',
      },
    });
    expect(member).toHaveBeenCalledTimes(1);
    expect(await loadDiscordPerson(other, id)).toMatchObject({
      card: { identity: { displayLabel: 'Fern' } },
    });
    readProfile.mockResolvedValueOnce({ ...history(), cases: [], reports: [] });
    const result = await loadDiscordPerson(guild, id);
    expect(result).toMatchObject({
      card: { identity: { displayLabel: 'River' }, recentCases: [], recentReports: [] },
    });
    expect(readProfile).toHaveBeenCalledTimes(4);
    expect(member).toHaveBeenCalledTimes(3);
    expect(account).not.toHaveBeenCalled();
  });

  it.each([
    ['banned', 'Ban recorded'],
    ['kicked', 'Kick recorded'],
  ] as const)(
    'distinguishes a saved %s outcome from current membership',
    async (outcome, label) => {
      readProfile.mockResolvedValue({ ...history(), presenceState: outcome });
      member
        .mockRejectedValueOnce(new DiscordApiError(404, 'Unknown member'))
        .mockRejectedValueOnce(new DiscordApiError(503, 'Offline'))
        .mockResolvedValue({ user: { id, username: 'fern' }, roles: [] });
      account.mockRejectedValue(new Error('No live profile'));
      for (const current of ['Not in server', 'Current membership unavailable', 'In server']) {
        const result = await loadDiscordPerson(guild, id);
        if (result.kind !== 'ready') throw Error('Profile missing');
        expect(result.card.recordedOutcome).toBe(outcome);
        expect(memberPresenceText(result.card.presenceState, result.card.recordedOutcome)).toBe(
          label + ' · ' + current
        );
      }
    }
  );

  it('rechecks departures, unavailable membership and rejoins despite saved activity and cached artwork', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    readProfile.mockResolvedValue({ ...history(), presenceState: 'in_server' });
    member
      .mockRejectedValueOnce(new DiscordApiError(404, 'Unknown member'))
      .mockRejectedValueOnce(new DiscordApiError(503, 'Offline'))
      .mockResolvedValue({ user: { id, username: 'moss' }, nick: 'Moss', roles: [] });
    account.mockResolvedValue({ id, username: 'moss', banner: 'sunset' });
    const read = () => loadDiscordPerson(guild, id);
    expect(await read()).toMatchObject({
      card: { presenceState: 'left_or_removed', recordedOutcome: null },
    });
    expect(await read()).toMatchObject({ card: { presenceState: 'unknown' } });
    expect(await read()).toMatchObject({
      card: { presenceState: 'in_server', identity: { displayLabel: 'Moss' } },
    });
    expect(member).toHaveBeenCalledTimes(3);
    expect(account).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 301000);
    await read();
    expect(account).toHaveBeenCalledTimes(2);
  });

  it('shows the saved identity when Discord is down, then recovers for a former member without exposing report text', async () => {
    const saved = history();
    readProfile.mockResolvedValue(saved);
    member.mockRejectedValue(new DiscordApiError(404, 'Unknown member'));
    account
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce({ id, username: 'new-name', avatar: 'bad/asset', banner: '../bad' });
    expect(await loadDiscordPerson(guild, id)).toMatchObject({
      kind: 'ready',
      card: { identity: { displayLabel: 'Saved name' } },
    });
    const result = await loadDiscordPerson(guild, id);
    expect(result).toMatchObject({
      kind: 'ready',
      card: { identity: { displayLabel: 'new-name', avatarUrl: null }, bannerUrl: null },
    });
    if (result.kind !== 'ready') throw Error('Profile missing');
    expect(result.card.recentCases.length).toBeGreaterThan(0);
    expect(Object.keys(result.card.recentCases[0]).sort()).toEqual([
      'createdAt',
      'id',
      'latestDetectionType',
      'status',
    ]);
    expect(result.card).not.toHaveProperty('membership');
    for (const report of result.card.recentReports) expect(report).not.toHaveProperty('summary');
    for (const detection of result.card.recentDetections)
      expect(detection).not.toHaveProperty('reasons');
  });
});
