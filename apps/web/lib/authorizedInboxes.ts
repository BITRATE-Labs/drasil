import { DiscordApiError } from './discordApi';
import { mapWithConcurrency } from './mapWithConcurrency';
import { withReadRequestContext } from './readRequestContext';
import type { AdminSession, DiscordTokenSession } from './session';
import { createSetupDashboardService } from './setupDashboardService';
import { verifyWorkspaceIdentity, type WorkspaceAccessResult } from './workspaceAccess';

// Each guild check already makes three concurrent Discord requests.
const MAX_CONCURRENT_SERVERS = 3;

interface AuthorizedInbox<T> {
  readonly guild: Extract<WorkspaceAccessResult, { kind: 'ready' }>['guild'];
  readonly data: T;
}

export type AuthorizedInboxes<T> =
  | { readonly kind: 'ready'; readonly servers: AuthorizedInbox<T>[]; readonly unavailable: number }
  | { readonly kind: 'authentication_required' | 'access_denied' | 'unavailable' };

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
    const results = await mapWithConcurrency(ids, MAX_CONCURRENT_SERVERS, async (id) => {
      try {
        const access = await withReadRequestContext({ operation: 'selected_workspace_read' }, () =>
          identity.checkGuild(id)
        );
        if (access.kind !== 'ready') return access;
        return { kind: 'ready' as const, guild: access.guild, data: await read(id) };
      } catch {
        return { kind: 'unavailable' as const };
      }
    });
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
