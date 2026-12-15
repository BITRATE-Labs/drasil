import { Suspense } from 'react';
import { ReadDependencyUnavailableError } from '@drasil/application';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import styles from '@/components/workspace/ServerList.module.css';
import { DiscordApiError } from '@/lib/discordApi';
import { practiceAvailable } from '@/lib/practiceAvailable';
import { AccountControl } from '@/components/AccountControl';
import { PublicShell } from '@/components/workspace/PublicShell';
import { getCurrentAdminSession, getCurrentDiscordToken } from '@/lib/session';
import { createSetupDashboardService, type ManageableGuild } from '@/lib/setupDashboardService';
import Link from 'next/link';
import { redirect } from 'next/navigation';

const ADMIN_SIGN_IN = '/api/auth/discord?returnTo=/admin';

const READINESS_LABELS = {
  not_installed: 'Install Drasil',
  needs_setup: 'Needs setup',
  blocked: 'Setup blocked',
  ready: 'Ready',
} as const;

export default async function AdminPage() {
  const [session, token] = await Promise.all([getCurrentAdminSession(), getCurrentDiscordToken()]);
  if (!session || !token) {
    redirect(ADMIN_SIGN_IN);
  }

  const service = createSetupDashboardService();
  const guilds = service.listManageableGuilds(token.accessToken);

  return (
    <PublicShell brandHref="/" actions={<AccountControl username={session.username} />}>
      <main className={`shell ${styles.servers}`}>
        <div className={styles.title}>
          <h1>Choose a Server</h1>
          {practiceAvailable() && <a href="/practice">Try the moderation demo</a>}
        </div>
        <Suspense
          fallback={
            <p role="status" className="muted">
              Checking your Discord servers…
            </p>
          }
        >
          <ServerList pending={guilds} />
        </Suspense>
      </main>
    </PublicShell>
  );
}

async function ServerList({ pending }: { readonly pending: Promise<ManageableGuild[]> }) {
  let guilds: ManageableGuild[];
  try {
    guilds = await pending;
  } catch (error) {
    if (error instanceof DiscordApiError && (error.status === 401 || error.status === 403)) {
      // A persistent denial must not send the account through an OAuth redirect loop.
      return (
        <div className={styles.empty} role="alert">
          <h2>Sign in again to see your servers</h2>
          <a className="button" href={ADMIN_SIGN_IN}>
            Sign in with Discord
          </a>
        </div>
      );
    }
    if (!(error instanceof ReadDependencyUnavailableError)) throw error;
    return (
      <div className={styles.empty} role="alert">
        <h2>Couldn’t load your Discord servers</h2>
        <p className="muted">Drasil couldn’t verify which servers you can manage.</p>
        <a className="button" href="/admin">
          Try again
        </a>
      </div>
    );
  }
  return guilds.length === 0 ? (
    <div className={styles.empty}>
      <h2>No servers available</h2>
      <p className="muted">Sign in with a Discord account that can manage a server.</p>
    </div>
  ) : (
    guilds.map((guild) => {
      const ready = guild.readiness === 'ready';
      const url = `/admin/guild/${guild.id}`;
      return (
        <article className={`server-row ${styles.server}`} key={guild.id}>
          <div>
            <h2>
              <bdi>{guild.name}</bdi>
            </h2>
            <div className={styles.links}>
              {!ready && <Link href={`${url}/inbox`}>Inbox</Link>}
              <Link href={`${url}/history`}>History</Link>
              <Link href={`${url}/rules`}>Rules</Link>
              {ready && <Link href={`${url}/setup`}>Settings</Link>}
              <Link href={`${url}/operations`}>Operations</Link>
            </div>
          </div>
          <span className="server-row-status" data-state={guild.readiness}>
            {READINESS_LABELS[guild.readiness]}
          </span>
          <Link className="button" href={`${url}/${ready ? 'inbox' : 'onboarding'}`}>
            {ready ? 'Inbox' : 'Finish setup'}
            <WorkspaceIcon name="forward" size={16} />
          </Link>
        </article>
      );
    })
  );
}
