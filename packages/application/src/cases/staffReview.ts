import { z } from 'zod';
import { authorizeAttention, type AuthorityPort } from '../authorization';
import type { ActionContext } from '../context';
import type { IntentResolver } from '../delegation/types';
import type { ActionResult } from '../results';
import { caseRequiredPermissions } from './actions';
import { outstandingActivity } from './reviewFacts';
import { readCaseMetadata } from './reviewMetadata';

/** Marks a closed case for staff review. It never reopens the case or changes the member. */
export const STAFF_REVIEW_METADATA_KEY = 'staff_review';
export const STAFF_REVIEW_COHORT = 'rollout_closures_access_restored';
export const STAFF_REVIEW_SELECTION_LIMIT = 50;
export const STAFF_REVIEW_SKIPPED_LIMIT = 200;
export const staffReviewReasonSchema = z.literal('rollout_closure_access_restored');
export type StaffReviewReason = z.infer<typeof staffReviewReasonSchema>;

export const staffReviewMarkerSchema = z.object({
  requested_at: z.string().datetime(),
  requested_by: z.string().min(1),
  reason: staffReviewReasonSchema,
  dismissal_id: z.string().min(1),
  reviewed_at: z.string().datetime().optional(),
  reviewed_by: z.string().min(1).optional(),
});
export type StaffReviewMarker = Readonly<z.infer<typeof staffReviewMarkerSchema>>;

export function readStaffReview(metadata: unknown): StaffReviewMarker | null {
  const parsed = staffReviewMarkerSchema.safeParse(
    readCaseMetadata(metadata)[STAFF_REVIEW_METADATA_KEY]
  );
  return parsed.success ? parsed.data : null;
}
export function isStaffReviewOpen(marker: StaffReviewMarker | null): boolean {
  return marker !== null && marker.reviewed_at === undefined;
}

/** In precedence order: each skipped case reports the first that applies. */
export const staffReviewSkipReasons = [
  'case_changed',
  'already_requested',
  'newer_case',
  'later_moderation',
  'on_hold',
] as const;
export type StaffReviewSkipReason = (typeof staffReviewSkipReasons)[number];

const id = z.string().min(1);
export const staffReviewSelectionSchema = z
  .object({
    caseId: id,
    // The member is frozen with the case so a write can never follow a case to another member.
    userId: id,
    revision: z.number().int().nonnegative(),
    dismissalId: id,
  })
  .strict();
export const staffReviewSkippedSchema = z
  .object({ caseId: id, reason: z.enum(staffReviewSkipReasons) })
  .strict();
export type StaffReviewSelection = Readonly<z.infer<typeof staffReviewSelectionSchema>>;
export type StaffReviewSkipped = Readonly<z.infer<typeof staffReviewSkippedSchema>>;

/** The resolver supplies selection and skipped cases; public input names only the cohort. */
export const staffReviewCommandSchema = z
  .object({
    kind: z.literal('request_staff_review'),
    cohort: z.literal(STAFF_REVIEW_COHORT),
    selection: z.array(staffReviewSelectionSchema).max(STAFF_REVIEW_SELECTION_LIMIT),
    skipped: z.array(staffReviewSkippedSchema).max(STAFF_REVIEW_SKIPPED_LIMIT),
  })
  .strict();

export interface StaffReviewCohort {
  readonly eligible: readonly StaffReviewSelection[];
  readonly skipped: readonly StaffReviewSkipped[];
}
export interface StaffReviewRequestResult {
  readonly caseId: string;
  readonly state: 'marked' | 'skipped';
}
export interface StaffReviewItem {
  readonly caseId: string;
  readonly userId: string;
  readonly requestedAt: string;
  readonly reason: StaffReviewReason;
  readonly closedAt: string;
  readonly priorActivity: 'reply' | 'evidence' | null;
  /** Null without activity, or for older evidence that was stored without a date. */
  readonly priorActivityAt: string | null;
}
/** Writes touch only the marker, never `updated_at`, the revision, or any other record. */
export interface StaffReviewPort {
  selectCohort(guildId: string): Promise<StaffReviewCohort>;
  request(
    guildId: string,
    selection: readonly StaffReviewSelection[],
    requestedBy: string,
    at: Date
  ): Promise<readonly StaffReviewRequestResult[]>;
  markReviewed(
    guildId: string,
    caseId: string,
    reviewedBy: string,
    at: Date
  ): Promise<'reviewed' | 'not_open'>;
  listOpen(guildId: string): Promise<readonly StaffReviewItem[]>;
}

type PriorActivity = Pick<StaffReviewItem, 'priorActivity' | 'priorActivityAt'>;
/** A recorded reply outranks later evidence, so evidence never hides that the member answered. */
export function readPriorActivity(value: unknown): PriorActivity {
  const metadata = readCaseMetadata(value);
  const latest = outstandingActivity(metadata);
  const firstReply = outstandingActivity({ ...metadata, review_activity: undefined });
  const activity = latest?.kind === 'reply' ? latest : (firstReply ?? latest);
  if (activity)
    return {
      priorActivity: activity.kind,
      priorActivityAt: new Date(activity.at).toISOString(),
    };
  const evidenceIds = metadata.subject_evidence_message_ids;
  return {
    priorActivity: Array.isArray(evidenceIds) && evidenceIds.length > 0 ? 'evidence' : null,
    priorActivityAt: null,
  };
}

export interface StaffReviewCaseRecord {
  readonly caseId: string;
  readonly userId: string;
  readonly closedAt: Date;
  readonly metadata: unknown;
}
const activityRank = { reply: 0, evidence: 1, none: 2 } as const;
function compareItems(left: StaffReviewItem, right: StaffReviewItem): number {
  return (
    activityRank[left.priorActivity ?? 'none'] - activityRank[right.priorActivity ?? 'none'] ||
    Date.parse(right.priorActivityAt ?? '1970-01-01') -
      Date.parse(left.priorActivityAt ?? '1970-01-01') ||
    Date.parse(left.closedAt) - Date.parse(right.closedAt) ||
    left.caseId.localeCompare(right.caseId)
  );
}
/** Newest replies, then newest evidence, then cases without activity from the oldest closure. */
export function openStaffReviewItems(records: readonly StaffReviewCaseRecord[]): StaffReviewItem[] {
  return records
    .flatMap(({ caseId, userId, closedAt, metadata }) => {
      const marker = readStaffReview(metadata);
      return marker && isStaffReviewOpen(marker)
        ? [
            {
              caseId,
              userId,
              requestedAt: marker.requested_at,
              reason: marker.reason,
              closedAt: closedAt.toISOString(),
              ...readPriorActivity(metadata),
            },
          ]
        : [];
    })
    .sort(compareItems);
}

export const STAFF_REVIEW_PERMISSIONS = caseRequiredPermissions({ kind: 'close_case_no_action' });
const markReviewedSchema = z.object({ caseId: z.string().uuid() }).strict();
export interface StaffReviewOutcome {
  readonly caseId: string;
  readonly status: 'reviewed' | 'not_open';
}
export interface StaffReviewActions {
  markReviewed(
    context: ActionContext,
    input: z.infer<typeof markReviewedSchema>
  ): Promise<ActionResult<StaffReviewOutcome>>;
}
export function createStaffReviewActions(deps: {
  readonly port: Pick<StaffReviewPort, 'markReviewed'>;
  readonly authority: AuthorityPort;
}): StaffReviewActions {
  return {
    async markReviewed(context, input): Promise<ActionResult<StaffReviewOutcome>> {
      const { caseId } = markReviewedSchema.parse(input);
      const denial = await authorizeAttention(context, deps.authority, STAFF_REVIEW_PERMISSIONS);
      if (denial) return { kind: 'denied', code: denial };
      if (context.actor.kind !== 'user') return { kind: 'denied', code: 'permission_denied' };
      const status = await deps.port.markReviewed(
        context.guildId,
        caseId,
        context.actor.userId,
        new Date()
      );
      return { kind: 'outcome', outcome: { caseId, status } };
    },
  };
}

const skipLabels: Record<StaffReviewSkipReason, string> = {
  case_changed: 'changed since closing',
  already_requested: 'already marked',
  newer_case: 'with a newer case',
  later_moderation: 'with later moderation',
  on_hold: 'on hold',
};
function skipCounts(
  skipped: StaffReviewCohort['skipped']
): { reason: StaffReviewSkipReason; count: number }[] {
  return staffReviewSkipReasons
    .map((reason) => ({ reason, count: skipped.filter((item) => item.reason === reason).length }))
    .filter(({ count }) => count > 0);
}
function requestSummary(cohort: StaffReviewCohort, selected: number): string {
  const total = cohort.eligible.length;
  const remaining = total - selected;
  const counts = skipCounts(cohort.skipped).map(
    ({ reason, count }) => `${count} ${skipLabels[reason]}`
  );
  return [
    remaining > 0
      ? `Mark the first ${selected} of ${total} automatically closed cases for staff review.`
      : `Mark ${selected} automatically closed ${selected === 1 ? 'case' : 'cases'} for staff review.`,
    'Member access, roles and threads are unchanged.',
    ...(remaining > 0 ? [`Request again to mark the remaining ${remaining}.`] : []),
    ...(counts.length ? [`${cohort.skipped.length} not selected: ${counts.join(', ')}.`] : []),
  ].join(' ');
}
/** Freezes the cohort into the command, so a changed cohort invalidates the confirmation. */
export function createStaffReviewIntentResolver(
  port: Pick<StaffReviewPort, 'selectCohort'>
): IntentResolver {
  return {
    async resolve(_principal, invocation): ReturnType<IntentResolver['resolve']> {
      const cohort = await port.selectCohort(invocation.guildId);
      const staffReview = {
        selection: cohort.eligible
          .slice(0, STAFF_REVIEW_SELECTION_LIMIT)
          .map(({ caseId, userId, revision, dismissalId }) => ({
            caseId,
            userId,
            revision,
            dismissalId,
          })),
        skipped: cohort.skipped.slice(0, STAFF_REVIEW_SKIPPED_LIMIT),
      };
      return {
        bindings: { staffReview },
        delivery: { kind: 'direct' },
        preconditions: { kind: 'none' },
        // Totals cover cases beyond the command limits, which the summary also counts.
        relevantState: {
          ...staffReview,
          eligibleCount: cohort.eligible.length,
          skipCounts: skipCounts(cohort.skipped),
        },
        summary: requestSummary(cohort, staffReview.selection.length),
        previewExpiresAt: null,
      };
    },
  };
}
