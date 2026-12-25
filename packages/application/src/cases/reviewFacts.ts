import { readAutomaticModerationResponse } from '../moderation/automaticResponse';
import type { CaseReviewFailure, CaseReviewFacts } from './reviewPriority';
import type { CaseReviewReminderSettings } from './reviewSettings';
import {
  readCaseMetadata,
  getSupportThreadReminderState,
  getVerificationActionFailures,
} from './reviewMetadata';

const HOUR = 60 * 60 * 1000;

/** The fields shared by Discord's staff review and the dashboard's authorized queue read. */
export interface CaseReviewSnapshot {
  readonly id: string;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly review_after?: Date | null;
  readonly containment_status?: 'not_applicable' | 'in_progress' | 'contained' | 'incomplete';
  readonly metadata: unknown;
  readonly captcha_challenges?: {
    readonly id: string;
    readonly generation: number;
    readonly status: 'pending' | 'passed' | 'failed' | 'expired' | 'bypassed' | 'cancelled';
    readonly request_source: 'moderator' | 'automatic_suspicious_join' | 'automatic_trap_role';
    readonly pass_effect: 'evidence_only' | 'verify_join_only' | 'verify_trap_only';
    readonly delivered_at: Date | string | null;
    readonly delivery_error_code: string | null;
  } | null;
}

type TrapChallenge = CaseReviewSnapshot['captcha_challenges'];
type TrapRecord = Record<string, unknown>;

function restrictionConfirmation(
  metadata: TrapRecord,
  hold: TrapRecord
): { confirmed: boolean; pending: boolean } {
  const release = readCaseMetadata(metadata.trap_release);
  const confirmation = readCaseMetadata(metadata.trap_restriction_confirmed);
  const confirmed =
    confirmation.case_role_id === metadata.trap_case_role_id &&
    typeof confirmation.case_role_id === 'string' &&
    confirmation.attempt_id === (release.attempt_id ?? null) &&
    confirmation.challenge_id === (hold.challenge_id ?? null) &&
    confirmation.generation === (hold.generation ?? null);
  return { confirmed, pending: !!release.attempt_id && !confirmed };
}
function needsConfirmation(hold: TrapRecord): boolean {
  return (
    hold.reason === 'trap_compensation_failed' ||
    hold.reason === 'trap_role_review' ||
    hold.restriction_unconfirmed === true
  );
}
// A retry can keep the challenge ID while changing its generation.
function matchesChallenge(current: TrapChallenge, record: TrapRecord): boolean {
  return (
    !current || (record.challenge_id === current.id && record.generation === current.generation)
  );
}
function checkFailure(current: TrapChallenge, receipt: TrapRecord): CaseReviewFailure | undefined {
  if (current?.delivered_at) {
    if (current.status === 'failed') return 'check_failed';
    if (current.status === 'expired') return 'check_expired';
  }
  const awaitingDelivery = !current || (current.status === 'pending' && !current.delivered_at);
  if (
    awaitingDelivery &&
    (current?.delivery_error_code ||
      (receipt.effect === 'delivery_failed' && matchesChallenge(current, receipt)))
  )
    return 'check_delivery';
}
function heldTrapReview(
  current: TrapChallenge,
  hold: TrapRecord,
  applies: boolean
): CaseReviewFailure | 'trap_review' | undefined {
  // Cancelling an undelivered replacement does not complete a pre-issue handoff.
  const stillHeld =
    !current?.delivered_at && current?.status !== 'bypassed' && current?.status !== 'passed';
  if (hold.effect === 'held' && (hold.challenge_id !== undefined ? applies : stillHeld))
    return hold.staff_notice === 'failed' ? 'trap_alert' : 'trap_review';
  if (current?.status === 'passed' && current.pass_effect === 'evidence_only') return 'trap_review';
  return undefined;
}

function reviewedChallenge(current: TrapChallenge, history: unknown): boolean | null | undefined {
  return (
    current &&
    Array.isArray(history) &&
    history.some((entry) => matchesChallenge(current, readCaseMetadata(entry)))
  );
}

export function trapReview(
  event: CaseReviewSnapshot,
  metadata: Record<string, unknown> = readCaseMetadata(event.metadata)
): CaseReviewFailure | 'trap_review' | undefined {
  const hold = readCaseMetadata(metadata.trap_check_hold);
  const receipt = readCaseMetadata(metadata.trap_check);
  const current = event.captcha_challenges;

  const { confirmed, pending } = restrictionConfirmation(metadata, hold);
  if (pending) return 'restriction_unconfirmed';

  const held = hold.effect === 'held';
  if (
    !held &&
    receipt.effect !== 'delivery_failed' &&
    receipt.effect !== 'delivered' &&
    current?.request_source !== 'automatic_trap_role'
  )
    return;

  // Delivery alone cannot confirm a restriction.
  const applies = hold.challenge_id === undefined || matchesChallenge(current, hold);
  if (held && !confirmed && needsConfirmation(hold) && applies) return 'restriction_unconfirmed';

  if (reviewedChallenge(current, metadata.trap_review_history)) return;

  return checkFailure(current, receipt) ?? heldTrapReview(current, hold, applies);
}

function automaticFailures(
  event: CaseReviewSnapshot
): ('role' | 'thread' | 'kick' | 'persistence' | 'notification')[] {
  const response = readAutomaticModerationResponse(event.metadata);
  const steps =
    response && response.attention !== 'resolved' ? response.failures.map((f) => f.step) : [];
  return steps;
}

function failureFor(
  event: CaseReviewSnapshot,
  trap: ReturnType<typeof trapReview>
): CaseReviewFailure | undefined {
  if (trap === 'restriction_unconfirmed') return trap;
  const failures = getVerificationActionFailures(event.metadata).map((f) => f.action);

  const steps = automaticFailures(event);

  if (
    event.containment_status === 'incomplete' ||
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

export function outstandingActivity(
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

export function readCaseReview(
  event: CaseReviewSnapshot,
  settings: CaseReviewReminderSettings,
  now: number
): { facts: CaseReviewFacts; departed: boolean } {
  const metadata = readCaseMetadata(event.metadata);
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
  return {
    departed,
    facts: {
      id: event.id,
      olderRestriction,
      dueAt: olderRestriction ? ageDeadline : ordinaryDue,
      failure: failureFor(event, trap),
      needsTrapReview: trap === 'trap_review',
      activity: fresh ? activity.kind : undefined,
      activityAt: fresh ? activity.at : undefined,
      reviewAfter,
    },
  };
}
