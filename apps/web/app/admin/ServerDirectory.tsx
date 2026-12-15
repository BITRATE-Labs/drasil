import { ReadDependencyUnavailableError } from '@drasil/application';
import { Suspense, type ReactNode } from 'react';
import { PublicShell } from '@/components/workspace/PublicShell';
import styles from '@/components/workspace/ServerList.module.css';
import { DiscordApiError } from '@/lib/discordApi';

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

async function DirectoryResult<T>({ returnTo, load, children }: DirectoryProps<T>) {
  let result: T;
  try {
    result = await load();
  } catch (error) {
    const denied =
      error instanceof DiscordApiError && (error.status === 401 || error.status === 403);
    const unavailable =
      error instanceof ReadDependencyUnavailableError ||
      (error instanceof DiscordApiError && error.status >= 500);
    if (!denied && !unavailable) throw error;

    const picker = returnTo === '/admin';
    const Heading = picker ? 'h2' : 'h1';
    const title = picker
      ? 'Couldn’t load your Discord servers'
      : 'Couldn’t check your server access';
    // A persistent denial must not send the account through an OAuth redirect loop.
    return (
      <Notice returnTo={returnTo}>
        <div className={styles.empty} role="alert">
          <Heading>{denied ? 'Sign in again to check your access' : title}</Heading>
          <a className="button" href={denied ? directorySignIn(returnTo) : returnTo}>
            {denied ? 'Sign in with Discord' : 'Try again'}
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
      <p role="status" className="muted">
        {props.returnTo === '/admin' ? 'Checking your Discord servers…' : 'Checking your access…'}
      </p>
    </Notice>
  );
  return (
    <Suspense fallback={pending}>
      <DirectoryResult {...props} />
    </Suspense>
  );
}
