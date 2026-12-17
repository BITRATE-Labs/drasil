import { ReadDependencyUnavailableError } from '@drasil/application';
import { Suspense, type ReactNode } from 'react';
import { PublicShell } from '@/components/workspace/PublicShell';
import styles from '@/components/workspace/ServerList.module.css';
import { DiscordApiError } from '@/lib/discordApi';
import { GuildAccessDeniedError } from '@/lib/setupDashboardService';
import { recordDirectoryDenial } from '@/lib/readDiagnostics';

interface DirectoryProps<T> {
  readonly returnTo: string;
  readonly load: () => Promise<T>;
  readonly children: (result: T) => ReactNode | Promise<ReactNode>;
}

export function directorySignIn(returnTo: string): string {
  return `/api/auth/discord?${new URLSearchParams({ returnTo })}`;
}

// The picker already has a shell. A server page cannot show its workspace until access is verified.
function Notice({
  returnTo,
  children,
}: {
  readonly returnTo: string;
  readonly children: ReactNode;
}) {
  if (returnTo === '/admin') return children;
  return (
    <PublicShell brandHref="/admin">
      <main className={`shell ${styles.servers}`}>{children}</main>
    </PublicShell>
  );
}

function directoryFailure(error: unknown) {
  const needsSignIn =
    error instanceof DiscordApiError && (error.status === 401 || error.status === 403);
  const unavailable =
    error instanceof ReadDependencyUnavailableError ||
    (error instanceof DiscordApiError && error.status >= 500);
  if (!needsSignIn && !unavailable) throw error;

  return needsSignIn ? 'sign-in' : 'retry';
}

// Routes that must resolve notFound() before streaming can use this boundary directly.
export async function DirectoryResult<T>({ returnTo, load, children }: DirectoryProps<T>) {
  let result: T;
  try {
    result = await load();
  } catch (error) {
    if (error instanceof GuildAccessDeniedError) {
      recordDirectoryDenial();
      return (
        <Notice returnTo={returnTo}>
          <div className={styles.empty} role="alert">
            <h1>Server access required</h1>
            <p className="muted">
              You need to own this server or have Administrator or Manage Server permission.
            </p>
            <a className="button" href="/admin">
              Choose a server
            </a>
          </div>
        </Notice>
      );
    }

    const needsSignIn = directoryFailure(error) === 'sign-in';

    const picker = returnTo === '/admin';
    const Heading = picker ? 'h2' : 'h1';
    const title = picker
      ? 'Couldn’t load your Discord servers'
      : 'Couldn’t check your server access';
    // A persistent denial must not send the account through an OAuth redirect loop.
    return (
      <Notice returnTo={returnTo}>
        <div className={styles.empty} role="alert">
          <Heading>{needsSignIn ? 'Sign in again to check your access' : title}</Heading>
          <a className="button" href={needsSignIn ? directorySignIn(returnTo) : returnTo}>
            {needsSignIn ? 'Sign in with Discord' : 'Try again'}
          </a>
        </div>
      </Notice>
    );
  }
  return children(result);
}

export function ServerDirectory<T>(props: DirectoryProps<T>) {
  const pending = (
    <Notice returnTo={props.returnTo}>
      {props.returnTo === '/admin' ? (
        <div className={styles.loading}>
          <p role="status" className="muted">
            Checking your Discord servers…
          </p>
          <div className={styles.tiles} aria-hidden="true">
            {[0, 1, 2, 3].map((key) => (
              <div key={key} className={styles.placeholder} />
            ))}
          </div>
        </div>
      ) : (
        <p role="status" className="muted">
          Checking your access…
        </p>
      )}
    </Notice>
  );
  return (
    <Suspense fallback={pending}>
      <DirectoryResult {...props} />
    </Suspense>
  );
}
