import type { ReactNode } from 'react';
import type { ProtocolRehearsal, ProtocolState } from '@drasil/application/protocols';
import { ActionButton } from '../workspace/Foundation';
import { outcomeLabels } from '../protocols/ProtocolReview';
import { nextAccessChecks, previewAutomaticAccess } from './practice';
import styles from './PracticeQueue.module.css';

export function AccessRule({
  state,
  onTry,
  children,
}: {
  readonly state: ProtocolState;
  readonly onTry: (rehearsal: ProtocolRehearsal) => void;
  readonly children: ReactNode;
}) {
  const { comparison, rehearsal } = previewAutomaticAccess(state);
  const passes = comparison.examples.filter(
    ({ id }) => id === 'clean-pass' || id === 'concurrent-report'
  );
  const other = comparison.examples.filter((example) => !passes.includes(example));

  function outcomes(examples: typeof passes) {
    return (
      <dl className={styles.outcomes}>
        {examples.map(({ id, label, before, after }) => (
          <div key={id}>
            <dt>{label}</dt>
            <dd>
              {before.outcome !== after.outcome ? (
                <>
                  <span className="visually-hidden">Current outcome </span>
                  <span className={styles.muted}>{outcomeLabels[before.outcome]}</span>
                  <span aria-hidden="true"> → </span>
                  <span className="visually-hidden">Proposed outcome </span>
                  <strong className={styles.changed}>{outcomeLabels[after.outcome]}</strong>
                </>
              ) : (
                outcomeLabels[after.outcome]
              )}
            </dd>
          </div>
        ))}
      </dl>
    );
  }
  return (
    <>
      <p className={styles.intro}>
        When someone picks the role meant to catch bots, Drasil would let them back in after they
        pass verification. Reports, warnings and other open cases still need a moderator.
      </p>
      <h2>What would change</h2>
      {outcomes(passes)}
      <details className={styles.more}>
        <summary>{other.length} more examples</summary>
        {outcomes(other)}
      </details>
      <div className={styles.actions}>
        <ActionButton className={styles.primary} onClick={() => onTry(rehearsal)}>
          Try this rule
        </ActionButton>
        {children}
      </div>
    </>
  );
}

export function AccessResults({
  state,
  next,
  onContinue,
  children,
}: {
  readonly state: ProtocolState;
  readonly next: string;
  readonly onContinue: () => void;
  readonly children: ReactNode;
}) {
  const checks = nextAccessChecks(state);
  return (
    <>
      <p className={styles.intro}>
        The rule applies to new cases in this demo. Earlier decisions stay the same.
      </p>
      <h2>Two members passed verification</h2>
      <dl className={styles.outcomes}>
        {checks.map(({ name, summary, decision }) => (
          <div key={name}>
            <dt>
              <strong>{name}</strong>
              <span className={styles.muted}>{summary}</span>
            </dt>
            <dd className={decision.outcome === 'restore' ? styles.changed : styles.warn}>
              {decision.outcome === 'restore'
                ? 'Access restored automatically'
                : decision.outcome === 'staff'
                  ? 'Needs a moderator'
                  : outcomeLabels[decision.outcome]}
            </dd>
          </div>
        ))}
      </dl>
      <div className={styles.actions}>
        <ActionButton className={styles.primary} onClick={onContinue}>
          {next}
        </ActionButton>
        {children}
      </div>
    </>
  );
}
