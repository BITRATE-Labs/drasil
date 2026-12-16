import { DiscordAvatar } from './DiscordAvatar';
import { WorkspaceIcon } from './workspace/WorkspaceIcon';

interface AccountControlProps {
  readonly username: string;
  readonly avatarUrl?: string | null;
}

function initialsFor(username: string): string {
  return username
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => Array.from(part)[0]?.toUpperCase())
    .join('');
}

export function AccountControl({ username, avatarUrl }: AccountControlProps) {
  const initials = initialsFor(username) || 'DA';

  return (
    <form action="/api/auth/logout" className="account-control" method="post">
      <DiscordAvatar className="account-avatar" url={avatarUrl} fallback={initials} />
      <span className="account-copy">
        <span className="account-label">Signed in as</span>
        <strong className="account-name">{username}</strong>
      </span>
      <button
        aria-label={`Sign out ${username}`}
        className="icon-button account-sign-out"
        title="Sign out"
        type="submit"
      >
        <WorkspaceIcon name="logout" size={16} />
      </button>
    </form>
  );
}
