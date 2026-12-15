import { ServerDirectory, directorySignIn } from './ServerDirectory';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import styles from '@/components/workspace/ServerList.module.css';
import { practiceAvailable } from '@/lib/practiceAvailable';
import { AccountControl } from '@/components/AccountControl';
import { PublicShell } from '@/components/workspace/PublicShell';
import { getCurrentAdminSession, getCurrentDiscordToken } from '@/lib/session';
import { createSetupDashboardService, type ManageableGuild } from '@/lib/setupDashboardService';
import Link from 'next/link';
import { redirect } from 'next/navigation';

const READINESS_LABELS = {
  not_installed: 'Install Drasil',
  needs_setup: 'Needs setup',
  blocked: 'Setup blocked',
  ready: 'Ready',
} as const;

export default async function AdminPage() {
  const [session, token] = await Promise.all([getCurrentAdminSession(), getCurrentDiscordToken()]);
  if (!session || !token) {
    redirect(directorySignIn('/admin'));
  }

  const service = createSetupDashboardService();

  return (
    <PublicShell brandHref="/" actions={<AccountControl username={session.username} />}>
      <main className={`shell ${styles.servers}`}>
        <div className={styles.title}>
          <h1>Choose a Server</h1>
          {practiceAvailable() && <a href="/practice">Try the moderation demo</a>}
        </div>
        <ServerDirectory
          returnTo="/admin"
          load={() => service.listManageableGuilds(token.accessToken)}
        >
          {(guilds) => <ServerList guilds={guilds} />}
        </ServerDirectory>
      </main>
    </PublicShell>
  );
}

function ServerList({ guilds }: { readonly guilds: ManageableGuild[] }) {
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
