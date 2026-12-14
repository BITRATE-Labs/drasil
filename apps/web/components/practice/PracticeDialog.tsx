import { useEffect, useId, useRef, useState } from 'react';
import { moderationReasonFormCopy } from '@drasil/application/protocols';
import { ActionButton } from '../workspace/Foundation';
import styles from '../workspace/actions/Actions.module.css';
import ui from './PracticeQueue.module.css';
import type { PracticeAction, PracticeCase } from './practice';

const alternatives = {
  restore: {
    title: 'Restore access',
    effect: 'Remove the restriction and close this practice case.',
  },
  followUp: {
    title: 'Follow up in 30 minutes',
    effect: 'Keep access restricted. Review this case again in 30 minutes.',
  },
};

interface PracticeDialogProps {
  readonly item: PracticeCase;
  readonly action: PracticeAction;
  readonly onCancel: () => void;
  readonly onSubmit: (reason: string) => void;
}

export function PracticeDialog({ item, action, onCancel, onSubmit }: PracticeDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [reason, setReason] = useState('');
  const id = useId();
  const copy =
    action === 'ban' || action === 'kick'
      ? moderationReasonFormCopy({ action, source: 'case', reasonRequired: item.reasonRequired })
      : alternatives[action];
  const needsReason = 'label' in copy && item.reasonRequired;
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    (input.current ?? cancel.current)?.focus();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={styles.confirmation}
      aria-labelledby={id}
      aria-describedby={id + '-target ' + id + '-effect'}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!needsReason || reason.trim()) onSubmit(reason);
        }}
      >
        <h2 id={id}>{copy.title}</h2>
        <p id={id + '-target'}>
          <strong>{item.name}</strong> · Practice server
          <br />
          <span className={ui.muted}>Account ID {item.id}</span>
        </p>
        <p id={id + '-effect'}>{copy.effect}</p>
        {'label' in copy && (
          <div className={styles.field}>
            <label htmlFor={id + '-reason'}>{copy.label}</label>
            <textarea
              ref={input}
              id={id + '-reason'}
              aria-describedby={id + '-prompt'}
              rows={3}
              required={needsReason}
              maxLength={copy.maxLength}
              value={reason}
              onChange={(event) => setReason(event.currentTarget.value)}
            />
            <span id={id + '-prompt'} className={needsReason ? ui.warn : ui.muted}>
              {copy.prompt}
            </span>
          </div>
        )}
        <div className={styles.buttons}>
          <ActionButton ref={cancel} onClick={onCancel}>
            Cancel
          </ActionButton>
          <ActionButton
            type="submit"
            disabled={needsReason && !reason.trim()}
            tone={'label' in copy ? 'danger' : 'positive'}
          >
            {'label' in copy ? 'Submit' : copy.title}
          </ActionButton>
        </div>
      </form>
    </dialog>
  );
}
