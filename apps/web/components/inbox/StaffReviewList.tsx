import { memberHeading } from '@/lib/casePresentation';
import type { StaffReviewEntry } from '@/lib/staffReviewInbox';
import type { WorkspaceActions } from '@/lib/workspaceActionTypes';
import { Timestamp } from '@/components/workspace/Timestamp';
import { StaffReviewAction } from './StaffReviewAction';
import styles from './InboxWorkspace.module.css';
import reviewStyles from './StaffReview.module.css';

const activityLabels = {
  reply: 'Member replied before closing',
  evidence: 'New evidence before closing',
};

/** Rows keep the supplied order. A case without recorded activity makes no claim about it. */
export function StaffReviewList({
  guildId,
  reviews,
  returnHref,
  action,
}: {
  readonly guildId: string;
  readonly reviews: readonly StaffReviewEntry[];
  readonly returnHref: string;
  readonly action: WorkspaceActions['staffReviewAction'];
}) {
  if (reviews.length === 0) return null;
  return (
    <section aria-label="Staff review" className={styles.parkedRecovery}>
      <h2 className={styles.queueHeading}>
        Staff review <span>{reviews.length}</span>
      </h2>
      <p className={reviewStyles.intro}>Closed automatically. Member access is unchanged.</p>
      <ul className={`${styles.queueList} ${reviewStyles.list}`}>
        {reviews.map((review) => (
          <li key={review.caseId}>
            <a
              href={`/admin/guild/${encodeURIComponent(guildId)}/cases/${encodeURIComponent(review.caseId)}?${new URLSearchParams({ returnTo: returnHref })}`}
            >
              <strong>
                <bdi>{memberHeading(review.displayLabel, review.userId)}</bdi>
              </strong>
              {review.priorActivity && <span>{activityLabels[review.priorActivity]}</span>}
              <span className={styles.rowDate}>
                <Timestamp prefix="Closed" value={review.closedAt} />
              </span>
            </a>
            <StaffReviewAction guildId={guildId} caseId={review.caseId} action={action} />
          </li>
        ))}
      </ul>
    </section>
  );
}
