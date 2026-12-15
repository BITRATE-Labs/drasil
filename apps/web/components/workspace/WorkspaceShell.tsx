'use client';

import { useId, type ReactNode } from 'react';
import { ThemeToggle } from '@/components/ThemeToggle';
import { AccountControl } from '@/components/AccountControl';
import { WorkspaceIcon } from './WorkspaceIcon';
import { DrasilBrand, Foundation } from './Foundation';
import { MobileWorkspaceMenu, type WorkspacePage } from './WorkspaceNavigation';
import styles from './WorkspaceShell.module.css';

export interface WorkspaceShellProps {
  readonly guildId: string;
  readonly guildName: string;
  readonly sessionUsername: string;
  readonly currentPage: WorkspacePage;
  readonly children: ReactNode;
}

export function WorkspaceShell({
  guildId,
  guildName,
  sessionUsername,
  currentPage,
  children,
}: WorkspaceShellProps) {
  const id = useId();
  return (
    <Foundation>
      <a className={styles.skip} href={`#${id}`}>
        Skip to workspace
      </a>
      <div className={styles.workspace}>
        <aside className={styles.sidebar} aria-label="Server and account">
          <div className={styles.brandRow}>
            <DrasilBrand href={`/admin/guild/${guildId}/inbox`} />
            <ThemeToggle />
          </div>
          <a
            href="/admin"
            className={styles.community}
            aria-label={`${guildName}, switch server`}
            title="Switch server"
          >
            <span>{guildName}</span>
            <WorkspaceIcon name="switch" size={16} />
          </a>
          <MobileWorkspaceMenu
            guildId={guildId}
            guildName={guildName}
            currentPage={currentPage}
            account={<AccountControl username={sessionUsername} />}
          />
        </aside>
        <div className={styles.content}>
          <main id={id} tabIndex={-1}>
            {children}
          </main>
        </div>
      </div>
    </Foundation>
  );
}
