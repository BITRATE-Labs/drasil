import type { CaseUserIdentity, MemberProfile } from '@drasil/contracts';
import {
  fetchDiscordAccount,
  fetchDiscordGuildMember,
  isDiscordId,
  discordAvatarUrl,
  DiscordApiError,
  type DiscordGuildMember,
  type DiscordUser,
} from './discordApi';
import { createMemberProfileDataAdapter } from './memberProfileDataAdapter';
import { memberCard, type MemberCard } from './memberCard';

const cacheLimit = 256;
const cacheLifetimeMs = 5 * 60 * 1000;
interface DiscordProfile {
  identity: CaseUserIdentity;
  bannerUrl: string | null;
}
interface Lookup {
  profile: DiscordProfile | null;
  presence: 'in_server' | 'left_or_removed' | 'unknown';
}
// Next loads the profile panel route and the full page in separate module graphs.
// Share artwork and pending reads in the same worker, never a settled membership result.
const worker = globalThis as typeof globalThis & {
  drasilMemberArtwork?: Map<string, { account: DiscordUser; expiresAt: number }>;
  drasilMemberReads?: Map<string, Promise<Lookup>>;
};
const cache = (worker.drasilMemberArtwork ??= new Map());
const inFlight = (worker.drasilMemberReads ??= new Map());
const validHash = (value?: string | null) =>
  typeof value === 'string' && /^[\w-]{1,128}$/.test(value) ? value : null;

function matchingAccount(
  account: DiscordUser | null | undefined,
  userId: string
): account is DiscordUser {
  return (
    account?.id === userId && typeof account.username === 'string' && !!account.username.trim()
  );
}

// Only called after confirming current membership or finding server-local history.
// Cache artwork and display fields, never eligibility to open the profile.
async function readAccount(guildId: string, userId: string): Promise<DiscordUser | null> {
  const key = guildId + ':' + userId;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.account;
  const account = await fetchDiscordAccount(userId).catch(() => null);
  if (!matchingAccount(account, userId)) return null;
  const { id, username, global_name, avatar, banner } = account;
  cache.delete(key);
  if (cache.size >= cacheLimit) cache.delete(cache.keys().next().value!);
  cache.set(key, {
    account: { id, username, global_name, avatar, banner },
    expiresAt: Date.now() + cacheLifetimeMs,
  });
  return account;
}

// Only open a global profile for a person known in this guild, or just verified as a member.

function needsAccountProfile(local: DiscordUser | null, guildBanner: string | null | undefined) {
  return !local || (!guildBanner && local.banner === undefined);
}
function matchesHistory(history: MemberProfile, guildId: string, userId: string) {
  return history.guildId === guildId && history.userId === userId && history.identity.id === userId;
}

async function lookup(guildId: string, userId: string, recorded: boolean): Promise<Lookup> {
  const member = await fetchDiscordGuildMember(guildId, userId).catch((error: unknown) =>
    error instanceof DiscordApiError && error.status === 404 ? null : undefined
  );
  if (member?.user && member.user.id !== userId) return { profile: null, presence: 'unknown' };
  const local = matchingAccount(member?.user, userId) ? member.user : null;
  const presence = local ? 'in_server' : member === null ? 'left_or_removed' : 'unknown';
  if (!recorded && !local) return { profile: null, presence };
  const guildBanner = validHash(member?.banner);
  const account = needsAccountProfile(local, guildBanner)
    ? await readAccount(guildId, userId)
    : null;
  const person = account ?? local;
  return {
    profile: person ? displayProfile(guildId, person, member, guildBanner) : null,
    presence,
  };
}

function displayProfile(
  guildId: string,
  person: DiscordUser,
  member: DiscordGuildMember | null | undefined,
  guildBanner: string | null
): DiscordProfile {
  const userId = person.id;
  const server = 'https://cdn.discordapp.com/guilds/' + guildId + '/users/' + userId;
  const localAvatar = validHash(member?.avatar);
  const globalBanner = validHash(person.banner);
  const nickname = typeof member?.nick === 'string' ? member.nick.trim() || null : null;
  const globalName =
    typeof person.global_name === 'string' ? person.global_name.trim() || null : null;
  const displayName = nickname ?? globalName ?? person.username;
  const avatarUrl = localAvatar
    ? server + '/avatars/' + localAvatar + '.webp?size=128'
    : discordAvatarUrl({ id: userId, avatar: validHash(person.avatar) });
  const bannerUrl = guildBanner
    ? server + '/banners/' + guildBanner + '.webp?size=512'
    : globalBanner
      ? 'https://cdn.discordapp.com/banners/' + userId + '/' + globalBanner + '.webp?size=512'
      : null;
  return {
    identity: {
      id: userId,
      username: person.username,
      nickname,
      globalName,
      displayName,
      displayLabel: displayName,
      avatarUrl,
    },
    bannerUrl,
  };
}

// Coalesce simultaneous opens without carrying presence over to a subsequent visit.
async function readIdentity(guildId: string, userId: string, recorded: boolean): Promise<Lookup> {
  const key = [guildId, userId, recorded].join(':');
  const running = inFlight.get(key);
  if (running) return running;
  const pending = lookup(guildId, userId, recorded).finally(() => inFlight.delete(key));
  inFlight.set(key, pending);
  return pending;
}

export type PersonResult =
  | { kind: 'ready'; card: MemberCard; history: MemberProfile | null }
  | { kind: 'not_found' | 'unavailable' };

export async function loadDiscordPerson(
  guildId: string,
  userId: string,
  mode: 'live' | 'history' = 'live'
): Promise<PersonResult> {
  if (![guildId, userId].every(isDiscordId)) return { kind: 'not_found' };
  const history = await createMemberProfileDataAdapter().getMemberProfile(guildId, userId);

  if (history && !matchesHistory(history, guildId, userId)) return { kind: 'not_found' };
  if (mode === 'history' && !history) return { kind: 'not_found' };
  const { profile, presence } =
    mode === 'history'
      ? { profile: null, presence: 'unknown' as const }
      : await readIdentity(guildId, userId, Boolean(history));
  const identity = profile?.identity ?? history?.identity;
  if (!identity) return { kind: presence === 'left_or_removed' ? 'not_found' : 'unavailable' };
  const card = memberCard(guildId, userId, identity, profile?.bannerUrl ?? null, history, presence);
  return { kind: 'ready', card, history };
}
