import type { ReportIdentityReview as Review } from '@drasil/contracts';
import { Timestamp } from '@/components/workspace/Timestamp';
import { PersonLink } from '@/components/members/Person';
import { MemberId } from '@/components/members/MemberId';
import styles from './InboxReview.module.css';

const reasons: Record<NonNullable<Review['reason']>, string> = {
  submission_recovery: 'The selected report needs submission reconciliation',
  no_match: 'No matching account was found',
  ambiguous: 'More than one account matched',
  conflicting_anchors: 'Account references conflicted',
  uncertain_text: 'Account details were unclear',
  incomplete_coverage: 'The member lookup was incomplete',
  evidence_unavailable: 'Evidence was unavailable',
  evidence_over_budget: 'Evidence exceeded processing limits',
  provider_failure: 'Evidence processing was unavailable',
  lookup_failure: 'The member lookup failed',
  rejected: 'The reporter rejected the suggested account',
  confirmation_timeout: 'The reporter did not answer the confirmation',
};
const coverage: Record<NonNullable<Review['coverageKind']>, string> = {
  complete: 'Complete member lookup',
  partial: 'Partial member lookup',
  unavailable: 'Coverage unavailable',
  not_required: 'Validated account reference, name lookup not required',
};
type Candidate = Review['candidates'][number];

const fieldNames: Record<Candidate['matchedFields'][number], string> = {
  username: 'username',
  globalName: 'account display name',
  nickname: 'server nickname',
  displayName: 'display name',
  userId: 'member ID',
  messageAuthor: 'message author',
};

function PossibleMember({ candidate, guildId }: { candidate: Candidate; guildId: string }) {
  if (candidate.serverId !== guildId) return <li>Account details unavailable for this server.</li>;
  const name =
    candidate.nickname ?? candidate.globalName ?? candidate.displayName ?? candidate.username;
  return (
    <li>
      <div className={styles.names}>
        <strong>
          <PersonLink guildId={guildId} userId={candidate.discordUserId} label={name} />
        </strong>
        {candidate.username && candidate.username !== name && <bdi>@{candidate.username}</bdi>}
        {candidate.globalName &&
          candidate.globalName !== name &&
          candidate.globalName !== candidate.username && <bdi>{candidate.globalName}</bdi>}
      </div>
      <div className={styles.match}>
        <span>
          {candidate.matchedFields.length
            ? 'Matched on ' + candidate.matchedFields.map((field) => fieldNames[field]).join(', ')
            : 'Match details unavailable'}
        </span>
        <details>
          <summary>Member ID</summary>
          <MemberId userId={candidate.discordUserId} />
        </details>
      </div>
    </li>
  );
}

function renderReviewStatus(review: Review) {
  return (
    <div className={styles.reviewStatus}>
      {review.phase !== 'resolved' && (
        <span>
          {review.phase === 'acknowledged'
            ? 'Acknowledged, review remains open'
            : 'Awaiting staff review'}
        </span>
      )}
      <span>
        {review.delivery === 'delivered'
          ? 'Moderator notification delivered'
          : review.delivery === 'pending'
            ? 'Moderator notification pending'
            : 'Notification delivery unknown'}
      </span>
      <span>
        {review.receipt === 'sent'
          ? 'Reporter receipt sent'
          : review.receipt === 'pending'
            ? 'Reporter receipt pending'
            : 'Reporter receipt unknown'}
      </span>
    </div>
  );
}
function renderReviewDetails(review: Review, guildId: string) {
  return (
    <details className={styles.reviewDetails}>
      <summary>Review details</summary>
      {review.acknowledgedAt && (
        <p>
          <Timestamp value={review.acknowledgedAt} prefix="Acknowledged" />
          {review.acknowledgedBy && (
            <>
              {' '}
              by <PersonLink guildId={guildId} userId={review.acknowledgedBy} />
            </>
          )}
        </p>
      )}
      {review.resolvedAt && (
        <p>
          <Timestamp value={review.resolvedAt} prefix="Resolved" />
          {review.resolvedBy && (
            <>
              {' '}
              by <PersonLink guildId={guildId} userId={review.resolvedBy} />
            </>
          )}
        </p>
      )}
      <dl>
        <dt>Member lookup</dt>
        <dd>{review.coverageKind ? coverage[review.coverageKind] : 'Not established'}</dd>
        <dt>Possible matches</dt>
        <dd>{review.candidateCount ?? 'Not established'}</dd>
        <dt>Evidence revision</dt>
        <dd>{review.evidenceRevision ?? 'Unknown'}</dd>
      </dl>
    </details>
  );
}
export function ReportIdentityReview({
  review,
  guildId,
}: {
  review: Review | null | undefined;
  guildId: string;
}) {
  if (!review) return null;
  return (
    <section aria-label="Identity review">
      <h2>{review.phase === 'resolved' ? 'Review resolved' : 'Needs admin review'}</h2>
      {review.reason && (
        <p>
          <span className={styles.reason}>When review began</span>
          <span>{reasons[review.reason]}</span>
        </p>
      )}
      {review.candidates.length > 0 && (
        <div className={styles.candidates}>
          <h3>
            Current possible matches
            {review.candidateCount && review.candidateCount > review.candidates.length
              ? ` · showing ${review.candidates.length} of ${review.candidateCount}`
              : null}
          </h3>
          <ul>
            {review.candidates.map((candidate) => (
              <PossibleMember key={candidate.candidateId} candidate={candidate} guildId={guildId} />
            ))}
          </ul>
        </div>
      )}
      {renderReviewStatus(review)}
      {renderReviewDetails(review, guildId)}
    </section>
  );
}
