'use client';

import { useEffect, useId, useRef, type FormEvent } from 'react';
import { ActionButton } from '../Foundation';
import styles from './Actions.module.css';

export interface ActionConfirmationProps {
  readonly open: boolean;
  readonly targetLabel: string;
  readonly guildId: string;
  readonly singleMember?: {
    readonly userId: string;
    readonly guildName?: string;
    readonly recordLabel: 'Case' | 'Alert' | 'Report';
    readonly recordId: string;
    readonly tone?: 'positive' | 'neutral' | 'warning' | 'danger';
  };
  readonly actionLabel: string;
  readonly acknowledgement?: string;
  readonly submitLabel?: string;
  readonly description: string;
  readonly reason: string;
  readonly reasonReadOnly?: boolean;
  readonly reasonRequired: boolean;
  readonly reasonMaxLength?: number;
  readonly blocked: boolean;
  readonly onReasonChange: (reason: string) => void;
  readonly onCancel: () => void;
  readonly onConfirm: (formData: FormData) => void;
}
export function ActionConfirmation({
  open,
  targetLabel,
  guildId,
  singleMember,
  actionLabel,
  acknowledgement,
  submitLabel,
  description,
  reason,
  reasonReadOnly = false,
  reasonRequired,
  reasonMaxLength = 500,
  blocked,
  onReasonChange,
  onCancel,
  onConfirm,
}: ActionConfirmationProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const id = useId();
  const namedMember =
    singleMember &&
    targetLabel.trim().length > 0 &&
    targetLabel !== singleMember.userId &&
    targetLabel !== `Target ${singleMember.userId}`;
  const namedServer = Boolean(
    singleMember?.guildName?.trim() && singleMember.guildName !== guildId
  );
  const confirmation = useRef<HTMLInputElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open) {
      if (confirmation.current) confirmation.current.checked = false;
      dialog.current?.showModal();
      cancel.current?.focus();
    } else dialog.current?.close();
  }, [open]);
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!open || blocked) return;
    if (!singleMember) {
      onConfirm(new FormData(event.currentTarget));
      return;
    }
    // Only the reviewed button can supply consent. A bare requestSubmit() has no submitter.
    const button = submitButton.current;
    if (
      !button ||
      !(event.nativeEvent instanceof SubmitEvent) ||
      event.nativeEvent.submitter !== button ||
      button.form !== event.currentTarget ||
      button.type !== 'submit' ||
      button.disabled ||
      button.name !== 'confirmAction' ||
      button.value !== 'on'
    )
      return;
    onConfirm(new FormData(event.currentTarget, button));
  }
  return (
    <dialog
      ref={dialog}
      className={styles.confirmation}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-context ${id}-description`}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <form onSubmit={submit}>
        <h2 id={`${id}-title`}>{actionLabel}</h2>
        {singleMember ? (
          <p id={`${id}-context`} className={styles.memberContext}>
            <strong>
              {namedMember ? <bdi>{targetLabel}</bdi> : <>Member ID {singleMember.userId}</>}
            </strong>
            <span>
              {namedServer ? <bdi>{singleMember.guildName}</bdi> : <>Server ID {guildId}</>}
            </span>
          </p>
        ) : (
          <p id={`${id}-context`}>
            {targetLabel}
            <br />
            Server ID {guildId}
          </p>
        )}
        <p id={`${id}-description`}>{description}</p>
        <label className={styles.field}>
          <span>Reason{reasonRequired ? ' (required)' : singleMember ? ' (optional)' : ''}</span>
          <textarea
            aria-label="Reason"
            name="reason"
            value={reason}
            readOnly={reasonReadOnly}
            required={reasonRequired}
            maxLength={reasonMaxLength}
            rows={3}
            onChange={(event) => onReasonChange(event.target.value)}
          />
        </label>
        {singleMember && (
          <details className={styles.identifiers} key={open ? 'open' : 'closed'}>
            <summary>Account details</summary>
            {namedMember && (
              <span>
                Member ID <code>{singleMember.userId}</code>
              </span>
            )}
            {namedServer && (
              <span>
                Server ID <code>{guildId}</code>
              </span>
            )}
            <span>
              {singleMember.recordLabel} ID <code>{singleMember.recordId}</code>
            </span>
          </details>
        )}
        {!singleMember ? (
          <label className={styles.confirm}>
            <input ref={confirmation} type="checkbox" name="confirmAction" required />
            <span>{acknowledgement ?? `Confirm ${actionLabel}`}</span>
          </label>
        ) : null}
        <div className={styles.buttons}>
          <ActionButton ref={cancel} onClick={onCancel}>
            Cancel
          </ActionButton>
          {singleMember ? (
            <ActionButton
              ref={submitButton}
              type="submit"
              name="confirmAction"
              value="on"
              tone={singleMember.tone}
              disabled={blocked}
            >
              {actionLabel}
            </ActionButton>
          ) : (
            <ActionButton type="submit" disabled={blocked}>
              {submitLabel ?? `Confirm ${actionLabel}`}
            </ActionButton>
          )}
        </div>
      </form>
    </dialog>
  );
}
