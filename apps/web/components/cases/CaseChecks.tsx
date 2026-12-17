import type { ReactNode } from 'react';
import type { CaseWorkspaceData } from '@/lib/moderationWorkspaceTypes';
import { detectionSignal } from '@/lib/casePresentation';
import { DetectionReason, OriginalDetectionRecord } from './DetectionReason';
import type { CaseDetail } from '@drasil/contracts';
import { Timestamp } from '@/components/workspace/Timestamp';
import { recordLabel } from './caseRecordLabel';
import styles from './CaseChecks.module.css';

export function CaseChecks({
  detail,
  opening,
  headingId,
  contextLink,
}: {
  readonly detail: CaseDetail;
  readonly opening?: CaseWorkspaceData['opening'];
  readonly headingId?: string;
  readonly contextLink?: ReactNode;
}) {
  const checks = detail.detectionHistory
    .filter((item) => item.detectionType !== 'user_report')
    .sort(
      (a, b) =>
        (b.detectedAt ? Date.parse(b.detectedAt) : -Infinity) -
        (a.detectedAt ? Date.parse(a.detectedAt) : -Infinity)
    );
  const [latest, ...earlier] = checks;
  if (!latest) return null;
  const check = (item: CaseDetail['detectionHistory'][number]) => (
    <article key={item.id} className={styles.check}>
      <header>
        <h3>{recordLabel(item.detectionType)}</h3>
        {item.detectedAt && <Timestamp value={item.detectedAt} />}
      </header>
      {opening?.detectionId === item.id &&
      opening.source === 'moderator' &&
      opening.openedBy &&
      opening.reason ? (
        <>
          <p>Opened this case</p>
          <OriginalDetectionRecord reasons={item.reasons} />
        </>
      ) : (
        <ul>
          {item.reasons.map((reason, index) => (
            <li key={index}>
              <DetectionReason guildId={detail.guildId} type={item.detectionType} reason={reason} />
            </li>
          ))}
        </ul>
      )}
      {detectionSignal(item.detectionType, item.confidence) !== null && (
        <p className={styles.muted}>Check confidence {Math.round(item.confidence * 100)}%</p>
      )}
    </article>
  );
  return (
    <section className={styles.section} aria-label="Member detection history">
      <div className={styles.sectionHeading}>
        <h2 id={headingId} tabIndex={headingId ? -1 : undefined}>
          Member detection history
        </h2>
        <span>
          {checks.length} {checks.length === 1 ? 'check' : 'checks'}
        </span>
      </div>
      {contextLink}
      {check(latest)}
      {earlier.length ? (
        <details className={styles.disclosure}>
          <summary>
            Earlier checks <span>{earlier.length}</span>
          </summary>
          {earlier.map(check)}
        </details>
      ) : null}
    </section>
  );
}
