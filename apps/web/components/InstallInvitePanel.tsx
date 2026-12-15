import { buildBotInviteUrl, isAdministratorInviteEnabled } from '@/lib/discordInvite';

interface InstallInvitePanelProps {
  readonly guildId?: string;
}

export function InstallInvitePanel({ guildId }: InstallInvitePanelProps) {
  const standardInviteUrl = buildBotInviteUrl('standard', guildId);
  const administratorInviteUrl = buildBotInviteUrl('administrator', guildId);
  const administratorEnabled = isAdministratorInviteEnabled();

  return (
    <section className="panel stack">
      <div className="section-heading compact-heading">
        <h2>Install Drasil</h2>
        <p className="muted">
          The standard invite lets Drasil check permissions, manage case roles, collect evidence and
          carry out moderator decisions.
        </p>
      </div>
      <div className="actions">
        {standardInviteUrl ? (
          <a className="button" href={standardInviteUrl} rel="noreferrer" target="_blank">
            Standard invite
          </a>
        ) : (
          <span className="pill">Set DISCORD_CLIENT_ID to generate invite links</span>
        )}
        {administratorInviteUrl ? (
          <a
            className="button secondary"
            href={administratorInviteUrl}
            rel="noreferrer"
            target="_blank"
          >
            Administrator invite
          </a>
        ) : null}
      </div>
      {administratorEnabled && (
        <p className="muted">
          {administratorInviteUrl
            ? 'Use the Administrator invite only in a controlled test server.'
            : 'Set DISCORD_CLIENT_ID before using the Administrator invite.'}
        </p>
      )}
    </section>
  );
}
