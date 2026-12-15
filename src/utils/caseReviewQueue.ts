import {
  readAutomaticModerationResponse,
  selectCaseReviews,
  type CaseReview,
  type CaseReviewFacts,
  type CaseReviewFailure,
} from '@drasil/application';
import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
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

function metadataRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function trapReview(
  event: VerificationEvent,
  metadata: Record<string, unknown> = metadataRecord(event.metadata)
): CaseReviewFailure | 'trap_review' | undefined {
  const hold = metadataRecord(metadata.trap_check_hold);
  const receipt = metadataRecord(metadata.trap_check);
  const current = event.captcha_challenges;
  const release = metadataRecord(metadata.trap_release);
  const confirmation = metadataRecord(metadata.trap_restriction_confirmed);
  const confirmed =
    confirmation.case_role_id === metadata.trap_case_role_id &&
    typeof confirmation.case_role_id === 'string' &&
    confirmation.attempt_id === (release.attempt_id ?? null) &&
    confirmation.challenge_id === (hold.challenge_id ?? null) &&
    confirmation.generation === (hold.generation ?? null);
  if (release.attempt_id && !confirmed) return 'restriction_unconfirmed';
  const held = hold.effect === 'held';
  if (
    !held &&
    receipt.effect !== 'delivery_failed' &&
    receipt.effect !== 'delivered' &&
    current?.request_source !== CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE
  )
    return;

  // A retry keeps the challenge ID. Match the generation before using a hold
  // recorded after a pass. Delivery alone cannot confirm a restriction.
  const bound = hold.challenge_id !== undefined;
  const matches = (record: Record<string, unknown>): boolean =>
    !current || (record.challenge_id === current.id && record.generation === current.generation);
  if (
    held &&
    !confirmed &&
    (hold.reason === 'trap_compensation_failed' ||
      hold.reason === 'trap_role_review' ||
      hold.restriction_unconfirmed === true) &&
    (!bound || matches(hold))
  )
    return 'restriction_unconfirmed';

  if (
    current &&
    Array.isArray(metadata.trap_review_history) &&
    metadata.trap_review_history.some((entry) => matches(metadataRecord(entry)))
  )
    return;
  if (current?.delivered_at) {
    if (current.status === CaptchaChallengeStatus.FAILED) return 'check_failed';
    if (current.status === CaptchaChallengeStatus.EXPIRED) return 'check_expired';
  }
  const awaitingDelivery =
    !current || (current.status === CaptchaChallengeStatus.PENDING && !current.delivered_at);
  if (
    awaitingDelivery &&
    (current?.delivery_error_code || (receipt.effect === 'delivery_failed' && matches(receipt)))
  )
    return 'check_delivery';

  // Cancelling an undelivered replacement does not complete a pre-issue handoff.
  const stillHeld =
    !current?.delivered_at &&
    current?.status !== CaptchaChallengeStatus.BYPASSED &&
    current?.status !== CaptchaChallengeStatus.PASSED;
  if (held && (bound ? matches(hold) : stillHeld))
    return hold.staff_notice === 'failed' ? 'trap_alert' : 'trap_review';
  if (
    current?.status === CaptchaChallengeStatus.PASSED &&
    current.pass_effect === CaptchaChallengePassEffect.EVIDENCE_ONLY
  )
    return 'trap_review';
  return undefined;
}

function failureFor(
  event: VerificationEvent,
  trap: ReturnType<typeof trapReview>
): CaseReviewFailure | undefined {
  if (trap === 'restriction_unconfirmed') return trap;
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
  return trap === 'trap_review' ? undefined : trap;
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
  const metadata = metadataRecord(event.metadata);
  const departed = metadata.membership_state === 'left_or_removed';
  const trap = trapReview(event, metadata);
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
    failure: failureFor(event, trap),
    needsTrapReview: trap === 'trap_review',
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
    metadataRecord(event.metadata).active_moderation_operation == null &&
    event.case_kind === CaseKind.STANDARD &&
    event.containment_status === CaseContainmentStatus.NOT_APPLICABLE &&
    event.attention_state === CaseAttentionState.REVIEW_REQUIRED
  );
}
