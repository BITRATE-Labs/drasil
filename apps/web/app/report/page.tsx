import Link from 'next/link';
import { ServerIcon } from '@/components/workspace/ServerIcon';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import styles from '@/components/workspace/ServerList.module.css';
import { redirect } from 'next/navigation';
import { AccountControl } from '@/components/AccountControl';
import { PublicShell } from '@/components/workspace/PublicShell';
import { fetchDiscordGuilds } from '@/lib/discordApi';
import { getCurrentAdminSession, getCurrentDiscordToken } from '@/lib/session';
import { createSetupDataAdapter } from '@/lib/setupDataAdapter';

export default async function ReportPage() {
  const [session, token] = await Promise.all([getCurrentAdminSession(), getCurrentDiscordToken()]);
  if (!session || !token) {
    redirect('/api/auth/discord?returnTo=/report');
  }

  const guilds = await fetchDiscordGuilds(token.accessToken);
  const configuredGuildIds = await createSetupDataAdapter().listConfiguredGuildIds(
    guilds.map((guild) => guild.id)
  );
  const reportGuilds = guilds.filter((guild) => configuredGuildIds.has(guild.id));

  return (
    <PublicShell
      brandHref="/"
      actions={
        <>
          <Link className="button secondary" href="/admin">
            Admin
          </Link>
          <AccountControl username={session.username} avatarUrl={session.avatarUrl} />
        </>
      }
    >
      <main className={`shell ${styles.servers}`}>
        <div className={`${styles.title} ${styles.reportTitle}`}>
          <h1>Report a member</h1>
          <p className={styles.intro}>
            Choose the server whose moderators should review your report.
          </p>
        </div>
        {reportGuilds.length === 0 ? (
          <div className={styles.empty}>
            <h2>No servers available</h2>
            <p className="muted">
              Sign in with the Discord account you use in the server where this happened.
            </p>
          </div>
        ) : (
          reportGuilds.map((guild) => (
            <article className={styles.reportServer} key={guild.id}>
              <ServerIcon guild={guild} size="row" />
              <h2>
                <bdi>{guild.name}</bdi>
              </h2>
              <Link prefetch={false} className="button" href={`/report/guild/${guild.id}`}>
                Start report <WorkspaceIcon name="forward" size={16} />
              </Link>
            </article>
          ))
        )}
      </main>
    </PublicShell>
  );
}
