import { ServerDirectory, directorySignIn } from './ServerDirectory';
import { ServerPicker } from './ServerPicker';
import styles from '@/components/workspace/ServerList.module.css';
import { practiceAvailable } from '@/lib/practiceAvailable';
import { AccountControl } from '@/components/AccountControl';
import { PublicShell } from '@/components/workspace/PublicShell';
import { getCurrentAdminSession, getCurrentDiscordToken } from '@/lib/session';
import { listServerDestinations } from '@/lib/serverNavigation';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { redirect } from 'next/navigation';

export default async function AdminPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ readonly refresh?: string | string[] }>;
}) {
  const [session, token] = await Promise.all([getCurrentAdminSession(), getCurrentDiscordToken()]);
  if (!session || !token) {
    redirect(directorySignIn('/admin'));
  }

  const refresh = (await searchParams).refresh === '1';

  return (
    <PublicShell
      brandHref="/"
      actions={<AccountControl username={session.username} avatarUrl={session.avatarUrl} />}
    >
      <main className={`shell ${styles.servers} ${styles.directory}`}>
        <div className={styles.title}>
          <h1>Choose a server</h1>
          <a
            className={styles.refresh}
            href="/admin?refresh=1"
            aria-label="Refresh server list"
            title="Refresh server list"
          >
            <WorkspaceIcon name="refresh" />
          </a>
          <a href="/admin/inbox">All servers inbox</a>
          {practiceAvailable() && <a href="/practice">Try the moderation demo</a>}
        </div>
        <ServerDirectory
          returnTo="/admin"
          load={() => listServerDestinations(session, token, refresh)}
        >
          {(guilds) => <ServerPicker guilds={guilds} />}
        </ServerDirectory>
      </main>
    </PublicShell>
  );
}
