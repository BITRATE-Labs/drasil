import { inject, injectable } from 'inversify';
import { Prisma, PrismaClient } from '../db/prisma';
import { TYPES } from '../di/symbols';
import { handleRepositoryError as handleError } from './repositoryErrors';
import type { VerificationEvent } from './types';

export type CaseAutoDismissalOutcome =
  'access_restored' | 'already_unrestricted' | 'departed' | 'partial' | 'failed' | 'unknown';

export interface CaseAutoDismissal {
  readonly id: string;
  readonly server_id: string;
  readonly user_id: string;
  readonly verification_event_id: string;
  readonly case_revision: number;
  readonly last_activity_at: Date;
  /** Null only for a closure made under warning_exception before any warning was delivered. */
  readonly warned_at: Date | null;
  /** Why the full warning period was not applied; null for a normal closure. */
  readonly warning_exception: string | null;
  readonly status: 'started' | 'completed';
  readonly outcome: CaseAutoDismissalOutcome | null;
  readonly detail: Prisma.JsonValue;
  readonly started_at: Date;
  readonly completed_at: Date | null;
  readonly reported_at: Date | null;
  /** Sends begun and not known to have failed; above zero while unreported means unconfirmed. */
  readonly report_attempts: number;
}

/** One repeat is allowed for an unconfirmed delivery; after that a settled entry is not sent again. */
export const MAX_REPORT_ATTEMPTS = 2;
export const UNSETTLED_OUTCOMES = ['partial', 'failed', 'unknown'] as const;

export interface UnreportedCaseAutoDismissal extends CaseAutoDismissal {
  readonly verification_events: VerificationEvent;
}

/** Facts about a pending case that live outside its own row. */
export interface PendingCaseActivityFacts {
  readonly latestHumanActionAt: Date | null;
  readonly latestDetectionAt: Date | null;
  readonly activeActionRequest: boolean;
  readonly activeMessageDeletion: boolean;
  readonly pendingChallenge: boolean;
  readonly compromisedSnapshot: boolean;
  /** An attempt for the current revision has not completed. It is never re-executed. */
  readonly attemptInFlight: boolean;
  readonly latestAttemptActivityAt: Date | null;
}

export interface CaseAutoDismissalClaimCase {
  readonly id: string;
  readonly revision: number;
  readonly lastActivityAt: Date;
  readonly warnedAt: Date | null;
  readonly warningException: string | null;
}

export interface CaseAutoDismissalClaim {
  readonly serverId: string;
  readonly userId: string;
  readonly startedAt: Date;
  /** The policy stamp the plan was made under; a settings change clears or replaces it. */
  readonly policy: { readonly seen: string; readonly since: string };
  /** Every pending case of the member. The shared close resolves all of them. */
  readonly cases: readonly CaseAutoDismissalClaimCase[];
}

export interface ICaseAutoDismissalRepository {
  findPendingCaseFacts(
    serverId: string,
    now: Date,
    userId?: string
  ): Promise<Map<string, PendingCaseActivityFacts>>;
  /** Returns null when the cases changed or another run already owns this epoch. */
  claim(input: CaseAutoDismissalClaim): Promise<CaseAutoDismissal[] | null>;
  complete(
    ids: readonly string[],
    outcome: CaseAutoDismissalOutcome,
    detail: Record<string, unknown>,
    completedAt: Date
  ): Promise<void>;
  /** Drops a claim only when the close was refused before any effect. */
  release(ids: readonly string[]): Promise<void>;
  /** Completes interrupted attempts as unknown; a late completion then no longer applies. */
  expireInterrupted(serverId: string, startedBefore: Date, completedAt: Date): Promise<number>;
  findUnreported(serverId: string): Promise<UnreportedCaseAutoDismissal[]>;
  /** Persists the intent to send before the send, so an unconfirmed delivery survives a restart. */
  beginReport(ids: readonly string[]): Promise<void>;
  /** Undoes beginReport for a send that is known to have failed. */
  releaseReport(ids: readonly string[]): Promise<void>;
  markReported(ids: readonly string[], reportedAt: Date): Promise<void>;
}

interface FactRow {
  id: string;
  latest_human_action_at: Date | null;
  latest_detection_at: Date | null;
  active_action_request: boolean;
  active_message_deletion: boolean;
  pending_challenge: boolean;
  compromised_snapshot: boolean;
  attempt_in_flight: boolean;
  latest_attempt_activity_at: Date | null;
}

const DISCORD_USER_ID_PATTERN = '^[0-9]{17,20}$';

// Shared by selection and the claim so both read activity the same way. Callers alias the case `v`.
const LATEST_HUMAN_ACTION = Prisma.sql`(SELECT max(a.action_at) FROM admin_actions a
  WHERE a.verification_event_id = v.id AND a.admin_id ~ ${DISCORD_USER_ID_PATTERN})`;
const LATEST_DETECTION = Prisma.sql`(SELECT max(d.detected_at) FROM detection_events d
  WHERE d.latest_verification_event_id = v.id OR d.id = v.detection_event_id)`;

/** An ISO timestamp stored in case metadata, or NULL for missing or non-string values. */
function metadataTime(path: string): Prisma.Sql {
  return Prisma.raw(
    `CASE WHEN jsonb_typeof(${path}) = 'string' AND (${path} #>> '{}') ~ '^\\d{4}-\\d{2}-\\d{2}T'` +
      ` THEN (${path} #>> '{}')::timestamptz END`
  );
}

// Activity that bypasses the case revision. Millisecond precision matches what selection saw.
const LATEST_UNREVISED_ACTIVITY = Prisma.sql`date_trunc('milliseconds', greatest(
  ${metadataTime(`v.metadata->'staff_activity_at'`)},
  CASE WHEN v.metadata->'review_activity'->>'kind' IN ('reply', 'evidence')
    THEN ${metadataTime(`v.metadata->'review_activity'->'at'`)} END,
  ${metadataTime(`v.metadata->'support_thread_reminder'->'userRespondedAt'`)},
  v.review_after,
  ${LATEST_HUMAN_ACTION},
  ${LATEST_DETECTION}
))`;

// Work owned by another flow. Enqueuing it does not touch the case row, so the claim repeats it.
const ACTIVE_ACTION_REQUEST = Prisma.sql`EXISTS (SELECT 1 FROM moderation_action_requests r
  WHERE r.verification_event_id = v.id AND r.status IN ('queued', 'processing'))`;
const ACTIVE_MESSAGE_DELETION = Prisma.sql`EXISTS (SELECT 1 FROM message_deletion_jobs j
  WHERE j.verification_event_id = v.id
    AND (j.status NOT IN ('completed', 'failed') OR j.ban_status = 'pending'
      OR j.case_finalization_status = 'pending'))`;
const COMPROMISED_SNAPSHOT = Prisma.sql`EXISTS (SELECT 1 FROM role_quarantine_snapshots s
  WHERE s.server_id = v.server_id AND s.user_id = v.user_id AND s.status = 'active'
    AND s.purpose = 'compromised_account')`;
const pendingChallenge = (now: Date): Prisma.Sql =>
  Prisma.sql`EXISTS (SELECT 1 FROM captcha_challenges c
  WHERE c.verification_event_id = v.id AND c.status = 'pending' AND c.expires_at > ${now})`;

class ClaimRejected extends Error {}

@injectable()
export class CaseAutoDismissalRepository implements ICaseAutoDismissalRepository {
  constructor(@inject(TYPES.PrismaClient) private readonly prisma: PrismaClient) {}

  async findPendingCaseFacts(
    serverId: string,
    now: Date,
    userId?: string
  ): Promise<Map<string, PendingCaseActivityFacts>> {
    try {
      // System actors (drasil:*) and reminders never count as moderator activity.
      const rows = await this.prisma.$queryRaw<FactRow[]>`
        SELECT v.id::text AS id,
          ${LATEST_HUMAN_ACTION} AS latest_human_action_at,
          ${LATEST_DETECTION} AS latest_detection_at,
          ${ACTIVE_ACTION_REQUEST} AS active_action_request,
          ${ACTIVE_MESSAGE_DELETION} AS active_message_deletion,
          ${pendingChallenge(now)} AS pending_challenge,
          ${COMPROMISED_SNAPSHOT} AS compromised_snapshot,
          EXISTS (SELECT 1 FROM case_auto_dismissals x
            WHERE x.verification_event_id = v.id AND x.case_revision = v.case_revision
              AND x.status = 'started') AS attempt_in_flight,
          (SELECT max(x.last_activity_at) FROM case_auto_dismissals x
            WHERE x.verification_event_id = v.id AND x.case_revision = v.case_revision) AS latest_attempt_activity_at
        FROM verification_events v
        WHERE v.server_id = ${serverId} AND v.status = 'pending'
          AND (${userId ?? null}::text IS NULL OR v.user_id = ${userId ?? null})
      `;
      return new Map(
        rows.map((row) => [
          row.id,
          {
            latestHumanActionAt: row.latest_human_action_at,
            latestDetectionAt: row.latest_detection_at,
            activeActionRequest: row.active_action_request,
            activeMessageDeletion: row.active_message_deletion,
            pendingChallenge: row.pending_challenge,
            compromisedSnapshot: row.compromised_snapshot,
            attemptInFlight: row.attempt_in_flight,
            latestAttemptActivityAt: row.latest_attempt_activity_at,
          },
        ])
      );
    } catch (error) {
      handleError(error, 'findPendingCaseFacts');
    }
  }

  async claim(input: CaseAutoDismissalClaim): Promise<CaseAutoDismissal[] | null> {
    try {
      return await this.prisma.$transaction((transaction) => this.insertClaim(transaction, input));
    } catch (error) {
      if (error instanceof ClaimRejected) return null;
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return null;
      }
      handleError(error, 'claimCaseAutoDismissal');
    }
  }

  private async insertClaim(
    transaction: Prisma.TransactionClient,
    input: CaseAutoDismissalClaim
  ): Promise<CaseAutoDismissal[]> {
    const ids = input.cases.map((entry) => entry.id).sort();
    // Hold the server row so a policy change either lands first and rejects this claim, or waits.
    const policy = await transaction.$queryRaw<Array<{ guild_id: string }>>`
      SELECT guild_id FROM servers
      WHERE guild_id = ${input.serverId}
        AND settings->>'case_auto_dismiss_policy_seen' = ${input.policy.seen}
        AND settings->>'case_auto_dismiss_policy_since' = ${input.policy.since}
      FOR SHARE`;
    if (!policy.length) throw new ClaimRejected();
    // Lock the case rows so a moderator action and this claim see one order.
    const locked = await transaction.$queryRaw<Array<{ id: string; case_revision: number }>>`
      SELECT id::text, case_revision FROM verification_events
      WHERE id::text = ANY(${ids}::text[]) AND server_id = ${input.serverId}
        AND user_id = ${input.userId} AND status = 'pending' AND resolved_at IS NULL
        AND case_kind = 'standard' AND containment_status = 'not_applicable'
        AND attention_state = 'review_required' AND quarantine_attempt_id IS NULL
        AND (review_after IS NULL OR review_after <= ${input.startedAt})
        AND coalesce(jsonb_typeof(metadata->'trap_check_hold'), 'null') = 'null'
        AND metadata->>'active_moderation_operation' IS NULL
        AND metadata->>'report_ban_enforcement_operation_id' IS NULL
      ORDER BY id FOR UPDATE`;
    const pending = await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT id::text FROM verification_events
      WHERE server_id = ${input.serverId} AND user_id = ${input.userId} AND status = 'pending'`;
    const revisions = new Map(locked.map((row) => [row.id, row.case_revision]));
    if (
      pending.length !== ids.length ||
      input.cases.some((entry) => revisions.get(entry.id) !== entry.revision)
    )
      throw new ClaimRejected();
    // Any attempt at or after this epoch for the same revision is never repeated.
    const prior = await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT x.id::text FROM case_auto_dismissals x
      JOIN unnest(
        ${input.cases.map((entry) => entry.id)}::text[],
        ${input.cases.map((entry) => entry.revision)}::int[],
        ${input.cases.map((entry) => entry.lastActivityAt.toISOString())}::text[]
      ) AS claimed(id, revision, activity_at)
        ON x.verification_event_id::text = claimed.id AND x.case_revision = claimed.revision
      WHERE x.status = 'started' OR x.last_activity_at >= claimed.activity_at::timestamptz
      LIMIT 1`;
    if (prior.length) throw new ClaimRejected();
    // Staff messages, moderator actions and queued work need not bump the revision, so recheck under the lock.
    const changed = await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT v.id::text FROM verification_events v
      JOIN unnest(
        ${input.cases.map((entry) => entry.id)}::text[],
        ${input.cases.map((entry) => entry.lastActivityAt.toISOString())}::text[],
        ${input.cases.map((entry) => entry.warnedAt?.toISOString() ?? '')}::text[]
      ) AS claimed(id, activity_at, warned_at) ON v.id::text = claimed.id
      WHERE ${LATEST_UNREVISED_ACTIVITY} > claimed.activity_at::timestamptz
        OR CASE WHEN claimed.warned_at = ''
          -- Claimed as never warned: a warning recorded for this activity since then voids it.
          THEN ${metadataTime(`v.metadata->'stale_dismissal'->'activity_at'`)}
            IS NOT DISTINCT FROM claimed.activity_at::timestamptz
          ELSE ${metadataTime(`v.metadata->'stale_dismissal'->'activity_at'`)}
              IS DISTINCT FROM claimed.activity_at::timestamptz
            OR ${metadataTime(`v.metadata->'stale_dismissal'->'warned_at'`)}
              IS DISTINCT FROM claimed.warned_at::timestamptz
          END
        OR ${ACTIVE_ACTION_REQUEST} OR ${ACTIVE_MESSAGE_DELETION}
        OR ${pendingChallenge(input.startedAt)} OR ${COMPROMISED_SNAPSHOT}
      LIMIT 1`;
    if (changed.length) throw new ClaimRejected();
    return (await transaction.case_auto_dismissals.createManyAndReturn({
      data: input.cases.map((entry) => ({
        server_id: input.serverId,
        user_id: input.userId,
        verification_event_id: entry.id,
        case_revision: entry.revision,
        last_activity_at: entry.lastActivityAt,
        warned_at: entry.warnedAt,
        warning_exception: entry.warningException,
        started_at: input.startedAt,
      })),
    })) as CaseAutoDismissal[];
  }

  async complete(
    ids: readonly string[],
    outcome: CaseAutoDismissalOutcome,
    detail: Record<string, unknown>,
    completedAt: Date
  ): Promise<void> {
    try {
      await this.prisma.case_auto_dismissals.updateMany({
        where: { id: { in: [...ids] }, status: 'started' },
        data: {
          status: 'completed',
          outcome,
          detail: detail as Prisma.InputJsonValue,
          completed_at: completedAt,
        },
      });
    } catch (error) {
      handleError(error, 'completeCaseAutoDismissal');
    }
  }

  async release(ids: readonly string[]): Promise<void> {
    try {
      await this.prisma.case_auto_dismissals.deleteMany({
        where: { id: { in: [...ids] }, status: 'started' },
      });
    } catch (error) {
      handleError(error, 'releaseCaseAutoDismissal');
    }
  }

  async expireInterrupted(
    serverId: string,
    startedBefore: Date,
    completedAt: Date
  ): Promise<number> {
    try {
      const expired = await this.prisma.case_auto_dismissals.updateMany({
        where: { server_id: serverId, status: 'started', started_at: { lte: startedBefore } },
        data: {
          status: 'completed',
          outcome: 'unknown',
          detail: { interrupted: true },
          completed_at: completedAt,
        },
      });
      return expired.count;
    } catch (error) {
      handleError(error, 'expireInterruptedCaseAutoDismissals');
    }
  }

  async findUnreported(serverId: string): Promise<UnreportedCaseAutoDismissal[]> {
    try {
      return (await this.prisma.case_auto_dismissals.findMany({
        where: {
          server_id: serverId,
          reported_at: null,
          status: 'completed',
          // Entries staff must act on are never retired; they repeat, labelled, until marked.
          OR: [
            { report_attempts: { lt: MAX_REPORT_ATTEMPTS } },
            { outcome: { in: [...UNSETTLED_OUTCOMES] } },
          ],
        },
        include: { verification_events: true },
        orderBy: [{ started_at: 'asc' }, { id: 'asc' }],
      })) as UnreportedCaseAutoDismissal[];
    } catch (error) {
      handleError(error, 'findUnreportedCaseAutoDismissals');
    }
  }

  async beginReport(ids: readonly string[]): Promise<void> {
    await this.adjustReportAttempts(ids, { increment: 1 }, 'beginCaseAutoDismissalReport');
  }

  async releaseReport(ids: readonly string[]): Promise<void> {
    await this.adjustReportAttempts(ids, { decrement: 1 }, 'releaseCaseAutoDismissalReport');
  }

  private async adjustReportAttempts(
    ids: readonly string[],
    change: { increment: number } | { decrement: number },
    operation: string
  ): Promise<void> {
    if (!ids.length) return;
    try {
      await this.prisma.case_auto_dismissals.updateMany({
        where: { id: { in: [...ids] }, reported_at: null },
        data: { report_attempts: change },
      });
    } catch (error) {
      handleError(error, operation);
    }
  }

  async markReported(ids: readonly string[], reportedAt: Date): Promise<void> {
    if (!ids.length) return;
    try {
      await this.prisma.case_auto_dismissals.updateMany({
        where: { id: { in: [...ids] }, reported_at: null },
        data: { reported_at: reportedAt },
      });
    } catch (error) {
      handleError(error, 'markCaseAutoDismissalsReported');
    }
  }
}
