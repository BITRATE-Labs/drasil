'use client';

import type { ReactNode } from 'react';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import styles from './Settings.module.css';

interface SettingsSectionProps {
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}

export function SettingsSection({ title, description, children }: SettingsSectionProps) {
  return (
    <details
      className={styles.topic}
      onInvalidCapture={(event) => {
        event.currentTarget.open = true;
      }}
    >
      <summary>
        <span>{title}</span>
        <span>{description}</span>
        <WorkspaceIcon name="chevron" />
      </summary>
      <div className={styles.fields}>{children}</div>
    </details>
  );
}
