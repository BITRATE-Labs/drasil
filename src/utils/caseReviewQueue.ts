import {
  readCaseReview,
  readCaseMetadata,
  selectCaseReviews,
  type CaseReview,
  type CaseReviewFacts,
} from '@drasil/application';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
  type VerificationEvent,
} from '../repositories/types';
import type { CaseReviewReminderSettings } from './caseReviewReminderSettings';
export { trapReview } from '@drasil/application';

const HOUR = 60 * 60 * 1000;
export const REVIEW_DELAY = 24 * HOUR;

export interface PendingCaseFacts extends CaseReviewFacts {
  readonly event: VerificationEvent;
  readonly departed: boolean;
}
export type PendingReview = CaseReview<PendingCaseFacts>;
export type CaseReviews = ReturnType<typeof selectCaseReviews<PendingCaseFacts>>;

export function isReviewable(
  event: VerificationEvent | null,
  guildId: string
): event is VerificationEvent {
  return Boolean(
    event &&
    event.server_id === guildId &&
    event.user_id &&
    event.status === VerificationStatus.PENDING &&
    event.attention_state !== CaseAttentionState.PARKED &&
    !event.resolved_at
  );
}

export function caseReviewFacts(
  event: VerificationEvent,
  settings: CaseReviewReminderSettings,
  now: number
): PendingCaseFacts {
  const metadata = readCaseMetadata(event.metadata);
  const { facts, departed } = readCaseReview(event, settings, now);
  const ownerId =
    typeof metadata.review_owner_id === 'string' && /^[\w-]+$/.test(metadata.review_owner_id)
      ? metadata.review_owner_id
      : undefined;
  return {
    ...facts,
    event,
    departed,
    ownerId: event.review_after ? ownerId : undefined,
  };
}

export function pendingCaseReviews(
  guildId: string,
  events: VerificationEvent[],
  settings: CaseReviewReminderSettings,
  now: number
): CaseReviews {
  return selectCaseReviews(
    events
      .filter((event) => isReviewable(event, guildId))
      .map((event) => caseReviewFacts(event, settings, now)),
    now
  );
}

export function canTakeReview(review: PendingReview): boolean {
  const event = review.item.event;
  return (
    review.reason === 'overdue' &&
    !event.review_after &&
    !event.quarantine_attempt_id &&
    readCaseMetadata(event.metadata).active_moderation_operation == null &&
    event.case_kind === CaseKind.STANDARD &&
    event.containment_status === CaseContainmentStatus.NOT_APPLICABLE &&
    event.attention_state === CaseAttentionState.REVIEW_REQUIRED
  );
}
