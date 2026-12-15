import { useEffect, useId, useRef, useState } from 'react';
import { moderationReasonFormCopy } from '@drasil/application/protocols';
import { ActionButton } from '../workspace/Foundation';
import styles from '../workspace/actions/Actions.module.css';
import type { PracticeAction, PracticeCase } from './practice';

const alternatives = {
  restore: {
    title: 'Restore access',
    effect: 'They’ll have access to the server again. Drasil will close this case.',
  },
  followUp: {
    title: 'Schedule follow-up',
    effect: 'They’ll stay restricted. Drasil will bring this case back in 30 minutes.',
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
  const title = {
    restore: 'Restore access for ' + item.name + '?',
    followUp: 'Review ' + item.name + ' again in 30 minutes?',
    kick: 'Kick ' + item.name + '?',
    ban: 'Ban ' + item.name + '?',
  }[action];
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
      aria-describedby={id + '-effect'}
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
        <h2 id={id}>{title}</h2>
        <p id={id + '-effect'}>{copy.effect}</p>
        {'label' in copy && (
          <div className={styles.field}>
            <label htmlFor={id + '-reason'}>{copy.label}</label>
            <textarea
              ref={input}
              id={id + '-reason'}
              rows={3}
              required={needsReason}
              maxLength={copy.maxLength}
              value={reason}
              onChange={(event) => setReason(event.currentTarget.value)}
            />
          </div>
        )}
        <details className={styles.identifiers}>
          <summary>Account details</summary>
          <span>
            Discord ID <code>{item.id}</code>
          </span>
        </details>
        <div className={styles.buttons}>
          <ActionButton ref={cancel} onClick={onCancel}>
            Cancel
          </ActionButton>
          <ActionButton
            type="submit"
            disabled={needsReason && !reason.trim()}
            tone={action === 'ban' ? 'danger' : action === 'kick' ? 'warning' : 'positive'}
          >
            {copy.title}
          </ActionButton>
        </div>
      </form>
    </dialog>
  );
}
