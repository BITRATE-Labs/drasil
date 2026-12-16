import type { CaseUserIdentity, MemberProfile } from '@drasil/contracts';
import {
  fetchDiscordAccount,
  fetchDiscordGuildMember,
  discordAvatarUrl,
  DiscordApiError,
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
  unavailable: boolean;
}
const cache = new Map<string, { profile: DiscordProfile; expiresAt: number }>();
const inFlight = new Map<string, Promise<Lookup>>();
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

// Only open a global profile for a person known in this guild, or just verified as a member.
async function lookup(guildId: string, userId: string, recorded: boolean): Promise<Lookup> {
  const member = await fetchDiscordGuildMember(guildId, userId).catch((error: unknown) =>
    error instanceof DiscordApiError && error.status === 404 ? null : undefined
  );
  if (member?.user && member.user.id !== userId) return { profile: null, unavailable: true };
  const local = matchingAccount(member?.user, userId) ? member.user : null;
  if (!recorded && !local) return { profile: null, unavailable: member !== null };
  const guildBanner = validHash(member?.banner);
  const account =
    !local || (!guildBanner && local.banner === undefined)
      ? await fetchDiscordAccount(userId).catch(() => null)
      : null;
  const person = matchingAccount(account, userId) ? account : local;
  if (!person) return { profile: null, unavailable: true };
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
    profile: {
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
    },
    unavailable: false,
  };
}

// Cache only presentation data, never permissions, membership, evidence or decisions.
async function readIdentity(guildId: string, userId: string, recorded: boolean): Promise<Lookup> {
  const key = [guildId, userId, recorded].join(':');
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now())
    return { profile: cached.profile, unavailable: false };
  const running = inFlight.get(key);
  if (running) return running;
  const pending = lookup(guildId, userId, recorded)
    .then((result) => {
      if (result.profile && recorded) {
        if (cache.size >= cacheLimit) cache.delete(cache.keys().next().value!);
        cache.set(key, { profile: result.profile, expiresAt: Date.now() + cacheLifetimeMs });
      }
      return result;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, pending);
  return pending;
}

export type PersonResult =
  | { kind: 'ready'; card: MemberCard; history: MemberProfile | null }
  | { kind: 'not_found' | 'unavailable' };

export async function loadDiscordPerson(guildId: string, userId: string): Promise<PersonResult> {
  if (![guildId, userId].every((value) => /^\d{17,20}$/.test(value))) return { kind: 'not_found' };
  const history = await createMemberProfileDataAdapter().getMemberProfile(guildId, userId);
  if (
    history &&
    (history.guildId !== guildId || history.userId !== userId || history.identity.id !== userId)
  )
    return { kind: 'not_found' };
  const { profile, unavailable } = await readIdentity(guildId, userId, Boolean(history));
  const identity = profile?.identity ?? history?.identity;
  if (!identity) return { kind: unavailable ? 'unavailable' : 'not_found' };
  const card = memberCard(guildId, userId, identity, profile?.bannerUrl ?? null, history);
  return { kind: 'ready', card, history };
}
