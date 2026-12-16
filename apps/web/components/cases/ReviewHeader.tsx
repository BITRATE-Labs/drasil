import type { ReactNode, Ref } from 'react';
import { DiscordAvatar } from '@/components/DiscordAvatar';
import { PersonLink } from '@/components/members/Person';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { memberHeading } from '@/lib/casePresentation';
import { explicitInboxReturnHref } from '@/lib/inboxLocation';
import styles from './CaseWorkspaceView.module.css';

export function BackToInbox({ guildId, returnHref }: { guildId: string; returnHref: string }) {
  return (
    <div className={styles.location}>
      <a href={explicitInboxReturnHref(guildId, returnHref)}>
        <WorkspaceIcon name="back" size={16} /> Back to inbox
      </a>
    </div>
  );
}

interface ReviewHeaderProps {
  readonly guildId: string;
  readonly userId: string | null;
  readonly displayLabel: string;
  readonly avatarUrl?: string | null;
  readonly headingRef?: Ref<HTMLHeadingElement>;
  readonly event: ReactNode;
  readonly facts: ReactNode;
  readonly status: ReactNode;
  readonly links?: ReactNode;
  readonly children?: ReactNode;
}

export function ReviewHeader({
  guildId,
  userId,
  displayLabel,
  avatarUrl,
  headingRef,
  event,
  facts,
  status,
  links,
  children,
}: ReviewHeaderProps) {
  const heading = memberHeading(displayLabel, userId);
  return (
    <header className={styles.header}>
      <div className={styles.person}>
        {userId && (
          <DiscordAvatar
            className={styles.portrait}
            guildId={guildId}
            userId={userId}
            url={avatarUrl}
            fallback={
              heading === displayLabel ? (Array.from(heading.trim())[0]?.toUpperCase() ?? '?') : '?'
            }
          />
        )}
        <div className={styles.name}>
          <div className={styles.identity}>
            <h1 ref={headingRef}>
              {userId ? (
                <PersonLink guildId={guildId} userId={userId} label={heading} />
              ) : (
                <bdi>{heading}</bdi>
              )}
            </h1>
            {event && <p>{event}</p>}
          </div>
          {facts}
        </div>
      </div>
      <div className={styles.member}>
        {status}
        {userId && (
          <a
            href={`/admin/guild/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`}
          >
            <WorkspaceIcon name="person" size={15} /> Member history
          </a>
        )}
        {links}
      </div>
      {children}
    </header>
  );
}
