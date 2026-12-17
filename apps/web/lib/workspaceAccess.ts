import { ReadDependencyUnavailableError, type AuthorityFacts } from '@drasil/application';
import {
  BotGuildAccessDeniedError,
  loadFreshGuildAuthority,
} from './application/adapters/authority';
import { DiscordApiError, fetchDiscordUser, isDiscordId } from './discordApi';
import { canManageGuild } from './discordPermissions';
import { recordReadDependency } from './readDiagnostics';
import { withReadRequestContext } from './readRequestContext';
import type { AdminSession, DiscordTokenSession } from './session';

type AccessFailure =
  | { readonly kind: 'authentication_required' }
  | { readonly kind: 'access_denied' }
  | {
      readonly kind: 'unavailable';
      readonly retryAfterSeconds?: number;
      readonly botAccessMissing?: true;
    };

export type WorkspaceAccessResult =
  | {
      readonly kind: 'ready';
      readonly guild: { readonly id: string; readonly name: string; readonly icon?: string | null };
      readonly actor: AuthorityFacts;
    }
  | AccessFailure;

function accessFailure(error: unknown, source?: 'identity'): AccessFailure {
  recordReadDependency({
    dependency:
      error instanceof DiscordApiError || error instanceof ReadDependencyUnavailableError
        ? 'discord'
        : 'internal',
    category: error instanceof DiscordApiError ? 'http_client_error' : 'unknown',
    boundary: 'authority',
    source,
    status: error instanceof DiscordApiError ? error.status : null,
    latencyMs: null,
    attempt: 1,
  });
  if (error instanceof DiscordApiError) {
    if (source === 'identity' && error.status === 401) return { kind: 'authentication_required' };
    if (error instanceof BotGuildAccessDeniedError)
      return { kind: 'unavailable', botAccessMissing: true };
    return { kind: 'unavailable' };
  }
  if (error instanceof ReadDependencyUnavailableError) {
    const retry = error.retryAfterSeconds;
    return {
      kind: 'unavailable',
      ...(typeof retry === 'number' && Number.isFinite(retry) && retry > 0 && retry <= 60
        ? { retryAfterSeconds: Math.ceil(retry) }
        : {}),
    };
  }
  // Unexpected failures remain exceptions, with no provider text or private identifiers.
  throw new Error('Unable to verify workspace access.');
}

async function loadVerifiedGuildAccess(
  guildId: string,
  userId: string
): Promise<WorkspaceAccessResult> {
  if (!isDiscordId(guildId)) return { kind: 'access_denied' };
  try {
    const authority = await loadFreshGuildAuthority(guildId, userId);
    if (authority.kind === 'missing') {
      if (authority.source === 'member') return { kind: 'access_denied' };
      if (authority.source === 'guild') return { kind: 'unavailable', botAccessMissing: true };
      return { kind: 'unavailable' };
    }
    const { guild, actor } = authority.value;
    if (
      guild.id !== guildId ||
      actor.guildId !== guildId ||
      actor.userId !== userId ||
      !actor.present ||
      !canManageGuild(actor.permissions, actor.owner)
    )
      return { kind: 'access_denied' };
    return {
      kind: 'ready',
      guild: { id: guild.id, name: guild.name || 'Selected server', icon: guild.icon },
      actor,
    };
  } catch (error) {
    return accessFailure(error);
  }
}

type WorkspaceIdentity =
  | AccessFailure
  | {
      readonly kind: 'ready';
      readonly checkGuild: (guildId: string) => Promise<WorkspaceAccessResult>;
    };

/** Bind one request to the signed-in Discord user. Each guild check still reads live authority. */
export async function verifyWorkspaceIdentity(
  session: AdminSession,
  token: DiscordTokenSession
): Promise<WorkspaceIdentity> {
  const expiresAt = Math.min(session.expiresAt, token.expiresAt);
  if (expiresAt <= Date.now()) return { kind: 'authentication_required' };
  try {
    const identity = await fetchDiscordUser(token.accessToken);
    if (!identity || typeof identity.id !== 'string' || !identity.id)
      return { kind: 'unavailable' };
    if (identity.id !== session.userId) return { kind: 'access_denied' };
    return {
      kind: 'ready',
      async checkGuild(guildId) {
        if (expiresAt <= Date.now()) return { kind: 'authentication_required' };
        return loadVerifiedGuildAccess(guildId, identity.id);
      },
    };
  } catch (error) {
    return accessFailure(error, 'identity');
  }
}

export async function loadWorkspaceAccess(
  guildId: string,
  session: AdminSession | null,
  token: DiscordTokenSession | null
): Promise<WorkspaceAccessResult> {
  if (!session || !token || session.expiresAt <= Date.now() || token.expiresAt <= Date.now())
    return { kind: 'authentication_required' };
  if (!isDiscordId(guildId)) return { kind: 'access_denied' };
  return withReadRequestContext({ operation: 'selected_workspace_read' }, async () => {
    const identity = await verifyWorkspaceIdentity(session, token);
    return identity.kind === 'ready' ? identity.checkGuild(guildId) : identity;
  });
}
