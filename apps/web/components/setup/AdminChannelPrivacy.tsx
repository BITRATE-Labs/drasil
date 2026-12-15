import type { AdminChannelGrant } from '@/lib/setupDashboardService';
import styles from './Settings.module.css';

function subject(grant: AdminChannelGrant): string {
  if (grant.name) return grant.name;
  if (!/^\d{15,22}$/.test(grant.id)) return grant.id;
  return `${grant.kind === 'role' ? 'Role' : 'Member'} ending in ${grant.id.slice(-4)}`;
}

export function AdminChannelPrivacy({ grants }: { readonly grants: readonly AdminChannelGrant[] }) {
  const [first] = grants;
  if (!first) return null;
  const numbered = grants.filter(
    (grant) => grant.key !== 'everyone' && /^\d{15,22}$/.test(grant.id)
  );
  const everyone = grants.some((grant) => grant.key === 'everyone');
  return (
    <div className={styles.privacy} role="group" aria-label="Channel access">
      <p>
        {everyone ? 'Everyone on the server may see' : 'These permissions may expose'} moderation
        alerts and evidence in <bdi>{first.channelName}</bdi>. Check the channel and category
        permissions in Discord.
      </p>
      {(['role', 'member'] as const).map((kind) => {
        const entries = grants.filter((grant) => grant.kind === kind);
        if (!entries.length) return null;
        return (
          <div key={kind}>
            <h4>
              {kind === 'role' ? 'Roles with access' : 'Direct member access'} ({entries.length})
            </h4>
            <ul>
              {entries.map((entry) => (
                <li key={entry.key}>
                  <bdi>{subject(entry)}</bdi>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      {numbered.length > 0 && (
        <details>
          <summary>Discord IDs</summary>
          {numbered.map((grant) => (
            <p key={grant.key}>
              <bdi>{subject(grant)}</bdi> · <code>{grant.id}</code>
            </p>
          ))}
        </details>
      )}
    </div>
  );
}
