import {
  getCaseReviewReminderSettings,
  readCaseReview,
  type CaseReviewFacts,
  type CaseReviewSnapshot,
} from '@drasil/application';
import { getPostgresPool } from './setupDataAdapter';

interface InboxCaseRow extends CaseReviewSnapshot {
  readonly settings: unknown;
}

/** Run only after checking this server's current workspace access. Keep the snapshot server-side. */
export async function loadInboxCaseFacts(guildId: string, now: number): Promise<CaseReviewFacts[]> {
  const { rows } = await getPostgresPool().query<InboxCaseRow>(
    `select ve.id, ve.metadata, ve.containment_status, ve.review_after,
            coalesce(ve.created_at, ve.updated_at, 'epoch') as created_at,
            coalesce(ve.updated_at, ve.created_at, 'epoch') as updated_at,
            jsonb_build_object(
              'case_review_reminder_stale_hours', s.settings->'case_review_reminder_stale_hours',
              'case_review_very_stale_days', s.settings->'case_review_very_stale_days'
            ) as settings,
            case when c.id is not null then jsonb_build_object(
              'id', c.id, 'generation', c.generation, 'status', c.status,
              'request_source', c.request_source, 'pass_effect', c.pass_effect,
              'delivered_at', c.delivered_at, 'delivery_error_code', c.delivery_error_code
            ) end as captcha_challenges
       from verification_events ve
       join servers s on s.guild_id = ve.server_id
       left join captcha_challenges c on c.verification_event_id = ve.id
          and c.server_id = ve.server_id and c.user_id = ve.user_id
      where ve.server_id = $1 and ve.status = 'pending' and ve.resolved_at is null
        and ve.attention_state = 'review_required' and ve.user_id is not null and ve.user_id <> ''`,
    [guildId]
  );
  // Turning off the Discord digest does not hide open work from moderators.
  const settings = getCaseReviewReminderSettings(rows[0]?.settings);
  return rows.map((row) => readCaseReview(row, settings, now).facts);
}
