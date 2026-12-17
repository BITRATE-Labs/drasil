import { DiscordApiError } from './discordApi';
import { mapWithConcurrency } from './mapWithConcurrency';
import { classifyReadFailure, recordReadDependency } from './readDiagnostics';
import { withReadCorrelation, withReadRequestContext } from './readRequestContext';
import type { AdminSession, DiscordTokenSession } from './session';
import { createSetupDashboardService } from './setupDashboardService';
import { verifyWorkspaceIdentity, type WorkspaceAccessResult } from './workspaceAccess';

// Each server needs three Discord reads. Keep the page bounded even on healthy connections.
const MAX_CONCURRENT_SERVERS = 3;
const SERVERS_PER_PAGE = 12;
const INBOX_DEADLINE_MS = 8_000;
const unavailable = { kind: 'unavailable' } as const;

interface AuthorizedInbox<T> {
  readonly guild: Extract<WorkspaceAccessResult, { kind: 'ready' }>['guild'];
  readonly data: T;
}

export type AuthorizedInboxes<T> =
  | {
      readonly kind: 'ready';
      readonly servers: AuthorizedInbox<T>[];
      readonly unavailable: number;
      readonly nextStart?: number;
    }
  | { readonly kind: 'authentication_required' | 'access_denied' | 'unavailable' };

// Discord observes cancellation. Database queries can finish later, but never hold up the page.
function inboxDeadline() {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(signal.reason);
    }, INBOX_DEADLINE_MS);
  });
  return {
    signal,
    waitFor: <T>(work: Promise<T>) => Promise.race([work, timeout]),
    clear: () => clearTimeout(timer),
  };
}

async function readServers<T>(
  ids: readonly string[],
  checkGuild: (id: string) => Promise<WorkspaceAccessResult>,
  read: (id: string) => Promise<T>,
  { signal, waitFor }: ReturnType<typeof inboxDeadline>
) {
  return mapWithConcurrency(ids, MAX_CONCURRENT_SERVERS, async (id) => {
    if (signal.aborted) return { kind: 'unchecked' } as const;
    return withReadRequestContext({ operation: 'unified_inbox', signal }, async () => {
      const start = performance.now();
      let boundary: 'authority' | 'query' = 'authority';
      try {
        const access = await waitFor(checkGuild(id));
        if (access.kind !== 'ready') return access;
        boundary = 'query';
        const data = await waitFor(read(id));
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
}

/** Directory positions select candidates only. Every visit still checks live authority. */
export function loadAuthorizedInboxes<T>(
  session: AdminSession,
  token: DiscordTokenSession,
  read: (guildId: string) => Promise<T>,
  start = 0
): Promise<AuthorizedInboxes<T>> {
  return withReadCorrelation(() => loadPage(session, token, read, start));
}

function collectPage<T>(
  results: Awaited<ReturnType<typeof readServers<T>>>,
  start: number,
  total: number
): AuthorizedInboxes<T> {
  const servers: AuthorizedInbox<T>[] = [];
  let unavailable = 0;
  let nextStart = start;
  for (const result of results) {
    if (result.kind === 'unchecked') break;
    nextStart++;
    if (result.kind === 'ready') servers.push({ guild: result.guild, data: result.data });
    if (result.kind === 'unavailable') unavailable++;
  }
  return {
    kind: 'ready',
    servers,
    unavailable,
    ...(nextStart < total ? { nextStart } : {}),
  };
}

async function loadPage<T>(
  session: AdminSession,
  token: DiscordTokenSession,
  read: (guildId: string) => Promise<T>,
  start: number
): Promise<AuthorizedInboxes<T>> {
  const deadline = inboxDeadline();
  const { signal, waitFor } = deadline;
  try {
    const identity = await withReadRequestContext({ operation: 'unified_inbox', signal }, () =>
      waitFor(verifyWorkspaceIdentity(session, token))
    );
    if (identity.kind !== 'ready') return { kind: identity.kind };

    // Keep the list's longer first attempt, within the same overall deadline.
    const directory = await waitFor(
      createSetupDashboardService().listManageableGuilds(token.accessToken, signal)
    );
    const installed = directory.filter((guild) => guild.readiness !== 'not_installed');
    const ids = [...new Set(installed.map((guild) => guild.id))];
    const page = ids.slice(start, start + SERVERS_PER_PAGE);
    const results = await readServers(page, identity.checkGuild, read, deadline);
    if (Math.min(session.expiresAt, token.expiresAt) <= Date.now())
      return { kind: 'authentication_required' };

    return collectPage(results, start, ids.length);
  } catch (error) {
    if (error instanceof DiscordApiError) {
      if (error.status === 401) return { kind: 'authentication_required' };
      if (error.status === 403) return { kind: 'access_denied' };
    }
    return unavailable;
  } finally {
    deadline.clear();
  }
}
