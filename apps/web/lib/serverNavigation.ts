import { createHash } from 'node:crypto';
import type { AdminSession, DiscordTokenSession } from './session';
import { createSetupDashboardService, type ManageableGuild } from './setupDashboardService';

const DIRECTORY_TTL_MS = 60_000;
const REFRESH_COOLDOWN_MS = 5_000;
const MAX_DIRECTORIES = 128;
type Directory = readonly ManageableGuild[];
type Entry = { expiresAt: number } & (
  { pending: Promise<Directory> } | { guilds: Directory; refreshAfter: number }
);

// Next can load separate modules for a page and its route handler in one worker.
// Cold workers always fetch their own copy. No permissions or tokens belong here.
const worker = globalThis as typeof globalThis & {
  drasilServerNavigation?: Map<string, Entry>;
};
const directories = (worker.drasilServerNavigation ??= new Map<string, Entry>());

/** Navigation only. Each destination and action must independently check current access. */
export async function listServerDestinations(
  session: AdminSession,
  token: DiscordTokenSession,
  refresh = false
): Promise<Directory> {
  const key = createHash('sha256')
    .update(JSON.stringify([session.userId, session.issuedAt, token.accessToken]))
    .digest('hex');
  const now = Date.now();
  for (const [id, entry] of directories) if (entry.expiresAt <= now) directories.delete(id);

  const current = directories.get(key);
  if (current && 'pending' in current) return current.pending;
  // Honor the first explicit refresh, then absorb quick reloads of the same refresh URL.
  if (current && (!refresh || now < current.refreshAfter)) return current.guilds;

  directories.delete(key);
  if (directories.size >= MAX_DIRECTORIES) directories.delete(directories.keys().next().value!);
  const entry = {
    expiresAt: Math.min(session.expiresAt, token.expiresAt, now + DIRECTORY_TTL_MS),
    pending: createSetupDashboardService().listManageableGuilds(token.accessToken),
  };
  directories.set(key, entry);
  try {
    const guilds = await entry.pending;
    // Replace the promise so we don't keep the request context around.
    if (directories.get(key) === entry)
      directories.set(key, {
        expiresAt: entry.expiresAt,
        guilds,
        refreshAfter: refresh ? Date.now() + REFRESH_COOLDOWN_MS : 0,
      });
    return guilds;
  } catch (error) {
    if (directories.get(key) === entry) directories.delete(key);
    throw error;
  }
}
