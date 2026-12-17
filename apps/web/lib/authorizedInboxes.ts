import { DiscordApiError } from './discordApi';
import { mapWithConcurrency } from './mapWithConcurrency';
import { classifyReadFailure, recordReadDependency } from './readDiagnostics';
import { withReadRequestContext } from './readRequestContext';
import type { AdminSession, DiscordTokenSession } from './session';
import { createSetupDashboardService } from './setupDashboardService';
import { verifyWorkspaceIdentity, type WorkspaceAccessResult } from './workspaceAccess';

// Each guild check already makes three concurrent Discord requests.
const MAX_CONCURRENT_SERVERS = 3;
// A single slow server can use five seconds for its first attempt and recovery.
// Share a limit across the entire pass so a slow tail cannot add a timeout per batch.
const SERVER_PASS_MS = 8_000;
const unavailable = { kind: 'unavailable' } as const;

interface AuthorizedInbox<T> {
  readonly guild: Extract<WorkspaceAccessResult, { kind: 'ready' }>['guild'];
  readonly data: T;
}

export type AuthorizedInboxes<T> =
  | { readonly kind: 'ready'; readonly servers: AuthorizedInbox<T>[]; readonly unavailable: number }
  | { readonly kind: 'authentication_required' | 'access_denied' | 'unavailable' };

async function readServers<T>(
  ids: readonly string[],
  checkGuild: (id: string) => Promise<WorkspaceAccessResult>,
  read: (id: string) => Promise<T>
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(signal.reason);
    }, SERVER_PASS_MS);
  });

  try {
    return await mapWithConcurrency(ids, MAX_CONCURRENT_SERVERS, async (id) => {
      if (signal.aborted) return unavailable;
      return withReadRequestContext({ operation: 'unified_inbox', signal }, async () => {
        const start = performance.now();
        let boundary: 'authority' | 'query' = 'authority';
        try {
          const access = await Promise.race([checkGuild(id), deadline]);
          if (access.kind !== 'ready') return access;
          boundary = 'query';
          // Discord observes cancellation. An already-running query may finish later.
          const data = await Promise.race([read(id), deadline]);
          return { kind: 'ready' as const, guild: access.guild, data };
        } catch (error) {
          recordReadDependency({
            ...(signal.aborted
              ? { dependency: 'internal' as const, category: 'aborted' as const, status: null }
              : classifyReadFailure(error)),
            boundary,
            latencyMs: performance.now() - start,
            attempt: 1,
          });
          return unavailable;
        }
      });
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve candidates once, then check each server independently before reading any of its data. */
export async function loadAuthorizedInboxes<T>(
  session: AdminSession,
  token: DiscordTokenSession,
  read: (guildId: string) => Promise<T>
): Promise<AuthorizedInboxes<T>> {
  try {
    const identity = await withReadRequestContext({ operation: 'list_guilds' }, () =>
      verifyWorkspaceIdentity(session, token)
    );
    if (identity.kind !== 'ready') return { kind: identity.kind };

    // The directory has a longer deadline than individual server reads. Keep those budgets separate.
    const directory = await createSetupDashboardService().listManageableGuilds(token.accessToken);
    const installed = directory.filter((guild) => guild.readiness !== 'not_installed');
    const ids = [...new Set(installed.map((guild) => guild.id))];
    const results = await readServers(ids, identity.checkGuild, read);
    if (Math.min(session.expiresAt, token.expiresAt) <= Date.now())
      return { kind: 'authentication_required' };
    const servers: AuthorizedInbox<T>[] = [];
    let unavailable = 0;
    for (const result of results) {
      if (result.kind === 'ready') servers.push({ guild: result.guild, data: result.data });
      if (result.kind === 'unavailable') unavailable++;
    }
    return { kind: 'ready', servers, unavailable };
  } catch (error) {
    if (error instanceof DiscordApiError) {
      if (error.status === 401) return { kind: 'authentication_required' };
      if (error.status === 403) return { kind: 'access_denied' };
    }
    return { kind: 'unavailable' };
  }
}
