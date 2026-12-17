import type { ReportDetail, MessageCleanupCaseWorkspace } from '@drasil/contracts';

import type { MessageCleanupDataAdapter } from './messageCleanupDataAdapter';

import { parseModerationQueueRow, type ModerationQueueRow } from './moderationInboxDataAdapter';

import { directReportSql, bulkIntakeSql, detectionParticipantSql } from './detectionParticipant';
import { getPostgresPool } from './setupDataAdapter';

interface CaseLink {
  report_id: string | null;
  detection_id: string | null;
  detection_type: string;
  advertising_review: boolean | null;
  is_opening: boolean;
  bulk_intake: boolean | null;
  source_actor: string | null;
  source_name: string | null;
  moderator_id: string | null;
  moderator_name: string | null;
  opening_reason: string | null;
}

export function readCaseLinks(guildId: string, caseId: string) {
  return getPostgresPool().query<CaseLink>(
    `select de.metadata->>'reportIntakeId' as report_id, de.id::text as detection_id,
                de.id = ve.detection_event_id as is_opening,
                ${bulkIntakeSql} as bulk_intake,
                actor.discord_id as source_actor, source_user.username as source_name,
                action.admin_id as moderator_id, moderator.username as moderator_name,
                case when de.detection_type in ('admin_case','role_intake') or ${directReportSql}
                  then de.metadata->>'reason' end as opening_reason,
                de.detection_type, de.metadata->'advertising_review_only' = 'true'::jsonb as advertising_review
         from verification_events ve join detection_events de on de.server_id = ve.server_id and de.user_id = ve.user_id
           and (de.id = ve.detection_event_id or de.latest_verification_event_id = ve.id)
         left join lateral (
           select ${detectionParticipantSql} as discord_id
         ) actor on true
         left join users source_user on source_user.discord_id = actor.discord_id
         left join lateral (
           select a.admin_id from admin_actions a
           where a.server_id=ve.server_id and a.user_id=ve.user_id
             and a.verification_event_id=ve.id and a.detection_event_id=ve.detection_event_id
             and a.action_type='open_case'
           order by a.action_at asc nulls last, a.id asc limit 1
         ) action on de.id = ve.detection_event_id
         left join users moderator on moderator.discord_id = action.admin_id
         where ve.server_id = $1 and ve.id::text = $2 order by (de.id = ve.detection_event_id) desc, de.detected_at desc nulls last`,
    [guildId, caseId]
  );
}

function participant(id?: string | null, name?: string | null) {
  return id && /^\d{17,20}$/.test(id) ? { id, name: name?.trim() || null } : null;
}

function openingSource(opening: CaseLink) {
  if (opening.detection_type === 'admin_case' || opening.bulk_intake) return 'moderator';
  if (opening.detection_type === 'role_intake') return 'role';
  return opening.detection_type === 'user_report' ? 'report' : 'automatic';
}

export function caseOpening(links: readonly CaseLink[], matchingReport: ReportDetail | null) {
  // Member-wide detection history can include unrelated cases. Only use a directly linked event.
  const opening = links.find((row) => row.is_opening && row.detection_id);
  if (!opening) return undefined;
  const sourceActor = participant(opening.source_actor, opening.source_name);

  const source = openingSource(opening);

  const fromReport = opening.detection_type === 'user_report';
  const openingReport =
    fromReport && opening.report_id === matchingReport?.id ? matchingReport : null;
  return {
    detectionId: opening.detection_id,
    detectionType: opening.detection_type,

    source,

    openedBy:
      source === 'moderator'
        ? sourceActor
        : participant(opening.moderator_id, opening.moderator_name),
    assignedBy: source === 'role' ? sourceActor : null,
    reportedBy: fromReport
      ? openingReport
        ? participant(openingReport.reporterId, openingReport.reporterDisplayName)
        : sourceActor
      : null,
    reason: opening.opening_reason?.trim() || null,
  };
}

export function caseProtocolSource(linked?: CaseLink) {
  if (linked?.detection_type === 'user_report' || linked?.report_id) return 'report';
  if (linked?.detection_type === 'honeypot_role') return 'trap';
  return linked?.advertising_review ? 'advertising' : undefined;
}
export async function recoveryItems(
  guildId: string,
  caseId: string,
  detail: { caseKind?: string; userId: string }
) {
  const attention =
    detail.caseKind === 'compromised_account'
      ? await getPostgresPool().query<ModerationQueueRow>(
          `select mqi.*, ve.case_kind, ve.status as case_status, u.username as user_username, u.metadata as user_metadata
       from moderation_queue_items mqi
       join verification_events ve on ve.id=mqi.verification_event_id and ve.server_id=mqi.server_id and ve.user_id=mqi.user_id
       left join users u on u.discord_id=mqi.user_id
       where mqi.server_id=$1 and mqi.verification_event_id::text=$2 and mqi.user_id=$3
         and mqi.item_type in ('support_thread_attention', 'quarantine_breach_attention')
       order by mqi.updated_at desc nulls last`,
          [guildId, caseId, detail.userId]
        )
      : { rows: [] };
  return attention.rows
    .filter(
      (row) =>
        row.server_id === guildId &&
        row.verification_event_id === caseId &&
        row.user_id === detail.userId
    )
    .flatMap((row) => {
      const item = parseModerationQueueRow(row);
      return item?.kind === 'support_attention' ? [item] : [];
    });
}
export async function matchingCleanup(
  cleanup: MessageCleanupDataAdapter,
  workspace: MessageCleanupCaseWorkspace | null,
  guildId: string,
  caseId: string,
  userId: string
) {
  function matches(record: {
    guildId: string;
    verificationEventId: string;
    targetUserId: string | null;
  }) {
    return (
      record.guildId === guildId &&
      record.verificationEventId === caseId &&
      record.targetUserId === userId
    );
  }
  if (!workspace || !matches(workspace)) return null;
  const jobs = await Promise.all(
    workspace.latestJobs.filter(matches).map((job) => cleanup.getJobDetail(guildId, caseId, job.id))
  );
  return { workspace, jobs: jobs.filter((job) => job && matches(job)) };
}
export function linkedCaseReport(
  report: ReportDetail | null,
  reportId: string | null | undefined,
  guildId: string,
  caseId: string,
  userId: string
) {
  return report &&
    report.guildId === guildId &&
    report.id === reportId &&
    report.targetUserId === userId &&
    report.latestCaseId === caseId
    ? report
    : null;
}
