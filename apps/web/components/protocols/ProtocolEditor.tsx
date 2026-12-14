'use client';

import { useEffect, useRef, useState } from 'react';
import {
  currentProtocol,
  emptyProtocolState,
  PROTOCOL_GUIDANCE_LIMIT,
  type ProtocolEditRequest,
} from '@drasil/application/protocols';
import { ActionButton } from '../workspace/Foundation';
import { AnsweredDetails, Clarification, Comparison, ruleSummary } from './ProtocolReview';
import {
  editorRequest,
  suggestedLimit,
  type EditorMode,
  type EditorRequest,
  type ComparisonResult,
  type ProtocolEditorProps,
} from './editorRequest';
import styles from './ProtocolEditor.module.css';

export type { ProtocolEditorProps, EditorRequest, ComparisonResult } from './editorRequest';

function cleanExample(restores: boolean): string {
  return restores ? 'Send clean passes to staff.' : 'Restore access after a clean check.';
}

interface Review<Draft, Rehearsal> {
  readonly result: ComparisonResult<Draft>;
  readonly revision: number;
  readonly request: EditorRequest;
  readonly rehearsal?: Rehearsal;
}

export function ProtocolEditor<Draft, Rehearsal>({
  current,
  history,
  channels,
  scope,
  canActivate,
  initialText,
  acceptedExample,
  compare,
  rehearse,
  activate,
}: ProtocolEditorProps<Draft, Rehearsal>) {
  const practice = scope === 'practice';
  const { rule, revision } = current;
  const clean = cleanExample(rule.trap === 'restore');
  const stricter = rule.advertising && suggestedLimit(rule);
  const channel = channels.find((entry) => entry.name === 'self-promo') ?? channels[0];
  const [mode, setMode] = useState<EditorMode>('rule');
  const [text, setText] = useState(initialText ?? clean);
  const [guidance, setGuidance] = useState(rule.guidance);
  const [answers, setAnswers] = useState<ProtocolEditRequest>();
  const [review, setReview] = useState<Review<Draft, Rehearsal>>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const response = useRef<HTMLDivElement>(null);
  const confirmation = useRef<HTMLParagraphElement>(null);
  const instruction = mode === 'guidance' ? guidance : text;
  const stale = review && review.revision !== revision;
  const previous = history.filter((entry) => entry.revision < revision).reverse();
  // The manual baseline predates the first stored revision and remains a legal rollback.
  if (revision > 0 && !previous.some((entry) => entry.revision === 0))
    previous.push(currentProtocol(emptyProtocolState(current.guildId)));

  useEffect(() => {
    if (review || message || error)
      (error ? response.current : (confirmation.current ?? response.current))?.focus();
  }, [review, message, error]);

  function clear() {
    setReview(undefined);
    setError('');
    setMessage('');
  }
  function revise(nextMode: EditorMode, example?: string) {
    clear();
    if (nextMode !== mode || example !== undefined) setAnswers(undefined);
    setMode(nextMode);
    if (example) setText(example);
    input.current?.focus();
  }

  async function perform(work: () => Promise<void>) {
    setPending(true);
    setError('');
    setMessage('');
    try {
      await work();
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : 'The rule could not be checked. Try again.'
      );
    } finally {
      setPending(false);
    }
  }
  function propose(request: EditorRequest) {
    setAnswers('text' in request ? request : undefined);
    void perform(async () => {
      if (review?.result.kind === 'comparison') setReview(undefined);
      const result = await compare(request, revision);
      setReview({ request, revision, result });
    });
  }
  function runExamples() {
    if (!review || review.result.kind !== 'comparison' || stale) return;
    const { draft } = review.result;
    void perform(async () => {
      const rehearsal = await rehearse(draft);
      setReview({ ...review, rehearsal });
    });
  }
  function accept() {
    if (!review || review.rehearsal === undefined || !canActivate || stale) return;
    const { rehearsal } = review;
    const changes = review.result.kind === 'comparison' ? review.result.comparison.changes : [];
    void perform(async () => {
      await activate(rehearsal, review.revision);
      setAnswers(undefined);
      setReview(undefined);
      const trap = changes.find((change) => change.field === 'trap');
      const guidance = changes.find((change) => change.field === 'guidance');
      if (guidance) setGuidance(String(guidance.after ?? ''));
      if (trap) setText(cleanExample(trap.after === 'restore'));
      else if (changes.some((change) => change.field === 'channelId' && change.after))
        setText('Be stricter about repeat pitches.');
      setMessage(
        practice
          ? 'Rule accepted for future practice cases. Existing cases and decisions are unchanged.'
          : 'Rule activated for future cases. Existing cases and decisions are unchanged.'
      );
    });
  }
  const suggestedAd = rule.advertising
    ? 'Be stricter about repeat pitches.'
    : 'Allow advertising in #' + channel?.name + '.';
  const result = review?.result;
  return (
    <fieldset
      className={styles.editor}
      disabled={pending}
      aria-busy={pending}
      aria-label="Rules for future cases"
    >
      <div className={styles.current}>
        <h2>
          {practice ? 'Practice rule' : 'Server rule'} · Version {revision}
        </h2>
        <p>{ruleSummary(rule, channels)}</p>
        {previous.length > 0 && (
          <details className={styles.versions}>
            <summary>Previous versions</summary>
            {previous.map((entry) => (
              <div key={entry.revision}>
                <p>
                  <strong>Version {entry.revision}</strong> · {ruleSummary(entry.rule, channels)}
                </p>
                <ActionButton
                  onClick={() => propose({ kind: 'rollback', revision: entry.revision })}
                >
                  Compare version {entry.revision}
                </ActionButton>
              </div>
            ))}
          </details>
        )}
      </div>
      <div className={styles.compose}>
        <div className={styles.examples}>
          <button
            type="button"
            aria-pressed={mode === 'rule' && text === clean}
            onClick={() => revise('rule', clean)}
          >
            Clean checks
          </button>
          {channel && (
            <button
              type="button"
              aria-pressed={mode === 'rule' && text === suggestedAd}
              onClick={() => revise('rule', suggestedAd)}
            >
              {rule.advertising ? 'Repeat pitches' : 'Advertising in #' + channel.name}
            </button>
          )}
          <button
            type="button"
            aria-pressed={mode === 'guidance'}
            onClick={() => revise('guidance')}
          >
            Guidance
          </button>
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            propose(editorRequest(mode, instruction, answers, new FormData(event.currentTarget)));
          }}
        >
          <label>
            {mode === 'guidance'
              ? 'What should Drasil consider when assessing a pitch?'
              : 'What should change for future cases?'}
            <textarea
              ref={input}
              rows={2}
              required
              maxLength={PROTOCOL_GUIDANCE_LIMIT}
              placeholder={
                mode === 'guidance'
                  ? 'Look for a request from another member in the same channel.'
                  : 'Describe one change or choose an example.'
              }
              value={instruction}
              onChange={(event) => {
                clear();
                setAnswers(undefined);
                if (mode === 'guidance') setGuidance(event.target.value);
                else setText(event.target.value);
              }}
            />
          </label>
          {mode === 'rule' && !review && answers && (
            <AnsweredDetails request={answers} channels={channels} />
          )}
          {mode === 'rule' && stricter && (
            <p className={styles.note}>
              To keep the channel and invitation exceptions, change only the limit. Try “Flag{' '}
              {stricter.count} pitches in {stricter.windowMinutes}{' '}
              {stricter.windowMinutes === 1 ? 'minute' : 'minutes'}”.
            </p>
          )}
          <div className={styles.buttons}>
            {(!review || stale || (error && review.result.kind !== 'question')) && (
              <ActionButton className={styles.primary} type="submit" disabled={!instruction.trim()}>
                Compare outcomes
              </ActionButton>
            )}
            {review && (
              <button type="button" className={styles.link} onClick={() => revise(mode)}>
                Revise draft
              </button>
            )}
          </div>
        </form>
      </div>
      <div ref={response} className={styles.response} tabIndex={-1}>
        {pending && <p role="status">Checking the rule…</p>}
        {error && <p role="alert">{error}</p>}
        {message && (
          <>
            <div className={styles.accepted}>
              <p role="status">{message}</p>
              {previous[0] && (
                <ActionButton
                  onClick={() => propose({ kind: 'rollback', revision: previous[0].revision })}
                >
                  Revert to version {previous[0].revision}
                </ActionButton>
              )}
            </div>
            {acceptedExample}
          </>
        )}
        {stale ? (
          <p role="alert">The active rule changed. Compare again before rehearsing.</p>
        ) : result?.kind === 'unsupported' ? (
          <p role="alert">{result.message}</p>
        ) : result?.kind === 'question' && review && 'text' in review.request ? (
          <Clarification
            question={result}
            current={rule}
            channels={channels}
            request={review.request}
            onAnswer={propose}
          />
        ) : (
          result?.kind === 'comparison' &&
          review && (
            <>
              {'kind' in review.request && (
                <p>Restore version {review.request.revision} for future cases</p>
              )}
              <Comparison comparison={result.comparison} channels={channels} />
              <div className={styles.commit}>
                {review.rehearsal === undefined ? (
                  <>
                    <p>Run these examples without changing any member’s access.</p>
                    <ActionButton className={styles.primary} onClick={runExamples}>
                      Rehearse rule
                    </ActionButton>
                  </>
                ) : (
                  <>
                    <p role="status" tabIndex={-1} ref={confirmation}>
                      Rehearsed on {result.comparison.examples.length} examples.{' '}
                      {canActivate
                        ? 'Only future cases will use this rule.'
                        : 'An administrator can review and activate this draft.'}
                    </p>
                    {canActivate && (
                      <ActionButton className={styles.primary} onClick={accept}>
                        {practice ? 'Accept in practice' : 'Activate for this server'}
                      </ActionButton>
                    )}
                  </>
                )}
              </div>
            </>
          )
        )}
      </div>
    </fieldset>
  );
}
