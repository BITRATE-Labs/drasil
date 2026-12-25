import {
  STAFF_REVIEW_METADATA_KEY,
  STALE_CASE_ACTOR_ID,
  openStaffReviewItems,
  type StaffReviewCohort,
  type StaffReviewItem,
  type StaffReviewMarker,
  type StaffReviewPort,
  type StaffReviewRequestResult,
  type StaffReviewSelection,
  type StaffReviewSkipReason,
} from '@drasil/application';
import { getPostgresPool } from './setupDataAdapter';

// Conditions on the case row itself. The guarded update repeats them on the locked row.
const CLOSED_BY_DISMISSAL = `ve.server_id = d.server_id and ve.user_id = d.user_id
  and ve.status = 'closed_no_action' and ve.case_revision = d.case_revision and ve.resolved_by = $2`;
const MARKED = `coalesce(ve.metadata, '{}'::jsonb) ? '${STAFF_REVIEW_METADATA_KEY}'`;
// Inactivity closing never closes a held case, so only a hold dated after the close is new. An
// expired review date from before it stays on the row and is not a hold.
const ON_HOLD = `((ve.attention_state = 'parked' or ve.parked_at > ve.resolved_at
  or ve.review_after > ve.resolved_at or ve.containment_status = 'in_progress') is true)`;

/**
 * $1 is the server, $2 the automatic closing actor. A null reason means the case is eligible.
 *
 * One automatic close writes two admin actions after its own start: the case's close record, then,
 * if the role gate changed anything, a role_gate_cleanup record without a case id. The dismissal
 * keeps the same role gate results, so only a cleanup that repeats them exactly belongs to it. It
 * must also fall within an hour of the start: a close still running then is recorded as unknown
 * (STALE_DISMISSAL_IN_FLIGHT_MS), never as access_restored. One close also closes the member's
 * other pending cases, so their close records from the same hour belong to it too, and a case
 * counts as newer only if it is pending or was opened after this one closed. Every other later
 * action counts.
 */
const COHORT = `
  select distinct on (ve.id) ve.id as case_id, ve.resolved_at, d.id as dismissal_id,
    d.server_id, d.user_id, d.case_revision,
    case
      when (${CLOSED_BY_DISMISSAL} and closure.id is not null) is not true then 'case_changed'
      when ${MARKED} then 'already_requested'
      when exists (select 1 from verification_events other
        where other.server_id = d.server_id and other.user_id = d.user_id and other.id <> ve.id
          and (other.status = 'pending' or other.created_at > ve.resolved_at)) then 'newer_case'
      when exists (select 1 from admin_actions a
        where a.server_id = d.server_id and a.user_id = d.user_id
          and a.action_at >= closure.action_at
          and a.id <> closure.id and a.id is distinct from cleanup.id
          and (a.admin_id = $2 and a.action_type = 'close_no_action'
            and a.verification_event_id <> ve.id
            and a.metadata->>'warning_exception' = 'rollout_backlog'
            and a.action_at <= d.started_at + interval '1 hour') is not true) then 'later_moderation'
      when ${ON_HOLD} then 'on_hold'
    end as reason
  from case_auto_dismissals d
  join verification_events ve on ve.id = d.verification_event_id
  left join lateral (
    select a.id, a.action_at from admin_actions a
    where a.verification_event_id = ve.id and a.server_id = d.server_id and a.user_id = d.user_id
      and a.action_type = 'close_no_action' and a.admin_id = $2
      and a.metadata->>'warning_exception' = 'rollout_backlog'
    order by a.action_at, a.id limit 1
  ) closure on true
  left join lateral (
    select a.id from admin_actions a
    where a.server_id = d.server_id and a.user_id = d.user_id and a.admin_id = $2
      and a.action_type = 'role_gate_cleanup' and a.verification_event_id is null
      and a.metadata->'role_gate'->>'resolution_action' = 'close_no_action'
      and a.action_at >= closure.action_at and a.action_at <= d.started_at + interval '1 hour'
      and jsonb_path_query_array(a.metadata, '$.role_gate.results[*].roleId')
        = jsonb_path_query_array(d.detail, '$.role_gate[*].role_id')
      and jsonb_path_query_array(a.metadata, '$.role_gate.results[*].operation')
        = jsonb_path_query_array(d.detail, '$.role_gate[*].operation')
      and jsonb_path_query_array(a.metadata, '$.role_gate.results[*].status')
        = jsonb_path_query_array(d.detail, '$.role_gate[*].status')
    order by a.action_at, a.id limit 1
  ) cleanup on true
  where d.server_id = $1 and d.status = 'completed' and d.warning_exception = 'rollout_backlog'
    and d.outcome = 'access_restored'
  order by ve.id, d.started_at desc, d.id`;

interface CohortRow {
  readonly case_id: string;
  readonly user_id: string;
  readonly dismissal_id: string;
  readonly case_revision: number;
  readonly reason: StaffReviewSkipReason | null;
}
interface OpenRow {
  readonly id: string;
  readonly user_id: string;
  readonly resolved_at: Date;
  readonly metadata: unknown;
}

/** Callers check the actor's authority for this server first. Nothing here reaches the bot. */
export class PostgresStaffReviewPort implements StaffReviewPort {
  public async selectCohort(guildId: string): Promise<StaffReviewCohort> {
    const { rows } = await getPostgresPool().query<CohortRow>(
      `select * from (${COHORT}) cohort order by resolved_at, case_id`,
      [guildId, STALE_CASE_ACTOR_ID]
    );
    return {
      eligible: rows
        .filter((row) => row.reason === null)
        .map((row) => ({
          caseId: row.case_id,
          userId: row.user_id,
          revision: row.case_revision,
          dismissalId: row.dismissal_id,
        })),
      skipped: rows.flatMap(({ case_id, reason }) => (reason ? [{ caseId: case_id, reason }] : [])),
    };
  }

  public async request(
    guildId: string,
    selection: readonly StaffReviewSelection[],
    requestedBy: string,
    at: Date
  ): Promise<readonly StaffReviewRequestResult[]> {
    if (!selection.length) return [];
    const marker: Omit<StaffReviewMarker, 'dismissal_id'> = {
      requested_at: at.toISOString(),
      requested_by: requestedBy,
      reason: 'rollout_closure_access_restored',
    };
    const { rows } = await getPostgresPool().query<{ id: string }>(
      `update verification_events ve
       set metadata = coalesce(ve.metadata, '{}'::jsonb) || jsonb_build_object(
         '${STAFF_REVIEW_METADATA_KEY}', $6::jsonb || jsonb_build_object('dismissal_id', d.dismissal_id))
       from (${COHORT}) d
       join unnest($3::uuid[], $4::int[], $5::uuid[]) as chosen(case_id, revision, dismissal_id)
         on chosen.case_id = d.case_id and chosen.revision = d.case_revision
           and chosen.dismissal_id = d.dismissal_id
       where ve.id = d.case_id and d.reason is null
         and ${CLOSED_BY_DISMISSAL} and not ${MARKED} and not ${ON_HOLD}
       returning ve.id`,
      [
        guildId,
        STALE_CASE_ACTOR_ID,
        selection.map((item) => item.caseId),
        selection.map((item) => item.revision),
        selection.map((item) => item.dismissalId),
        JSON.stringify(marker),
      ]
    );
    const marked = new Set(rows.map((row) => row.id));
    return selection.map(({ caseId }) => ({
      caseId,
      state: marked.has(caseId) ? 'marked' : 'skipped',
    }));
  }

  public async markReviewed(
    guildId: string,
    caseId: string,
    reviewedBy: string,
    at: Date
  ): Promise<'reviewed' | 'not_open'> {
    const { rowCount } = await getPostgresPool().query(
      `update verification_events
       set metadata = jsonb_set(metadata, '{${STAFF_REVIEW_METADATA_KEY}}',
         metadata->'${STAFF_REVIEW_METADATA_KEY}' || $3::jsonb)
       where id = $1::uuid and server_id = $2 and status <> 'pending'
         and metadata->'${STAFF_REVIEW_METADATA_KEY}' ? 'requested_at'
         and not metadata->'${STAFF_REVIEW_METADATA_KEY}' ? 'reviewed_at'`,
      [caseId, guildId, JSON.stringify({ reviewed_at: at.toISOString(), reviewed_by: reviewedBy })]
    );
    return rowCount ? 'reviewed' : 'not_open';
  }

  /** A case a moderator reopened and resolved has had its review, so only automatic closes list. */
  public async listOpen(guildId: string): Promise<readonly StaffReviewItem[]> {
    const { rows } = await getPostgresPool().query<OpenRow>(
      `select id, user_id, resolved_at, metadata from verification_events
       where server_id = $1 and status = 'closed_no_action' and resolved_by = $2
         and resolved_at is not null
         and metadata->'${STAFF_REVIEW_METADATA_KEY}' ? 'requested_at'
         and not metadata->'${STAFF_REVIEW_METADATA_KEY}' ? 'reviewed_at'`,
      [guildId, STALE_CASE_ACTOR_ID]
    );
    return openStaffReviewItems(
      rows.map((row) => ({
        caseId: row.id,
        userId: row.user_id,
        closedAt: row.resolved_at,
        metadata: row.metadata,
      }))
    );
  }
}
