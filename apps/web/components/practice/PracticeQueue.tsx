'use client';

import { useEffect, useRef, useState } from 'react';
import { ThemeToggle } from '../ThemeToggle';
import { ActionButton, DrasilBrand, Foundation } from '../workspace/Foundation';
import { outcomeLabels } from '../protocols/ProtocolReview';
import { ProtocolEditor } from '../protocols/ProtocolEditor';
import { PracticeDialog } from './PracticeDialog';
import {
  createPractice,
  decideCase,
  practiceEditor,
  practiceReviews,
  ruleEntry,
  futureCase,
  type PracticeAction,
  type PracticeCase,
} from './practice';
import styles from './PracticeQueue.module.css';

const labels = {
  restore: 'Restore access',
  followUp: 'Follow up in 30 minutes',
  kick: 'Kick',
  ban: 'Ban',
};
const receipts = {
  restore: 'access restored',
  followUp: 'review scheduled in 30 minutes',
  kick: 'kicked',
  ban: 'banned',
};

export function PracticeQueue() {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [practice, setPractice] = useState(createPractice);
  const [selected, setSelected] = useState<string>();
  const [action, setAction] = useState<PracticeAction>();
  const [editing, setEditing] = useState(false);
  const [session, setSession] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const ruleTrigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { actionable, waiting } = practiceReviews(practice);
  const item = (actionable.find((review) => review.item.id === selected) ?? actionable[0])?.item;
  const editor = practiceEditor(practice.state, (state) =>
    setPractice((previous) => ({ ...previous, state }))
  );
  const last = practice.decisions.at(-1);
  const entry = ruleEntry(item, editor.current.rule);
  const example = futureCase(practice.state);
  const fresh = example && (
    <section className={styles.history} aria-label="New practice case">
      <h2>New case · {example.name}</h2>
      <p>
        {example.summary}
        <span>
          <strong>{outcomeLabels[example.decision.outcome]}</strong> · {example.decision.reason}
        </span>
      </p>
    </section>
  );

  const nextFocus = useRef<'heading' | 'rule' | 'trigger' | null>(null);
  useEffect(() => {
    const target = nextFocus.current;
    if (!target) return;
    nextFocus.current = null;
    if (target === 'trigger') trigger.current?.focus();
    else if (target === 'rule') ruleTrigger.current?.focus();
    else {
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView({ block: 'nearest' });
    }
  });

  function reset() {
    nextFocus.current = 'heading';
    setPractice(createPractice());
    setSession((value) => value + 1);
    setEditing(false);
    setSelected(undefined);
  }
  function changeView() {
    nextFocus.current = editing ? 'rule' : 'heading';
    setEditing(!editing);
  }
  function choose(next: PracticeCase) {
    nextFocus.current = 'heading';
    setSelected(next.id);
  }
  return (
    <Foundation>
      <header className={styles.top}>
        <div className={styles.bar}>
          <DrasilBrand href="#practice" />
          <span className={styles.practice}>Practice</span>
          <span className={styles.notice} role="status">
            {ready ? 'Fictional members · No Discord actions' : 'Preparing practice controls…'}
          </span>
          <button disabled={!ready} className={styles.link} type="button" onClick={reset}>
            Start over
          </button>
          {ready ? <ThemeToggle /> : <span aria-hidden="true" className={styles.themeSpace} />}
        </div>
      </header>
      <main className={styles.main} id="practice" aria-busy={!ready}>
        <div className={styles.title}>
          <h1 tabIndex={-1} ref={heading}>
            {editing ? 'Change the rule' : 'Case review'}
          </h1>
          {editing ? (
            <ActionButton onClick={changeView}>Back to queue</ActionButton>
          ) : (
            <p className={styles.stats}>
              <strong>
                {actionable.length} need{actionable.length === 1 ? 's' : ''} review
              </strong>{' '}
              · {waiting.length} waiting
            </p>
          )}
        </div>
        <div hidden={editing}>
          <div role="status" className={styles.receipt}>
            {last && (
              <span>
                Practice · {last.item.name} {receipts[last.action]}.
              </span>
            )}
          </div>
          <div className={styles.workspace}>
            <section className={styles.case} aria-label="Current case">
              {item ? (
                <>
                  <div className={styles.tag}>
                    <span>{item.name}</span>
                    <span className={item.reasonRequired ? styles.warn : styles.muted}>
                      {item.reasonRequired
                        ? 'Alternate policy · Reason required'
                        : 'Server policy · Reason optional'}
                    </span>
                  </div>
                  <h2>{item.summary}</h2>
                  <p className={styles.context}>{item.context}</p>
                  <blockquote>
                    {item.evidence}
                    <footer>{item.source}</footer>
                  </blockquote>
                  <div className={styles.actions}>
                    {([item.alternative, 'kick', 'ban'] as const).map((option) => (
                      <ActionButton
                        key={option}
                        disabled={!ready}
                        className={option === item.alternative ? styles.primary : ''}
                        tone={option === 'ban' ? 'danger' : 'neutral'}
                        onClick={(event) => {
                          trigger.current = event.currentTarget;
                          setAction(option);
                        }}
                      >
                        {labels[option]}
                      </ActionButton>
                    ))}
                  </div>
                  {action && (
                    <PracticeDialog
                      item={item}
                      action={action}
                      onCancel={() => {
                        nextFocus.current = 'trigger';
                        setAction(undefined);
                      }}
                      onSubmit={(reason) => {
                        nextFocus.current = 'heading';
                        setPractice((previous) => decideCase(previous, item.id, action, reason));
                        setAction(undefined);
                        setSelected(undefined);
                      }}
                    />
                  )}
                </>
              ) : (
                <>
                  <h2>All caught up</h2>
                  <p className={styles.context}>
                    No more decisions due. {waiting.length} waiting for a reply or follow-up.
                  </p>
                </>
              )}
            </section>
            <aside className={styles.queue}>
              <h2>Up next</h2>
              {actionable
                .filter((review) => review.item !== item)
                .map(({ item: next }) => (
                  <button
                    type="button"
                    key={next.id}
                    disabled={!ready}
                    className={styles.row}
                    onClick={() => choose(next)}
                  >
                    <strong>{next.name}</strong>
                    <span>{next.summary}</span>
                    {next.reasonRequired && <span className={styles.warn}>Reason required</span>}
                  </button>
                ))}
              {actionable.length <= 1 && <p className={styles.muted}>No other cases due.</p>}
              {practice.decisions.length > 0 && (
                <div className={styles.history}>
                  <h2>Decisions</h2>
                  {practice.decisions.map(({ item: past, action: decision, reason }) => (
                    <p key={past.id}>
                      {past.name} · {receipts[decision]}
                      {reason && <span>{reason}</span>}
                    </p>
                  ))}
                </div>
              )}
              {fresh}
            </aside>
            <section className={styles.rules}>
              <div>
                <h2>Future cases</h2>
                <p className={styles.muted}>{entry.prompt}</p>
              </div>
              <ActionButton disabled={!ready} ref={ruleTrigger} onClick={changeView}>
                {entry.action}
              </ActionButton>
            </section>
          </div>
        </div>
        <div hidden={!editing}>
          <ProtocolEditor
            key={session + '-' + item?.kind}
            {...editor}
            initialText={entry.initialText}
            acceptedExample={fresh}
          />
        </div>
      </main>
    </Foundation>
  );
}
