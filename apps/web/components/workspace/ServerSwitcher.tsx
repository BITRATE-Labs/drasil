'use client';

import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { z } from 'zod';
import { setupReadinessStatusSchema } from '@drasil/contracts';
import type { ManageableGuild } from '@/lib/setupDashboardService';
import { useServerControlsReady } from './useServerControlsReady';
import { ServerIcon } from './ServerIcon';
import { ServerSearch } from './ServerSearch';
import { WorkspaceIcon } from './WorkspaceIcon';
import { serverGroups, serverHref, type ServerIdentity } from './serverDirectory';
import styles from './ServerSwitcher.module.css';

type Directory =
  | { readonly state: 'loading' | 'auth' | 'failed' }
  | {
      readonly state: 'ready';
      readonly loadedAt: number;
      readonly guilds: readonly ManageableGuild[];
    };

const DIRECTORY_FRESH_MS = 60_000;

const destinations = z.array(
  z.object({
    id: z.string().regex(/^\d{17,20}$/),
    name: z.string().trim().min(1),
    icon: z.string().nullable().default(null),
    readiness: setupReadinessStatusSchema,
  })
);

async function requestDirectory(): Promise<Directory> {
  try {
    const response = await fetch('/api/admin/servers', { cache: 'no-store' });
    if (response.status === 401) return { state: 'auth' };
    if (response.ok) {
      const guilds = destinations.parse(await response.json());
      return { state: 'ready', guilds, loadedAt: Date.now() };
    }
  } catch {
    // A failed lookup never replaces the workspace that the moderator is using.
  }
  return { state: 'failed' };
}

export function ServerSwitcher({
  guild,
  container,
}: {
  readonly guild: ServerIdentity;
  readonly container: RefObject<HTMLDivElement | null>;
}) {
  const interactive = useServerControlsReady();
  const [open, setOpen] = useState(false);
  const [compact, setCompact] = useState(false);
  const [query, setQuery] = useState('');
  const [directory, setDirectory] = useState<Directory>();
  const panel = useRef<HTMLDivElement>(null);
  const { ready, setup } = serverGroups(
    directory?.state === 'ready' ? directory.guilds.filter((g) => g.id !== guild.id) : [],
    query
  );
  const showCurrent = guild.name.toLowerCase().includes(query.trim().toLowerCase());
  const installed = [...ready, ...setup.filter((server) => server.readiness !== 'not_installed')];
  const available = setup.filter((server) => server.readiness === 'not_installed');
  const count = installed.length + available.length;

  async function load() {
    if (directory?.state === 'loading') return;
    setDirectory({ state: 'loading' });
    setDirectory(await requestDirectory());
  }

  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) return;
    setCompact(window.matchMedia('(max-width: 699px)').matches);
    setQuery('');
    if (directory?.state !== 'ready' || Date.now() - directory.loadedAt >= DIRECTORY_FRESH_MS)
      void load();
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.nativeEvent.isComposing
    )
      return;
    if (
      event.key === 'Enter' &&
      event.target instanceof HTMLInputElement &&
      query.trim() &&
      count === 1 &&
      !showCurrent
    ) {
      event.preventDefault();
      panel.current?.querySelector<HTMLAnchorElement>('a[data-destination]')?.click();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('input, [data-destination]')
    );
    const index = items.indexOf(event.target as HTMLElement);
    if (index === -1) return;
    event.preventDefault();
    items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  }

  return (
    <Popover modal open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        className={styles.trigger}
        aria-label={`${guild.name}, switch server`}
        disabled={!interactive}
        aria-busy={interactive ? undefined : true}
        title={interactive ? 'Switch server' : 'Preparing server menu…'}
      >
        <ServerIcon guild={guild} size="current" />
        <bdi>{guild.name}</bdi>
        <WorkspaceIcon name={interactive ? 'switch' : 'saving'} size={16} />
      </PopoverTrigger>
      <PopoverContent
        container={container}
        side={compact ? 'bottom' : 'right'}
        align={compact ? 'end' : 'start'}
        sideOffset={compact ? 10 : 16}
        className={styles.popover}
        initialFocus={(type) =>
          type === 'touch' ? panel.current : (panel.current?.querySelector('input') ?? true)
        }
      >
        <div className={styles.panel} ref={panel} tabIndex={-1} onKeyDown={navigate}>
          <div className={styles.heading}>
            <PopoverTitle className={styles.title}>Switch server</PopoverTitle>
            <BasePopover.Close aria-label="Close server switcher">
              <WorkspaceIcon name="close" size={18} />
              <span>Close</span>
            </BasePopover.Close>
          </div>
          <ServerSearch query={query} onChange={setQuery} />
          <nav aria-label="Servers" className={styles.servers}>
            {showCurrent && (
              <button
                type="button"
                aria-current="true"
                className={styles.item}
                onClick={() => setOpen(false)}
              >
                <ServerIcon guild={guild} size="menu" />
                <bdi>{guild.name}</bdi>
                <WorkspaceIcon name="check" size={18} />
              </button>
            )}
            {directory?.state === 'loading' && (
              <p className={styles.notice} role="status">
                Loading servers…
              </p>
            )}
            {directory?.state === 'failed' && (
              <div role="alert" className={styles.notice}>
                Couldn’t load servers.{' '}
                <button type="button" onClick={() => void load()}>
                  Try again
                </button>
              </div>
            )}
            {directory?.state === 'auth' && (
              <p className={styles.notice} role="alert">
                <a
                  href={`/api/auth/discord?${new URLSearchParams({ returnTo: serverHref(guild, 'inbox') })}`}
                >
                  Sign in with Discord
                </a>{' '}
                to see your servers.
              </p>
            )}
            {directory?.state === 'ready' && count === 0 && !showCurrent && (
              <p role="status" className={styles.notice}>
                No matching servers.
              </p>
            )}
            {installed.map((server) => (
              <Destination key={server.id} server={server} />
            ))}
            {available.length > 0 && (
              <>
                <p className={styles.group}>Set up Drasil</p>
                {available.map((server) => (
                  <Destination key={server.id} server={server} />
                ))}
              </>
            )}
          </nav>
          <a className={styles.all} href="/admin">
            All servers <WorkspaceIcon name="forward" size={16} />
          </a>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function Destination({ server }: { readonly server: ManageableGuild }) {
  const install = server.readiness === 'not_installed';
  return (
    <a
      className={styles.item}
      data-destination=""
      aria-label={install ? `Set up Drasil in ${server.name}` : undefined}
      href={serverHref(server, install ? 'onboarding' : 'inbox')}
    >
      <ServerIcon guild={server} size="menu" />
      <bdi>{server.name}</bdi>
    </a>
  );
}
