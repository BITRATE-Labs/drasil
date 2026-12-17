import { Suspense } from 'react';
import { redirect } from 'next/navigation';
import { AccountControl } from '@/components/AccountControl';
import { PublicShell } from '@/components/workspace/PublicShell';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { loadAuthorizedInboxes } from '@/lib/authorizedInboxes';
import { loadInboxCaseFacts } from '@/lib/inboxCaseReviews';
import { createModerationInboxDataAdapter } from '@/lib/moderationInboxDataAdapter';
import {
  getCurrentAdminSession,
  getCurrentDiscordToken,
  type AdminSession,
  type DiscordTokenSession,
} from '@/lib/session';
import { rankInboxes } from '@/lib/unifiedInbox';
import { directorySignIn } from '../ServerDirectory';
import { ReviewQueue } from './ReviewQueue';
import styles from './inbox.module.css';

const path = '/admin/inbox';

async function Inboxes({ session, token }: { session: AdminSession; token: DiscordTokenSession }) {
  const adapter = createModerationInboxDataAdapter();
  const now = Date.now();
  const result = await loadAuthorizedInboxes(session, token, async (guildId) => {
    const [items, cases] = await Promise.all([
      adapter.listInboxItems(guildId),
      loadInboxCaseFacts(guildId, now),
    ]);
    return { items, cases };
  });
  if (result.kind !== 'ready') {
    const retry = result.kind === 'unavailable';
    return (
      <div className={styles.notice} role="alert">
        {retry ? 'Couldn’t check your servers.' : 'Sign in again to verify your server access.'}{' '}
        <a href={retry ? path : directorySignIn(path)}>
          {retry ? 'Try again' : 'Sign in with Discord'}
        </a>
      </div>
    );
  }
  const { servers, unavailable } = result;
  return (
    <ReviewQueue
      servers={servers.map(({ guild }) => guild)}
      unavailable={unavailable}
      {...rankInboxes(servers, now)}
    />
  );
}

export default async function UnifiedInboxPage() {
  const [session, token] = await Promise.all([getCurrentAdminSession(), getCurrentDiscordToken()]);
  if (!session || !token) redirect(directorySignIn(path));
  return (
    <PublicShell
      brandHref="/admin"
      actions={<AccountControl username={session.username} avatarUrl={session.avatarUrl} />}
    >
      <main className={`shell ${styles.page}`}>
        <a className={styles.back} href="/admin">
          <WorkspaceIcon name="back" size={16} /> Choose a server
        </a>
        <div className={styles.heading}>
          <h1>All servers inbox</h1>
          <a href={path} aria-label="Refresh inbox" title="Refresh inbox">
            <WorkspaceIcon name="refresh" />
          </a>
        </div>
        <Suspense
          fallback={
            <p role="status" className={styles.notice}>
              Checking access and loading reviews…
            </p>
          }
        >
          <Inboxes session={session} token={token} />
        </Suspense>
      </main>
    </PublicShell>
  );
}
