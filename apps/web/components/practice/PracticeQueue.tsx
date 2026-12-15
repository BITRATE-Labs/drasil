'use client';

import { useEffect, useRef, useState } from 'react';
import { ThemeToggle } from '../ThemeToggle';
import { ActionButton, DrasilBrand, Foundation } from '../workspace/Foundation';
import { outcomeLabels } from '../protocols/ProtocolReview';
import { ProtocolEditor } from '../protocols/ProtocolEditor';
import { AccessResults, AccessRule } from './AccessRule';
import { PracticeDialog } from './PracticeDialog';
import {
  createPractice,
  decideCase,
  practiceEditor,
  practiceReviews,
  ruleEntry,
  tryAutomaticAccess,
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
  const [editingRevision, setEditingRevision] = useState<number>();
  const [offerRule, setOfferRule] = useState(false);
  const [view, setView] = useState<'case' | 'preview' | 'results'>('case');
  const [session, setSession] = useState(0);
  const offerTrigger = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const ruleTrigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { actionable, waiting } = practiceReviews(practice);
  const item = (actionable.find((review) => review.item.id === selected) ?? actionable[0])?.item;
  const editor = practiceEditor(practice.state, (state) => {
    setPractice((previous) => ({ ...previous, state }));
    setOfferRule(false);
  });
  const last = practice.decisions.at(-1);
  const reviewing = view === 'case';
  const editing = editingRevision !== undefined;
  const ruleChanged = editing && editingRevision !== editor.current.revision;
  const entry = ruleEntry(reviewing ? item : last?.item, editor.current.rule);
  const showAccessDemo = item?.kind === 'trap' && editor.current.rule.trap === 'staff';
  const nextReview =
    view === 'results'
      ? (actionable.find(({ item }) => item.kind === 'reportedPass')?.item ?? item)
      : item;
  const next = nextReview ? 'Review ' + nextReview.name : 'Back to cases';
  const editRule = (
    <ActionButton disabled={!ready} ref={ruleTrigger} onClick={toggleEditor}>
      {entry.action}
    </ActionButton>
  );
  const example = futureCase(practice.state);
  const fresh = example && (
    <section className={styles.history} aria-label="New example">
      <h2>Next example · {example.name}</h2>
      <p>
        {example.summary}
        <span>
          <strong>{outcomeLabels[example.decision.outcome]}</strong> · {example.decision.reason}
        </span>
      </p>
    </section>
  );

  const nextFocus = useRef<'heading' | 'rule' | 'trigger' | 'offer' | null>(null);
  useEffect(() => {
    const target = nextFocus.current;
    if (!target) return;
    nextFocus.current = null;
    if (target === 'trigger') trigger.current?.focus();
    else if (target === 'rule') {
      ruleTrigger.current?.focus({ preventScroll: true });
      ruleTrigger.current?.scrollIntoView({ block: 'nearest' });
    } else if (target === 'offer') offerTrigger.current?.focus();
    else {
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView({ block: 'nearest' });
    }
  });

  function reset() {
    nextFocus.current = 'heading';
    setPractice(createPractice());
    setSession((value) => value + 1);
    setEditingRevision(undefined);
    setOfferRule(false);
    setView('case');
    setSelected(undefined);
  }
  function toggleEditor() {
    nextFocus.current = editing && !ruleChanged ? 'rule' : 'heading';
    if (ruleChanged) setView('case');
    setEditingRevision(editing ? undefined : editor.current.revision);
  }
  function choose(next?: PracticeCase) {
    nextFocus.current = 'heading';
    setView('case');
    setSelected(next?.id);
  }
  return (
    <Foundation>
      <header className={styles.top}>
        <div className={styles.bar}>
          <DrasilBrand href="#practice" />
          <span className={styles.demo}>Demo</span>
          <span className={styles.notice} role="status">
            {ready ? 'Fictional cases. Nothing changes on Discord.' : 'Loading demo…'}
          </span>
          <button disabled={!ready} className={styles.link} type="button" onClick={reset}>
            Start over
          </button>
          {ready ? <ThemeToggle /> : <span aria-hidden="true" className={styles.themeSpace} />}
        </div>
      </header>
      <main className={styles.main} id="practice" aria-busy={!ready}>
        {editing && (
          <div className={styles.title}>
            <h1 tabIndex={-1} ref={heading}>
              Set a moderation rule
            </h1>
            <ActionButton onClick={toggleEditor}>
              {reviewing || ruleChanged
                ? 'Back to cases'
                : view === 'preview'
                  ? 'Back to preview'
                  : 'Back to results'}
            </ActionButton>
          </div>
        )}
        {!editing && !reviewing && (
          <section className={styles.policy} aria-labelledby="rule-scope">
            <button
              type="button"
              className={styles.back}
              onClick={() => {
                nextFocus.current = view === 'preview' ? 'offer' : 'heading';
                setView('case');
              }}
            >
              Back to cases
            </button>
            <h1 ref={heading} tabIndex={-1}>
              <span className={styles.scope} id="rule-scope">
                Rules for future cases
              </span>
              {view === 'preview' ? 'Restore access automatically?' : 'Automatic access is on'}
            </h1>
            {view === 'preview' ? (
              <AccessRule
                state={practice.state}
                onTry={(rehearsal) => {
                  nextFocus.current = 'heading';
                  setPractice((previous) => tryAutomaticAccess(previous, rehearsal));
                  setOfferRule(false);
                  setView('results');
                }}
              >
                {editRule}
              </AccessRule>
            ) : (
              <AccessResults
                state={practice.state}
                next={next}
                onContinue={() => choose(nextReview)}
              >
                {editRule}
              </AccessResults>
            )}
          </section>
        )}
        {!editing && reviewing && (
          <div>
            <div className={styles.title}>
              <div>
                <h1 tabIndex={-1} ref={heading}>
                  {showAccessDemo ? 'Let Drasil handle routine checks' : 'Cases for review'}
                </h1>
                <p className={styles.intro}>
                  {showAccessDemo
                    ? 'Decide whether to restore River’s access. Then see when Drasil can do it for you.'
                    : actionable.length +
                      (actionable.length === 1 ? ' case needs' : ' cases need') +
                      ' a decision. ' +
                      waiting.length +
                      ' waiting for a reply or follow-up.'}
                </p>
              </div>
            </div>
            {last && offerRule ? (
              <div className={styles.offer}>
                <div role="status">
                  <strong>{last.item.name}’s case is closed.</strong>
                  <p>
                    Drasil could restore access automatically after verification if nothing else
                    needs review.
                  </p>
                </div>
                <ActionButton
                  ref={offerTrigger}
                  onClick={() => {
                    nextFocus.current = 'heading';
                    // A new exception can move ahead of the current case when the rule runs.
                    setSelected(item?.id);
                    setView('preview');
                  }}
                >
                  Preview rule
                </ActionButton>
              </div>
            ) : (
              <div role="status" className={styles.receipt}>
                {last && !selected && (
                  <span>
                    {last.item.name} · {receipts[last.action]}
                  </span>
                )}
              </div>
            )}
            <div className={styles.workspace} key={session}>
              <section className={styles.case} aria-label="Current case">
                {item ? (
                  <>
                    <div className={styles.tag}>
                      <span>{item.name}</span>
                      {item.reasonRequired && (
                        <span className={styles.warn}>Reason required to kick or ban</span>
                      )}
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
                          tone={
                            option === 'ban' ? 'danger' : option === 'kick' ? 'warning' : 'neutral'
                          }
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
                          setOfferRule(action === 'restore' && showAccessDemo);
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
                <h2>Other cases</h2>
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
                {waiting.length > 0 && (
                  <details className={styles.waiting}>
                    <summary>Waiting ({waiting.length})</summary>
                    {waiting.map(({ item: pending }) => (
                      <p key={pending.id}>
                        {pending.name} ·{' '}
                        {pending.reviewAfter ? 'Follow-up in 30 minutes' : 'Awaiting reply'}
                      </p>
                    ))}
                  </details>
                )}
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
              </aside>
              <section className={styles.rules}>
                <div>
                  <h2>{item?.kind === 'pitch' ? 'Advertising rules' : 'Current rule'}</h2>
                  <p className={styles.muted}>{entry.prompt}</p>
                </div>
                {editRule}
              </section>
            </div>
          </div>
        )}
        <div hidden={!editing}>
          <ProtocolEditor
            key={session + '-' + (reviewing ? item?.kind : last?.item.kind)}
            {...editor}
            initialText={entry.initialText}
            acceptedExample={fresh}
          />
        </div>
      </main>
    </Foundation>
  );
}
