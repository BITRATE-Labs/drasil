import type { ReactNode } from 'react';
import { DiscordText, PersonLink } from '@/components/members/Person';
import type { CaseDetail } from '@drasil/contracts';
import { Timestamp } from '@/components/workspace/Timestamp';
import type { CaseWorkspaceData } from '@/lib/moderationWorkspaceTypes';
import { recordLabel } from './caseRecordLabel';
import styles from './CaseHistory.module.css';

export function CaseHistory({
  detail,
  actorUserId,
  staffReview,
  headingId,
  contextLink,
}: {
  readonly detail: CaseDetail;
  readonly actorUserId?: string | null;
  readonly staffReview?: CaseWorkspaceData['staffReview'];
  readonly headingId?: string;
  readonly contextLink?: ReactNode;
}) {
  const outcomes = [...detail.moderationOutcomes].sort(
    (a, b) =>
      (b.occurredAt ? Date.parse(b.occurredAt) : -Infinity) -
      (a.occurredAt ? Date.parse(a.occurredAt) : -Infinity)
  );
  return (
    <section className={styles.history} aria-label="Moderation history">
      <header>
        <h2 id={headingId} tabIndex={headingId ? -1 : undefined}>
          Moderation history
        </h2>
        <span>
          {outcomes.length} {outcomes.length === 1 ? 'action' : 'actions'}
        </span>
      </header>
      {contextLink}
      {outcomes.length ? (
        <ol>
          {outcomes.map((outcome) => (
            <li key={outcome.id}>
              <h3>
                {recordLabel(outcome.outcomeType)} · {recordLabel(outcome.source)}
              </h3>
              {outcome.occurredAt ? (
                <Timestamp value={outcome.occurredAt} />
              ) : (
                <p>Time not recorded</p>
              )}
              {outcome.actorId ? (
                <p>
                  By{' '}
                  <PersonLink
                    guildId={detail.guildId}
                    userId={outcome.actorId}
                    label={outcome.actorId === actorUserId ? 'You' : null}
                  />
                </p>
              ) : null}
              {outcome.reason ? (
                <p className={styles.reason}>
                  <DiscordText text={outcome.reason} guildId={detail.guildId} />
                </p>
              ) : null}
            </li>
          ))}
        </ol>
      ) : (
        <p>No moderation actions recorded.</p>
      )}
      {staffReview?.reviewedAt && (
        <p>
          <Timestamp prefix="Staff review completed" value={staffReview.reviewedAt} />
          {staffReview.reviewedBy && (
            <>
              {' '}
              by{' '}
              <PersonLink
                guildId={detail.guildId}
                userId={staffReview.reviewedBy}
                label={staffReview.reviewedBy === actorUserId ? 'You' : null}
              />
            </>
          )}
        </p>
      )}
    </section>
  );
}
