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

function caseMetadata(event: VerificationEvent): Record<string, unknown> {
  const value = event.metadata;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function outstandingActivity(
  metadata: Record<string, unknown>
): { kind: 'reply' | 'evidence'; at: number } | undefined {
  const activity = metadata.review_activity;
  // Existing cases can have a first reply but no review marker. A null marker explicitly
  // acknowledges that history on assignment or reopen. Evidence IDs alone have no date.
  if (activity === undefined) {
    const first = getSupportThreadReminderState(metadata).userRespondedAt;
    if (first && Number.isFinite(Date.parse(first)))
      return { kind: 'reply', at: Date.parse(first) };
    return undefined;
  }
  if (
    activity &&
    typeof activity === 'object' &&
    'kind' in activity &&
    'at' in activity &&
    (activity.kind === 'reply' || activity.kind === 'evidence') &&
    typeof activity.at === 'string' &&
    Number.isFinite(Date.parse(activity.at))
  ) {
    return { kind: activity.kind, at: Date.parse(activity.at) };
  }
  return undefined;
}

export function caseReviewFacts(
  event: VerificationEvent,
  settings: CaseReviewReminderSettings,
  now: number
): PendingCaseFacts {
  const metadata = caseMetadata(event);
  const departed = metadata.membership_state === 'left_or_removed';
  const activity = outstandingActivity(metadata);
  const interval = settings.staleHours * HOUR;
  const reviewAfter = event.review_after?.getTime();
  // An unrelated write cannot move an unanswered reply back into the waiting queue.
  const ordinaryDue = Math.min(event.updated_at.getTime(), activity?.at ?? Infinity) + interval;
  const fresh = activity && (now < activity.at + interval || (reviewAfter ?? 0) > now);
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
    activity: fresh ? activity.kind : undefined,
    activityAt: fresh ? activity.at : undefined,
    reviewAfter,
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
    caseMetadata(event).active_moderation_operation == null &&
    event.case_kind === CaseKind.STANDARD &&
    event.containment_status === CaseContainmentStatus.NOT_APPLICABLE &&
    event.attention_state === CaseAttentionState.REVIEW_REQUIRED
  );
}
