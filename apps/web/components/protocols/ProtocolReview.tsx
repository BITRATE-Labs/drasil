import type { Ref } from 'react';
import {
  PROTOCOL_REPEAT_LIMITS,
  protocolChannelSelection,
  type ProtocolChange,
  type ProtocolChannel,
  type ProtocolComparison,
  type ProtocolDecision,
  type ProtocolEditRequest,
  type ProtocolEditResult,
  type ProtocolRule,
} from '@drasil/application/protocols';
import { ActionButton } from '../workspace/Foundation';
import { suggestedLimit, type EditorAnswers } from './editorRequest';
import styles from './ProtocolEditor.module.css';

export const outcomeLabels: Record<ProtocolDecision['outcome'], string> = {
  staff: 'Staff review',
  restore: 'Restore access',
  manual: 'Manual handling',
  send_check: 'Send check',
  wait: 'Wait for reply',
  allow: 'Allow under this rule',
  unchanged: 'Existing handling',
};
const fieldLabels = {
  trap: 'Trap role',
  channelId: 'Portfolio posts',
  advertisingMode: 'Advertising',
  invitedReplies: 'Invited replies in any channel',
  repeat: 'Review threshold',
  guidance: 'Assessment guidance',
};
const trapLabels: Record<ProtocolRule['trap'], string> = {
  manual: 'Staff handle trap roles manually.',
  staff: 'Send a check. Staff review clean passes.',
  restore: 'Send a check. Restore access only after a clean pass with no other concerns.',
};

function channelName(id: string, channels: readonly ProtocolChannel[]): string {
  const channel = channels.find((entry) => entry.id === id);
  if (!channel) return 'Channel ' + id;
  const others = channels.filter((other) => other.id !== id && other.name === channel.name);
  if (!others.length) return '#' + channel.name;
  const context =
    channel.category && others.every((other) => other.category !== channel.category)
      ? channel.category
      : id;
  return '#' + channel.name + ' (' + context + ')';
}

function valueLabel(
  field: ProtocolChange['field'],
  value: ProtocolChange['before'],
  channels: readonly ProtocolChannel[]
): string {
  if (!value) return 'None';
  if (typeof value === 'object')
    return (
      value.count +
      ' pitches in ' +
      value.windowMinutes +
      (value.windowMinutes === 1 ? ' minute' : ' minutes')
    );
  if (field === 'trap') return trapLabels[value as ProtocolRule['trap']];
  if (field === 'channelId') return channelName(value, channels);
  if (field === 'invitedReplies')
    return value === 'allow' ? 'Allow invited replies' : 'Send invited replies to staff';
  return value;
}

export function ruleSummary(rule: ProtocolRule, channels: readonly ProtocolChannel[]): string {
  const ad = rule.advertising;
  return [
    trapLabels[rule.trap],
    rule.manualAdvertising &&
      'Staff review advertising. Promotion alone never triggers a restriction or kick.',
    ad &&
      'Allow portfolios in ' +
        channelName(ad.channelId, channels) +
        '. ' +
        valueLabel('invitedReplies', ad.invitedReplies, channels) +
        '. Review ' +
        valueLabel('repeat', ad.repeat, channels) +
        '.',
    rule.guidance && 'Guidance: ' + rule.guidance,
  ]
    .filter(Boolean)
    .join(' ');
}

interface ComparisonProps {
  readonly comparison: ProtocolComparison;
  readonly channels: readonly ProtocolChannel[];
}

export function Comparison({
  comparison: { changes, examples, advertisingNotice },
  channels,
}: ComparisonProps) {
  // A manual decision or the server’s existing handling has no known disposition.
  const comparable = examples.every(({ before, after }) =>
    [before, after].every(({ outcome }) => outcome !== 'manual' && outcome !== 'unchanged')
  );
  const count = examples.filter(
    (example) => example.before.outcome !== example.after.outcome
  ).length;
  return (
    <section className={styles.comparison} aria-label="Proposed rule">
      <h3>What changes</h3>
      {advertisingNotice && <p className={styles.note}>{advertisingNotice}</p>}
      {changes.map(({ field, before, after }) => (
        <div className={styles.change} key={field}>
          <strong>{fieldLabels[field]}</strong>
          <p>
            <span>Now</span> {valueLabel(field, before, channels)}
          </p>
          <p>
            <span>Proposed</span> {valueLabel(field, after, channels)}
          </p>
        </div>
      ))}
      {changes.some(({ field, after }) => field === 'trap' && after === 'restore') && (
        <p className={styles.note}>
          A clean pass can lift the restriction. Staff still decide if there’s a missing access
          role, a report, another quarantine action or an uncertain result.
        </p>
      )}
      {changes.some((change) => change.field === 'guidance') && (
        <p className={styles.note}>
          These examples use fixed check results and pitch classifications. Changing guidance does
          not rerun detection.
        </p>
      )}
      {changes.length === 1 && changes[0].field === 'repeat' && (
        <p className={styles.note}>The permitted channel and invitation rule stay the same.</p>
      )}
      {changes.some(({ field }) => field === 'repeat') && (
        <p className={styles.note}>
          The new pitch counts toward the limit. Earlier alerts stay open.
        </p>
      )}
      <h3>
        {comparable
          ? count + ' of ' + examples.length + ' outcomes would change'
          : 'How this rule handles ' + examples.length + ' examples'}
      </h3>
      <div className={styles.columns} aria-hidden="true">
        <span>Example</span>
        <span>Now</span>
        <span>Proposed</span>
      </div>
      {examples.map(({ id, label, before, after }) => (
        <details
          key={id}
          className={styles.example}
          data-changed={comparable && before.outcome !== after.outcome}
        >
          <summary>
            <span>{label}</span>
            <span>
              <small>Now </small>
              {outcomeLabels[before.outcome]}
            </span>
            <span>
              <small>Proposed </small>
              {outcomeLabels[after.outcome]}
            </span>
          </summary>
          <p>
            <strong>Now</strong> · {before.reason}
          </p>
          <p>
            <strong>Proposed</strong> · {after.reason}
          </p>
        </details>
      ))}
    </section>
  );
}

function ChannelField({
  matches,
  selected,
}: {
  matches: readonly ProtocolChannel[];
  selected?: string;
}) {
  const value = matches.some(({ id }) => id === selected) ? selected : '';
  return (
    <label>
      Permitted channel
      <select name="channelId" required defaultValue={value}>
        <option value="" disabled>
          Choose a channel
        </option>
        {matches.map((channel) => (
          <option key={channel.id} value={channel.id}>
            {channelName(channel.id, matches)}
          </option>
        ))}
      </select>
    </label>
  );
}

function RepeatFields({ repeat }: { readonly repeat: NonNullable<EditorAnswers['repeat']> }) {
  const limits = PROTOCOL_REPEAT_LIMITS;
  return (
    <>
      <label>
        Distinct pitches
        <input
          name="count"
          required
          type="number"
          min={limits.minCount}
          max={limits.maxCount}
          defaultValue={repeat.count}
        />
      </label>
      <label>
        Time window (minutes)
        <input
          name="minutes"
          required
          type="number"
          min={limits.minMinutes}
          max={limits.maxMinutes}
          defaultValue={repeat.windowMinutes}
        />
      </label>
    </>
  );
}

export function AnsweredDetails({
  request,
  channels,
}: {
  readonly request: EditorAnswers;
  readonly channels: readonly ProtocolChannel[];
}) {
  if (!request.pass && !request.channelId && !request.invitedReplies && !request.repeat)
    return null;
  return (
    <div className={styles.answers}>
      {request.pass && (
        <label>
          After a clean pass
          <select name="pass" defaultValue={request.pass}>
            <option value="staff">Staff decide</option>
            <option value="restore">Restore automatically</option>
          </select>
        </label>
      )}
      {request.channelId && (
        <ChannelField
          matches={protocolChannelSelection(request.text, channels)?.matches ?? []}
          selected={request.channelId}
        />
      )}
      {request.invitedReplies && (
        <label>
          Invited replies in any channel
          <select name="invitedReplies" defaultValue={request.invitedReplies}>
            <option value="allow">Allow invited replies</option>
            <option value="review">Send to staff</option>
          </select>
        </label>
      )}
      {request.repeat && <RepeatFields repeat={request.repeat} />}
    </div>
  );
}

interface ClarificationProps {
  readonly formRef?: Ref<HTMLFormElement>;
  readonly question: Extract<ProtocolEditResult, { kind: 'question' }>;
  readonly request: ProtocolEditRequest;
  readonly channels: readonly ProtocolChannel[];
  readonly current: ProtocolRule;
  readonly onAnswer: (request: ProtocolEditRequest) => void;
}

export function Clarification({
  formRef,
  question,
  request,
  channels,
  current,
  onAnswer,
}: ClarificationProps) {
  const { field } = question;
  const repeat = current.advertising?.repeat;
  const answer = (details: Partial<ProtocolEditRequest>) => onAnswer({ ...request, ...details });
  const selection = field === 'channelId' ? protocolChannelSelection(request.text, channels) : null;
  const suggestion = question.stricter || !repeat ? suggestedLimit(current) : repeat;
  if (field === 'channelId' && !selection?.matches.length)
    return (
      <p role="alert">
        No matching channel is visible. Revise the draft to choose another channel.
      </p>
    );
  if (field === 'repeat' && !suggestion)
    return <p role="alert">This rule already uses the lowest count and longest window.</p>;
  return (
    <section className={styles.question}>
      {request.channelId && <p>{channelName(request.channelId, channels)}</p>}
      {request.invitedReplies && (
        <p>{valueLabel('invitedReplies', request.invitedReplies, channels)}</p>
      )}
      <h3>{question.question}</h3>
      {question.stricter && request.repeat && repeat && (
        <p role="alert">
          Use a lower count or a longer window than {valueLabel('repeat', repeat, channels)}. Keep
          the other limit at least as strict.
        </p>
      )}
      <div className={styles.buttons}>
        {field === 'pass' && (
          <>
            <ActionButton onClick={() => answer({ pass: 'staff' })}>Staff decide</ActionButton>
            <ActionButton onClick={() => answer({ pass: 'restore' })}>
              Restore automatically
            </ActionButton>
          </>
        )}
        {field === 'invitedReplies' && (
          <>
            <ActionButton onClick={() => answer({ invitedReplies: 'allow' })}>
              Allow invited replies
            </ActionButton>
            <ActionButton onClick={() => answer({ invitedReplies: 'review' })}>
              Send to staff
            </ActionButton>
          </>
        )}
        {selection &&
          (selection.explicit ? (
            <form
              ref={formRef}
              className={styles.threshold}
              onSubmit={(event) => {
                event.preventDefault();
                const channelId = new FormData(event.currentTarget).get('channelId');
                if (typeof channelId === 'string' && channelId) answer({ channelId });
              }}
            >
              <ChannelField matches={selection.matches} />
              <ActionButton type="submit">Continue</ActionButton>
            </form>
          ) : (
            selection.matches.map((channel) => (
              <ActionButton key={channel.id} onClick={() => answer({ channelId: channel.id })}>
                {channelName(channel.id, channels)}
              </ActionButton>
            ))
          ))}
        {field === 'repeat' && suggestion && (
          <form
            ref={formRef}
            className={styles.threshold}
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              answer({
                repeat: {
                  count: Number(data.get('count')),
                  windowMinutes: Number(data.get('minutes')),
                },
              });
            }}
          >
            <RepeatFields repeat={request.repeat ?? suggestion} />
            <ActionButton type="submit" className={styles.primary}>
              Compare outcomes
            </ActionButton>
          </form>
        )}
      </div>
    </section>
  );
}
