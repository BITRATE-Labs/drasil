import {
  readAutomaticModerationResponse,
  selectCaseReviews,
  type CaseReview,
  type CaseReviewFacts,
  type CaseReviewFailure,
} from '@drasil/application';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
  type VerificationEvent,
} from '../repositories/types';
import type { CaseReviewReminderSettings } from './caseReviewReminderSettings';
import { getSupportThreadReminderState } from './supportThreadReminderState';
import { getVerificationActionFailures } from './verificationActionFailures';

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

function failureFor(event: VerificationEvent): CaseReviewFailure | undefined {
  const failures = getVerificationActionFailures(event.metadata).map((f) => f.action);
  const response = readAutomaticModerationResponse(event.metadata);
  const steps =
    response && response.attention !== 'resolved' ? response.failures.map((f) => f.step) : [];
  if (
    event.containment_status === CaseContainmentStatus.INCOMPLETE ||
    failures.some((action) => ['case_role', 'restrict', 'role_quarantine'].includes(action)) ||
    steps.includes('role')
  )
    return 'protection';
  if (failures.includes('thread') || steps.includes('thread')) return 'contact';
  if (failures.includes('notification') || steps.includes('notification')) return 'delivery';
  if (failures.includes('private_evidence_thread')) return 'evidence_thread';
  if (failures.includes('persistence') || steps.includes('persistence')) return 'record';
  if (steps.includes('kick')) return 'kick';
  return undefined;
}

function activityFor(event: VerificationEvent): Pick<CaseReviewFacts, 'activity' | 'activityAt'> {
  const respondedAt = getSupportThreadReminderState(event.metadata).userRespondedAt;
  if (respondedAt && Number.isFinite(Date.parse(respondedAt)))
    return { activity: 'reply', activityAt: Date.parse(respondedAt) };
  const metadata = event.metadata;
  if (
    metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    Array.isArray(metadata.subject_evidence_message_ids) &&
    metadata.subject_evidence_message_ids.some((id) => typeof id === 'string' && id.length > 0)
  ) {
    return { activity: 'evidence', activityAt: event.updated_at.getTime() };
  }
  return {};
}

export function caseReviewFacts(
  event: VerificationEvent,
  settings: CaseReviewReminderSettings,
  now: number
): PendingCaseFacts {
  const metadata =
    event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
      ? event.metadata
      : {};
  const departed = metadata.membership_state === 'left_or_removed';
  const ordinaryDue = event.updated_at.getTime() + settings.staleHours * HOUR;
  const ageDeadline =
    event.created_at.getTime() + Math.max(settings.veryStaleDays * 24, settings.staleHours) * HOUR;
  const olderRestriction = !departed && now >= ageDeadline;
  const ownerId =
    typeof metadata.review_owner_id === 'string' && /^[\w-]+$/.test(metadata.review_owner_id)
      ? metadata.review_owner_id
      : undefined;
  return {
    id: event.id,
    event,
    departed,
    olderRestriction,
    dueAt: olderRestriction ? ageDeadline : ordinaryDue,
    failure: failureFor(event),
    ...activityFor(event),
    reviewAfter: event.review_after?.getTime(),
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
    event.case_kind === CaseKind.STANDARD &&
    event.containment_status === CaseContainmentStatus.NOT_APPLICABLE &&
    event.attention_state === CaseAttentionState.REVIEW_REQUIRED
  );
}
