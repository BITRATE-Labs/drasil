'use client';

import { useActionState } from 'react';
import { ActionButton } from '@/components/workspace/Foundation';
import { initialInboxActionState } from '@/lib/inboxActionState';
import type { WorkspaceActions } from '@/lib/workspaceActionTypes';
import styles from './StaffReview.module.css';

export function StaffReviewAction({
  guildId,
  caseId,
  action,
}: {
  readonly guildId: string;
  readonly caseId: string;
  readonly action: WorkspaceActions['staffReviewAction'];
}) {
  const [state, submit, pending] = useActionState(
    () => action({ guildId, caseId }),
    initialInboxActionState
  );
  return (
    <form action={submit} className={styles.action}>
      <ActionButton type="submit" icon="check" disabled={pending || state.status === 'completed'}>
        {pending ? 'Marking reviewed…' : 'Mark reviewed'}
      </ActionButton>
      {state.message && (
        <p role={state.status === 'failed' ? 'alert' : 'status'}>{state.message}</p>
      )}
    </form>
  );
}
