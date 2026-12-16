import type { ManageableGuild } from '@/lib/setupDashboardService';

export interface ServerIdentity {
  readonly id: string;
  readonly name: string;
  readonly icon?: string | null;
}

function validServerImage(id: string, hash: string | null | undefined): hash is string {
  return /^\d{17,20}$/.test(id) && typeof hash === 'string' && /^(?:a_)?[0-9a-f]{32}$/i.test(hash);
}

// Only the foreground icon moves. Request a still frame even for animated banners.
export function serverBannerUrl({
  id,
  banner,
}: Pick<ManageableGuild, 'id' | 'banner'>): string | null {
  return validServerImage(id, banner)
    ? `https://cdn.discordapp.com/banners/${id}/${banner}.webp?size=512`
    : null;
}

export function serverIconUrl({ id, icon }: ServerIdentity, animate = true): string | null {
  if (!validServerImage(id, icon)) return null;
  const animated = animate && icon.startsWith('a_') ? '&animated=true' : '';
  return `https://cdn.discordapp.com/icons/${id}/${icon}.webp?size=128${animated}`;
}

export function serverInitials(name: string): string {
  const words = name.trim().split(/\s+/u);
  const first = Array.from(words[0])[0] ?? '';
  const last = words.length > 1 ? Array.from(words[words.length - 1])[0] : '';
  return (first + last).toUpperCase() || '?';
}

export function serverGroups(guilds: readonly ManageableGuild[], query: string) {
  const term = query.trim().toLowerCase();
  const ready: ManageableGuild[] = [];
  const setup: ManageableGuild[] = [];
  for (const guild of guilds) {
    if (!guild.name.toLowerCase().includes(term)) continue;
    if (guild.readiness === 'ready') ready.push(guild);
    else setup.push(guild);
  }
  return { ready, setup };
}

export function serverHref(guild: ServerIdentity, destination: 'inbox' | 'onboarding'): string {
  return `/admin/guild/${encodeURIComponent(guild.id)}/${destination}`;
}
