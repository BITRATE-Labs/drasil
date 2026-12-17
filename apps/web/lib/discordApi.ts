import { ReadDependencyUnavailableError } from '@drasil/application';
import { fetchDiscordRead } from './discordReadRecovery';
import { readOptionalEnv, requireEnv } from './env';

const DEFAULT_DISCORD_API_BASE_URL = 'https://discord.com/api/v10';
const DISCORD_GUILD_PAGE_LIMIT = 200;
const DISCORD_MESSAGE_PAGE_LIMIT = 100;
const DISCORD_MEMBER_PAGE_LIMIT = 1000;
export const WELCOME_BOT_LIST_LIMIT = 20;

export class DiscordApiError extends Error {
  public constructor(
    public readonly status: number,
    detail: string
  ) {
    super(`Discord API request failed with ${status}: ${detail.slice(0, 200)}`);
    this.name = 'DiscordApiError';
  }
}

export interface DiscordUser {
  readonly id: string;
  readonly username: string;
  readonly bot?: boolean;
  readonly global_name?: string | null;
  readonly avatar?: string | null;
  readonly banner?: string | null;
}

export interface DiscordOAuthTokenResponse {
  readonly access_token: string;
  readonly token_type: string;
  readonly expires_in: number;
  readonly scope: string;
}

export interface DiscordGuildSummary {
  readonly id: string;
  readonly name: string;
  readonly icon: string | null;
  readonly banner?: string | null;
  readonly owner: boolean;
  readonly permissions: string;
}

export interface DiscordRole {
  readonly id: string;
  readonly name: string;
  readonly permissions: string;
  readonly position: number;
  readonly managed: boolean;
  readonly tags?: { readonly bot_id?: string };
}

export interface DiscordChannel {
  readonly thread_metadata?: { readonly archived: boolean; readonly locked: boolean };
  readonly guild_id?: string;
  readonly parent_id?: string | null;
  readonly id: string;
  readonly name: string;
  readonly type: number;
  readonly permission_overwrites?: readonly {
    readonly id: string;
    readonly type: number;
    readonly allow: string;
    readonly deny: string;
  }[];
}

export interface DiscordGuildMember {
  readonly nick?: string | null;
  readonly avatar?: string | null;
  readonly banner?: string | null;
  readonly joined_at?: string | null;
  readonly roles: readonly string[];
  readonly user?: DiscordUser;
}

export interface DiscordMessageAttachment {
  readonly id: string;
  readonly filename?: string;
  readonly url?: string;
  readonly proxy_url?: string;
  readonly content_type?: string;
  readonly size?: number;
}

export interface DiscordMessage {
  readonly id: string;
  readonly channel_id: string;
  readonly content: string;
  readonly timestamp: string;
  readonly author: DiscordUser;
  readonly attachments?: readonly DiscordMessageAttachment[];
}

export interface DiscordGuildResources {
  readonly botUser: DiscordUser;
  readonly botMember: DiscordGuildMember;
  readonly roles: readonly DiscordRole[];
  readonly channels: readonly DiscordChannel[];
}

function discordApiBaseUrl(): string {
  return (readOptionalEnv('DISCORD_API_BASE_URL') ?? DEFAULT_DISCORD_API_BASE_URL).replace(
    /\/+$/,
    ''
  );
}

async function readDiscordJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new DiscordApiError(response.status, body);
  }
  try {
    return (await response.json()) as T;
  } catch (error) {
    // Only native provider JSON decoding failures are expected unavailability.
    // SyntaxErrors from other code must retain their unexpected-error semantics.
    if (error instanceof SyntaxError) throw new ReadDependencyUnavailableError({});
    throw error;
  }
}

export function discordAvatarUrl(user: Pick<DiscordUser, 'id' | 'avatar'>): string | null {
  if (!user.avatar) {
    return null;
  }
  return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`;
}

export async function exchangeDiscordCode(args: {
  code: string;
  redirectUri: string;
}): Promise<DiscordOAuthTokenResponse> {
  const body = new URLSearchParams({
    client_id: requireEnv('DISCORD_CLIENT_ID'),
    client_secret: requireEnv('DISCORD_CLIENT_SECRET'),
    grant_type: 'authorization_code',
    code: args.code,
    redirect_uri: args.redirectUri,
  });

  const response = await fetch(`${discordApiBaseUrl()}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    cache: 'no-store',
  });
  return readDiscordJson<DiscordOAuthTokenResponse>(response);
}

export async function fetchDiscordUser(accessToken: string): Promise<DiscordUser> {
  return fetchDiscordRead(
    new URL(`${discordApiBaseUrl()}/users/@me`),
    { headers: { authorization: `Bearer ${accessToken}` }, cache: 'no-store' },
    readDiscordJson<DiscordUser>
  );
}

export async function fetchDiscordGuilds(
  accessToken: string,
  signal?: AbortSignal
): Promise<DiscordGuildSummary[]> {
  // Discord caps non-bot users at 200 guilds, so a full page is already complete.
  const url = new URL(`${discordApiBaseUrl()}/users/@me/guilds`);
  url.searchParams.set('limit', String(DISCORD_GUILD_PAGE_LIMIT));
  return fetchDiscordRead(
    url,
    { headers: { authorization: `Bearer ${accessToken}` }, cache: 'no-store', signal },
    async (response) => {
      const guilds = await readDiscordJson<DiscordGuildSummary[]>(response);
      if (
        !Array.isArray(guilds) ||
        !guilds.every(
          (guild) =>
            typeof guild?.id === 'string' &&
            isDiscordId(guild.id) &&
            (guild.icon == null || typeof guild.icon === 'string') &&
            typeof guild.name === 'string' &&
            guild.name.trim() &&
            (guild.owner == null || typeof guild.owner === 'boolean') &&
            (guild.permissions == null || typeof guild.permissions === 'string')
        )
      )
        throw new ReadDependencyUnavailableError({});
      return guilds;
    },
    { operation: 'list_guilds' }
  );
}

async function fetchBotJson<T>(path: string): Promise<T> {
  const botToken = readOptionalEnv('DRASIL_WEB_BOT_TOKEN') ?? readOptionalEnv('DISCORD_TOKEN');
  if (!botToken) {
    throw new Error(
      'DRASIL_WEB_BOT_TOKEN or DISCORD_TOKEN is required for live setup diagnostics.'
    );
  }
  return fetchDiscordRead(
    new URL(`${discordApiBaseUrl()}${path}`),
    { headers: { authorization: `Bot ${botToken}` }, cache: 'no-store' },
    readDiscordJson<T>
  );
}

export async function fetchDiscordAccount(userId: string): Promise<DiscordUser> {
  assertDiscordId(userId);
  return fetchBotJson<DiscordUser>('/users/' + userId);
}

export async function fetchDiscordBotUser(): Promise<DiscordUser> {
  return fetchBotJson<DiscordUser>('/users/@me');
}

export async function deleteBotMessage(channelId: string, messageId: string): Promise<boolean> {
  const botToken = readOptionalEnv('DRASIL_WEB_BOT_TOKEN') ?? readOptionalEnv('DISCORD_TOKEN');
  if (!botToken) {
    throw new Error('DRASIL_WEB_BOT_TOKEN or DISCORD_TOKEN is required for bot message deletion.');
  }

  const response = await fetch(
    `${discordApiBaseUrl()}/channels/${channelId}/messages/${messageId}`,
    {
      method: 'DELETE',
      headers: { authorization: `Bot ${botToken}` },
      cache: 'no-store',
    }
  );
  if (response.status === 404) {
    return false;
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Discord API request failed with ${response.status}: ${body.slice(0, 200)}`);
  }
  return true;
}

export async function fetchGuildResources(
  guildId: string,
  knownBotUser?: DiscordUser
): Promise<DiscordGuildResources> {
  const botUser = knownBotUser ?? (await fetchDiscordBotUser());
  const [botMember, roles, channels] = await Promise.all([
    fetchBotJson<DiscordGuildMember>(`/guilds/${guildId}/members/${botUser.id}`),
    fetchBotJson<DiscordRole[]>(`/guilds/${guildId}/roles`),
    fetchBotJson<DiscordChannel[]>(`/guilds/${guildId}/channels`),
  ]);

  return { botUser, botMember, roles, channels };
}

export async function fetchBotMessage(
  channelId: string,
  messageId: string
): Promise<DiscordMessage> {
  return fetchBotJson<DiscordMessage>(`/channels/${channelId}/messages/${messageId}`);
}

export async function fetchBotChannelMessages(
  channelId: string,
  limit = DISCORD_MESSAGE_PAGE_LIMIT
): Promise<DiscordMessage[]> {
  const cappedLimit = Math.max(1, Math.min(limit, 200));
  const messages: DiscordMessage[] = [];
  let before: string | null = null;

  while (messages.length < cappedLimit) {
    const pageLimit = Math.min(DISCORD_MESSAGE_PAGE_LIMIT, cappedLimit - messages.length);
    const path = new URLSearchParams({ limit: String(pageLimit) });
    if (before) {
      path.set('before', before);
    }

    const page = await fetchBotJson<DiscordMessage[]>(
      `/channels/${channelId}/messages?${path.toString()}`
    );
    messages.push(...page);
    if (page.length < pageLimit) {
      break;
    }
    before = page[page.length - 1]?.id ?? null;
    if (!before) {
      break;
    }
  }

  return messages.reverse();
}

export async function fetchDiscordGuild(guildId: string): Promise<{
  readonly id: string;
  readonly owner_id: string;
  readonly name?: string;
  readonly icon?: string | null;
}> {
  assertDiscordId(guildId);
  return fetchBotJson(`/guilds/${guildId}`);
}
export async function fetchDiscordGuildMember(
  guildId: string,
  userId: string
): Promise<DiscordGuildMember> {
  assertDiscordId(guildId);
  assertDiscordId(userId);
  return fetchBotJson(`/guilds/${guildId}/members/${userId}`);
}
export async function fetchGuildBots(
  guildId: string,
  roles: readonly DiscordRole[],
  savedId?: string | null
): Promise<DiscordUser[]> {
  const ids = [
    ...new Set([
      ...(savedId ? [savedId] : []),
      ...roles.flatMap((role) => (role.tags?.bot_id ? [role.tags.bot_id] : [])),
    ]),
  ];
  if (!ids.length) return [];
  assertDiscordId(guildId);
  const users: DiscordUser[] = [];
  // shortcut: only the first 20 bots are listed; use name search for additional bots.
  for (const id of ids.slice(0, WELCOME_BOT_LIST_LIMIT)) {
    assertDiscordId(id);
    try {
      const user = (await fetchDiscordGuildMember(guildId, id)).user;
      if (user?.bot) users.push(user);
    } catch (error) {
      if (error instanceof DiscordApiError && error.status === 404) continue;
      const unavailable =
        error instanceof ReadDependencyUnavailableError ||
        (error instanceof DiscordApiError && (error.status === 429 || error.status >= 500));
      if (!unavailable || !users.length) throw error;
      break;
    }
  }
  return users
    .filter((user): user is DiscordUser => user?.bot === true)
    .sort((a, b) => (a.global_name ?? a.username).localeCompare(b.global_name ?? b.username));
}
export async function searchGuildBots(guildId: string, query: string): Promise<DiscordUser[]> {
  assertDiscordId(guildId);
  const params = new URLSearchParams({ query, limit: String(DISCORD_MEMBER_PAGE_LIMIT) });
  const members = await fetchBotJson<DiscordGuildMember[]>(
    `/guilds/${guildId}/members/search?${params}`
  );
  return members.flatMap((member) => (member.user?.bot ? [member.user] : []));
}
export async function fetchDiscordGuildChannels(guildId: string): Promise<DiscordChannel[]> {
  assertDiscordId(guildId);
  return fetchBotJson(`/guilds/${guildId}/channels`);
}
export async function fetchDiscordGuildRoles(guildId: string): Promise<DiscordRole[]> {
  assertDiscordId(guildId);
  return fetchBotJson(`/guilds/${guildId}/roles`);
}

/** Narrow read APIs: callers cannot supply Discord paths or arbitrary URLs. */
export async function fetchDiscordChannel(channelId: string): Promise<DiscordChannel> {
  assertDiscordId(channelId);
  return fetchBotJson(`/channels/${channelId}`);
}
export interface DiscordThreadMember {
  readonly id: string;
  readonly user_id: string;
}
export async function fetchDiscordThreadMember(
  threadId: string,
  userId: string
): Promise<DiscordThreadMember> {
  assertDiscordId(threadId);
  assertDiscordId(userId);
  return fetchBotJson(`/channels/${threadId}/thread-members/${userId}`);
}
export async function fetchBotMessagePage(
  channelId: string,
  limit: number,
  before: string | null
): Promise<DiscordMessage[]> {
  assertDiscordId(channelId);
  if (before) assertDiscordId(before);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid Discord page size.');
  const params = new URLSearchParams({ limit: String(limit) });
  if (before) params.set('before', before);
  return fetchBotJson(`/channels/${channelId}/messages?${params.toString()}`);
}
export function isDiscordId(id: string): boolean {
  return /^\d{17,20}$/.test(id);
}

function assertDiscordId(id: string): void {
  if (!isDiscordId(id)) throw new Error('Invalid Discord ID.');
}

/** Exactly one source-centered page. Snapshot callers retain their recent-history API. */
export async function fetchBotChannelMessagePage({
  channelId,
  page,
  limit,
}: {
  channelId: string;
  page: { kind: 'around' | 'before' | 'after'; cursor: string };
  limit: 50;
}): Promise<DiscordMessage[]> {
  assertDiscordId(channelId);
  assertDiscordId(page.cursor);
  if (limit !== 50 || !['around', 'before', 'after'].includes(page.kind))
    throw new Error('Invalid conversation page.');
  const params = new URLSearchParams({ limit: String(limit), [page.kind]: page.cursor });
  const messages = await fetchBotJson<DiscordMessage[]>(
    `/channels/${channelId}/messages?${params.toString()}`
  );
  if (!Array.isArray(messages) || messages.length > limit)
    throw new Error('Invalid conversation page.');
  return messages;
}

/** Bounded pagination for one selected case thread. Incomplete evidence rejects admission. */
export async function fetchDiscordThreadMembers(threadId: string): Promise<DiscordThreadMember[]> {
  assertDiscordId(threadId);
  const members: DiscordThreadMember[] = [];
  let after = '';
  for (let page = 0; page < 100; page++) {
    const items = await fetchBotJson<DiscordThreadMember[]>(
      `/channels/${threadId}/thread-members?limit=100${after ? `&after=${after}` : ''}`
    );
    members.push(...items);
    if (items.length < 100) return members;
    const next = items[items.length - 1]?.user_id;
    if (!next || next === after) throw new Error('Restriction thread coverage unavailable.');
    after = next;
  }
  throw new Error('Restriction thread coverage incomplete.');
}
