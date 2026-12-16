'use client';

import { useEffect, useState } from 'react';
import { IconAction } from '@/components/workspace/IconAction';
import styles from './MemberId.module.css';

export function MemberId({
  userId,
  label = 'Member',
  inDialog,
}: {
  readonly userId: string;
  readonly label?: 'Member' | 'Reporter' | 'Target';
  readonly inDialog?: boolean;
}) {
  const [feedback, setFeedback] = useState<'copied' | 'blocked' | null>(null);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(null), feedback === 'copied' ? 2000 : 5000);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(userId);
      setFeedback('copied');
    } catch {
      setFeedback('blocked');
    }
  }
  return (
    <div className={styles.memberId}>
      <span>{label} ID</span>
      <span className={styles.value}>
        <code dir="ltr">{userId}</code>
        <IconAction
          inDialog={inDialog}
          label={`Copy ${label.toLowerCase()} ID`}
          icon={feedback === 'copied' ? 'check' : 'copy'}
          onClick={copy}
        />
      </span>
      <span aria-live="polite" data-state={feedback} className={styles.feedback}>
        {feedback === 'copied'
          ? 'Copied'
          : feedback === 'blocked'
            ? 'Select the ID to copy it manually.'
            : ''}
      </span>
    </div>
  );
}
