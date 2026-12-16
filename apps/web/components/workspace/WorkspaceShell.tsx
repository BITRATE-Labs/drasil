'use client';

import { useId, useRef, type ReactNode } from 'react';
import { People } from '@/components/members/Person';
import { ThemeToggle } from '@/components/ThemeToggle';
import { AccountControl } from '@/components/AccountControl';
import { ServerSwitcher } from './ServerSwitcher';
import { DrasilBrand, Foundation } from './Foundation';
import { MobileWorkspaceMenu, type WorkspacePage } from './WorkspaceNavigation';
import styles from './WorkspaceShell.module.css';

export interface WorkspaceShellProps {
  readonly guildId: string;
  readonly guildName: string;
  readonly guildIcon?: string | null;
  readonly sessionUsername: string;
  readonly sessionAvatarUrl?: string | null;
  readonly currentPage: WorkspacePage;
  readonly children: ReactNode;
}

export function WorkspaceShell({
  guildId,
  guildName,
  guildIcon,
  sessionUsername,
  sessionAvatarUrl,
  currentPage,
  children,
}: WorkspaceShellProps) {
  const id = useId();
  const workspace = useRef<HTMLDivElement>(null);
  return (
    <Foundation>
      <People guildId={guildId} key={guildId}>
        <a className={styles.skip} href={`#${id}`}>
          Skip to workspace
        </a>
        <div className={styles.workspace} ref={workspace}>
          <aside className={styles.sidebar} aria-label="Server and account">
            <div className={styles.brandRow}>
              <DrasilBrand href={`/admin/guild/${guildId}/inbox`} />
              <ThemeToggle />
            </div>
            <ServerSwitcher
              guild={{ id: guildId, name: guildName, icon: guildIcon }}
              container={workspace}
            />
            <MobileWorkspaceMenu
              guildId={guildId}
              guildName={guildName}
              currentPage={currentPage}
              account={<AccountControl username={sessionUsername} avatarUrl={sessionAvatarUrl} />}
            />
          </aside>
          <div className={styles.content}>
            <main id={id} tabIndex={-1}>
              {children}
            </main>
          </div>
        </div>
      </People>
    </Foundation>
  );
}
