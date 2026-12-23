import {
  CASE_AUTO_DISMISS_WARNING_DAYS,
  getSupportThreadReminderState,
  readCaseMetadata,
  type CaseAutoDismissSettings,
} from '@drasil/application';
import type { PendingCaseActivityFacts } from '../../repositories/CaseAutoDismissalRepository';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
  type VerificationEvent,
} from '../../repositories/types';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const STALE_CASE_WARNING_MS = CASE_AUTO_DISMISS_WARNING_DAYS * DAY_MS;
export const STAFF_ACTIVITY_STAMP_INTERVAL_MS = HOUR_MS;

export const CASE_AUTO_DISMISS_POLICY_SEEN_SETTING_KEY = 'case_auto_dismiss_policy_seen';
export const CASE_AUTO_DISMISS_POLICY_SINCE_SETTING_KEY = 'case_auto_dismiss_policy_since';
/** Cadence of inactivity-only reports, separate from the case-review digest window. */
export const CASE_AUTO_DISMISS_REPORT_LAST_SENT_AT_SETTING_KEY =
  'case_auto_dismiss_report_last_sent_at';
/**
 * One-time exception: cases already overdue when automatic closing first rolled out close
 * without the seven-day warning period. Delete this block once the exception has expired.
 */
export const ROLLOUT_BACKLOG_EXCEPTION = 'rollout_backlog';
/** A case belongs to the backlog only if its inactivity period had fully elapsed by this instant. */
export const ROLLOUT_BACKLOG_OVERDUE_BY = new Date('2026-12-23T19:29:33.000Z');
// The new release stamped each server's policy on its first sweep, while the rollout was still
// finishing. A stamp after the rollout, or before this window, means the server enabled or
// changed its policy at another time, which always needs fresh warnings.
export const ROLLOUT_BACKLOG_EPOCH_WINDOW_MS = 10 * 60 * 1000;
// Backlog cases warned at rollout close normally from here on, so the exception has no use after it.
export const ROLLOUT_BACKLOG_EXPIRES_AT = new Date(
  ROLLOUT_BACKLOG_OVERDUE_BY.getTime() + STALE_CASE_WARNING_MS
);
export type StaleWarningException = typeof ROLLOUT_BACKLOG_EXCEPTION;
export const STALE_DISMISSAL_METADATA_KEY = 'stale_dismissal';
export const STAFF_ACTIVITY_METADATA_KEY = 'staff_activity_at';

export interface StaleCasePolicyEpoch {
  readonly enabled: boolean;
  readonly inactivityDays: number;
  /** Warnings delivered before this instant were issued under a different policy. */
  readonly since: Date;
}

export interface StaleCaseWarning {
  readonly event: VerificationEvent;
  readonly lastActivityAt: Date;
  readonly closesAt: Date;
}

export interface StaleCaseDismissalCase {
  readonly event: VerificationEvent;
  readonly lastActivityAt: Date;
  /** Null when the case closes under an exception before any warning was delivered. */
  readonly warnedAt: Date | null;
  /** Why the full warning period was not applied; null for a normal closure. */
  readonly warningException: StaleWarningException | null;
}

export interface StaleMemberDismissal {
  readonly userId: string;
  /** Every pending case of the member, newest first. */
  readonly cases: readonly StaleCaseDismissalCase[];
}

export interface StaleCasePlan {
  readonly warnings: StaleCaseWarning[];
  readonly dismissible: StaleMemberDismissal[];
}

type CaseEvaluation =
  | { readonly kind: 'blocked' }
  | { readonly kind: 'idle'; readonly dueAt: number }
  | { readonly kind: 'needs_warning'; readonly dueAt: number; readonly lastActivityAt: Date }
  | { readonly kind: 'warned'; readonly dueAt: number; readonly warnedAt: Date }
  | {
      readonly kind: 'dismissible';
      readonly lastActivityAt: Date;
      readonly warnedAt: Date | null;
      readonly warningException: StaleWarningException | null;
    };

function parseTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

export function policyFingerprint(policy: CaseAutoDismissSettings): string {
  return `${policy.enabled}:${policy.inactivityDays}`;
}

/** First rollout, off-to-on and day changes all start a new epoch that needs fresh warnings. */
export function readPolicyEpoch(
  settings: Record<string, unknown>,
  policy: CaseAutoDismissSettings,
  now: Date
): { readonly epoch: StaleCasePolicyEpoch; readonly stamp: Record<string, string> | null } {
  const fingerprint = policyFingerprint(policy);
  const since = parseTime(settings[CASE_AUTO_DISMISS_POLICY_SINCE_SETTING_KEY]);
  if (settings[CASE_AUTO_DISMISS_POLICY_SEEN_SETTING_KEY] === fingerprint && since !== null) {
    return { epoch: { ...policy, since: new Date(since) }, stamp: null };
  }
  return {
    epoch: { ...policy, since: now },
    stamp: {
      [CASE_AUTO_DISMISS_POLICY_SEEN_SETTING_KEY]: fingerprint,
      [CASE_AUTO_DISMISS_POLICY_SINCE_SETTING_KEY]: now.toISOString(),
    },
  };
}

function reviewActivityTime(metadata: Readonly<Record<string, unknown>>): number | null {
  const activity = readCaseMetadata(metadata.review_activity);
  return activity.kind === 'reply' || activity.kind === 'evidence' ? parseTime(activity.at) : null;
}

/** Evidence, member replies and moderator activity reset the timer; reminders never do. */
export function lastActivityAt(event: VerificationEvent, facts: PendingCaseActivityFacts): Date {
  const metadata = readCaseMetadata(event.metadata);
  // Missing sources count as the epoch, which never exceeds the creation time.
  const times = [
    event.created_at.getTime(),
    facts.latestDetectionAt?.getTime(),
    reviewActivityTime(metadata),
    parseTime(getSupportThreadReminderState(metadata).userRespondedAt),
    facts.latestHumanActionAt?.getTime(),
    event.review_after?.getTime(),
    parseTime(metadata[STAFF_ACTIVITY_METADATA_KEY]),
  ];
  return new Date(Math.max(...times.map((time) => time ?? 0)));
}

function rowExclusion(event: VerificationEvent, now: Date): boolean {
  const metadata = readCaseMetadata(event.metadata);
  return (
    event.status !== VerificationStatus.PENDING ||
    event.resolved_at !== null ||
    (event.case_kind ?? CaseKind.STANDARD) !== CaseKind.STANDARD ||
    (event.containment_status ?? CaseContainmentStatus.NOT_APPLICABLE) !==
      CaseContainmentStatus.NOT_APPLICABLE ||
    event.attention_state === CaseAttentionState.PARKED ||
    (event.review_after?.getTime() ?? 0) > now.getTime() ||
    Boolean(event.quarantine_attempt_id) ||
    metadata.trap_check_hold != null ||
    metadata.active_moderation_operation != null ||
    metadata.report_ban_enforcement_operation_id != null
  );
}

function factExclusion(facts: PendingCaseActivityFacts, activity: Date): boolean {
  return (
    facts.activeActionRequest ||
    facts.activeMessageDeletion ||
    facts.pendingChallenge ||
    facts.compromisedSnapshot ||
    facts.attemptInFlight ||
    // A completed attempt for this epoch is never retried. New activity starts a new epoch.
    (facts.latestAttemptActivityAt !== null &&
      facts.latestAttemptActivityAt.getTime() >= activity.getTime())
  );
}

export function readStaleWarning(
  event: VerificationEvent
): { readonly warnedAt: Date; readonly activityAt: Date } | null {
  const warning = readCaseMetadata(readCaseMetadata(event.metadata)[STALE_DISMISSAL_METADATA_KEY]);
  const warnedAt = parseTime(warning.warned_at);
  const activityAt = parseTime(warning.activity_at);
  return warnedAt === null || activityAt === null
    ? null
    : { warnedAt: new Date(warnedAt), activityAt: new Date(activityAt) };
}

// Fresh activity moves the due time past the cutoff, so it removes a case from the backlog.
function inRolloutBacklog(dueAt: number, epoch: StaleCasePolicyEpoch, now: Date): boolean {
  const rollout = ROLLOUT_BACKLOG_OVERDUE_BY.getTime();
  const since = epoch.since.getTime();
  return (
    dueAt <= rollout &&
    now.getTime() >= dueAt &&
    now.getTime() < ROLLOUT_BACKLOG_EXPIRES_AT.getTime() &&
    since <= rollout &&
    since >= rollout - ROLLOUT_BACKLOG_EPOCH_WINDOW_MS
  );
}

export function evaluateCase(
  event: VerificationEvent,
  facts: PendingCaseActivityFacts | undefined,
  epoch: StaleCasePolicyEpoch,
  now: Date
): CaseEvaluation {
  if (!facts || rowExclusion(event, now)) return { kind: 'blocked' };
  const activity = lastActivityAt(event, facts);
  if (factExclusion(facts, activity)) return { kind: 'blocked' };
  const dueAt = activity.getTime() + epoch.inactivityDays * DAY_MS;
  const warning = readStaleWarning(event);
  const valid =
    warning !== null &&
    warning.activityAt.getTime() === activity.getTime() &&
    warning.warnedAt.getTime() >= epoch.since.getTime();
  const warnedAt = valid ? warning.warnedAt : null;
  const dismissible = { kind: 'dismissible', lastActivityAt: activity, warnedAt } as const;
  if (
    warnedAt !== null &&
    now.getTime() >= warnedAt.getTime() + STALE_CASE_WARNING_MS &&
    now.getTime() >= dueAt
  )
    return { ...dismissible, warningException: null };
  // The real warning time is kept, or none at all; the exception is recorded instead.
  if (inRolloutBacklog(dueAt, epoch, now))
    return { ...dismissible, warningException: ROLLOUT_BACKLOG_EXCEPTION };
  if (warnedAt !== null) return { kind: 'warned', dueAt, warnedAt };
  return now.getTime() >= dueAt - STALE_CASE_WARNING_MS
    ? { kind: 'needs_warning', dueAt, lastActivityAt: activity }
    : { kind: 'idle', dueAt };
}

// The shared close resolves every pending case of the member, so the earliest
// dismissal is the latest of each case's own threshold.
function memberClosesAt(evaluations: readonly CaseEvaluation[], now: Date): number {
  return Math.max(
    ...evaluations.map((evaluation) => {
      if (evaluation.kind === 'warned')
        return Math.max(evaluation.dueAt, evaluation.warnedAt.getTime() + STALE_CASE_WARNING_MS);
      if (evaluation.kind === 'needs_warning')
        return Math.max(evaluation.dueAt, now.getTime() + STALE_CASE_WARNING_MS);
      return evaluation.kind === 'idle' ? evaluation.dueAt : now.getTime();
    })
  );
}

function planMember(
  userId: string,
  events: readonly VerificationEvent[],
  facts: ReadonlyMap<string, PendingCaseActivityFacts>,
  epoch: StaleCasePolicyEpoch,
  now: Date
): { warnings: StaleCaseWarning[]; dismissal: StaleMemberDismissal | null } {
  const evaluations = events.map((event) => evaluateCase(event, facts.get(event.id), epoch, now));
  if (evaluations.some((evaluation) => evaluation.kind === 'blocked'))
    return { warnings: [], dismissal: null };
  const dismissible = evaluations.flatMap((evaluation, index) =>
    evaluation.kind === 'dismissible' ? [{ event: events[index], ...evaluation }] : []
  );
  if (dismissible.length === events.length)
    return {
      warnings: [],
      dismissal: {
        userId,
        cases: dismissible.map(
          ({ event, lastActivityAt: activity, warnedAt, warningException }) => ({
            event,
            lastActivityAt: activity,
            warnedAt,
            warningException,
          })
        ),
      },
    };
  const closesAt = new Date(memberClosesAt(evaluations, now));
  const warnings = evaluations.flatMap((evaluation, index) =>
    evaluation.kind === 'needs_warning'
      ? [{ event: events[index], lastActivityAt: evaluation.lastActivityAt, closesAt }]
      : []
  );
  return { warnings, dismissal: null };
}

/** Pending cases grouped by member; any excluded case keeps all of that member's cases open. */
export function planStaleCases(
  pendingCases: readonly VerificationEvent[],
  facts: ReadonlyMap<string, PendingCaseActivityFacts>,
  epoch: StaleCasePolicyEpoch,
  now: Date
): StaleCasePlan {
  const byMember = new Map<string, VerificationEvent[]>();
  for (const event of pendingCases) {
    byMember.set(event.user_id, [...(byMember.get(event.user_id) ?? []), event]);
  }
  const plan: StaleCasePlan = { warnings: [], dismissible: [] };
  for (const [userId, events] of byMember) {
    const newestFirst = [...events].sort(
      (left, right) => right.created_at.getTime() - left.created_at.getTime()
    );
    const member = planMember(userId, newestFirst, facts, epoch, now);
    plan.warnings.push(...member.warnings);
    if (member.dismissal) plan.dismissible.push(member.dismissal);
  }
  return plan;
}

/** Moderator thread messages keep a case open; the stamp is throttled to one write per hour. */
export function staffActivityPatch(metadata: unknown, at: Date): Record<string, string> | null {
  const previous = parseTime(readCaseMetadata(metadata)[STAFF_ACTIVITY_METADATA_KEY]);
  if (previous !== null && at.getTime() - previous < STAFF_ACTIVITY_STAMP_INTERVAL_MS) return null;
  return { [STAFF_ACTIVITY_METADATA_KEY]: at.toISOString() };
}

export function staleWarningPatch(
  warning: StaleCaseWarning,
  warnedAt: Date
): Record<string, unknown> {
  return {
    [STALE_DISMISSAL_METADATA_KEY]: {
      warned_at: warnedAt.toISOString(),
      activity_at: warning.lastActivityAt.toISOString(),
    },
  };
}
