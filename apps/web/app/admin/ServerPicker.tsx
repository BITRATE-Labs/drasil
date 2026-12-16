'use client';

import { useEffect, useState } from 'react';
import type { ManageableGuild } from '@/lib/setupDashboardService';
import { ServerIcon } from '@/components/workspace/ServerIcon';
import { ServerSearch } from '@/components/workspace/ServerSearch';
import { serverBannerUrl, serverGroups, serverHref } from '@/components/workspace/serverDirectory';
import { useServerImage } from '@/components/workspace/useServerImage';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import styles from '@/components/workspace/ServerList.module.css';

const SEARCH_THRESHOLD = 6;

function ServerBanner({ guild }: { readonly guild: ManageableGuild }) {
  const image = useServerImage(serverBannerUrl(guild));
  return image ? (
    <img {...image} alt="" className={styles.banner} loading="lazy" fetchPriority="low" />
  ) : null;
}

export function ServerPicker({ guilds }: { readonly guilds: readonly ManageableGuild[] }) {
  const [query, setQuery] = useState('');
  useEffect(() => {
    // Consume a successful refresh without a second server navigation.
    const url = new URL(window.location.href);
    if (url.pathname !== '/admin' || url.searchParams.get('refresh') !== '1') return;
    url.searchParams.delete('refresh');
    window.history.replaceState(window.history.state, '', url);
  }, []);
  const { ready, setup } = serverGroups(guilds, query);
  if (!guilds.length)
    return (
      <div className={styles.empty}>
        <h2>No servers available</h2>
        <p className="muted">Sign in with a Discord account that can manage a server.</p>
      </div>
    );
  return (
    <>
      {guilds.length > SEARCH_THRESHOLD && <ServerSearch query={query} onChange={setQuery} />}
      {!ready.length && !setup.length && (
        <p className={styles.empty} role="status">
          No matching servers.
        </p>
      )}
      {ready.length > 0 && (
        <div className={styles.tiles}>
          {ready.map((guild) => (
            <article key={guild.id} className={styles.tile}>
              <a href={serverHref(guild, 'inbox')}>
                <ServerIcon guild={guild} size="tile" />
                <h2>
                  <bdi>{guild.name}</bdi>
                </h2>
                <span className={styles.go}>
                  Inbox <WorkspaceIcon name="forward" size={16} />
                </span>
                <ServerBanner guild={guild} />
              </a>
            </article>
          ))}
        </div>
      )}
      {setup.length > 0 && (
        <section className={styles.setup} aria-labelledby="setup-servers">
          <h2 id="setup-servers">Server setup</h2>
          <div className={styles.rows}>
            {setup.map((guild) => (
              <article key={guild.id} className={styles.row}>
                <a className={styles.setupLink} href={serverHref(guild, 'onboarding')}>
                  <ServerIcon guild={guild} size="row" />
                  <div>
                    <h3>
                      <bdi>{guild.name}</bdi>
                    </h3>
                    <span className={styles.go}>
                      {guild.readiness === 'not_installed' ? 'Install Drasil' : 'Finish setup'}
                      <WorkspaceIcon name="forward" size={14} />
                    </span>
                  </div>
                </a>
                {guild.readiness !== 'not_installed' && (
                  <a className={styles.alternate} href={serverHref(guild, 'inbox')}>
                    Inbox
                  </a>
                )}
              </article>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
