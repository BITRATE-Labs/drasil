import { metadataToRecord, toIsoString } from './postgresValues';
import { formatCaseActionFailures } from '@drasil/application';
import { caseDetailSchema, sortCaseSummariesForQueue, type CaseSummary } from '@drasil/contracts';
import { z } from 'zod';
import { buildQueuedCaseCommand } from './application/caseCommands';
import { createWebActionContext } from './application/context';
import { submitQueuedAction } from './application/queuedSubmission';
import { getPostgresPool } from './setupDataAdapter';
import {
  type ActiveCaseDataAdapter,
  type CaseSummaryRow,
  type WebCaseDetail,
  readString,
  type CaseEvidenceRow,
  type DetectionHistoryRow,
  type ModerationOutcomeRow,
  type MessageContextRow,
  type QueueCaseActionInput,
  type CaseActionQueueResult,
  resolveCaseActionQueueStatus,
} from './activeCaseRows';
import {
  parseCaseStaffReview,
  parseCaseSummaryRow,
  resolveReportIntakeId,
  parseEvidenceRow,
  parseMessageContextRow,
  parseDetectionHistoryRow,
  parseModerationOutcomeRow,
} from './activeCaseSummary';

export {
  type WebCaseAction,
  type CaseActionQueueStatus,
  type CaseActionQueueResult,
  type QueueCaseActionInput,
  type ActiveCaseDataAdapter,
  resolveCaseActionQueueStatus,
} from './activeCaseRows';
export { parseCaseSummaryRow, resolveReportIntakeId } from './activeCaseSummary';

function matchesMemberDecision(input: QueueCaseActionInput, detail: WebCaseDetail) {
  return (
    input.expectedCaseRevision !== undefined &&
    detail.caseRevision === input.expectedCaseRevision &&
    detail.userId === input.expectedTargetUserId
  );
}
function matchesCaptchaAttempt(input: QueueCaseActionInput, detail: WebCaseDetail) {
  const challenge = detail.captchaChallenge;
  return (
    Boolean(input.attemptId) &&
    Boolean(input.expectedCaptchaChallengeId) &&
    input.expectedCaptchaGeneration != null &&
    challenge != null &&
    challenge.id === input.expectedCaptchaChallengeId &&
    challenge.generation === input.expectedCaptchaGeneration &&
    (input.expectedCaptchaMethod == null || challenge.method === input.expectedCaptchaMethod) &&
    (input.expectedCaptchaMethodRevision == null ||
      challenge.methodRevision === input.expectedCaptchaMethodRevision)
  );
}
function deniedAction(input: QueueCaseActionInput): CaseActionQueueResult {
  return { action: input.action, caseId: input.caseId, requestId: null, status: 'not_allowed' };
}

const uuidSchema = z.string().uuid();

const SUMMARY_QUERY = `
  select
    ve.id,
    ve.case_revision,
    ve.server_id,
    ve.user_id,
    ve.detection_event_id,
    ve.thread_id,
    ve.private_evidence_thread_id,
    ve.notification_channel_id,
    ve.notification_message_id,
    ve.status,
    ve.resolved_by,
    ve.case_kind,
    ve.attention_state,
    ve.containment_status,
    ve.parked_at,
    ve.parked_by,
    ve.created_at,
    ve.updated_at,
    ve.notes,
    ve.metadata,
    s.admin_channel_id,
    s.settings as server_settings,
    de.detection_type as latest_detection_type,
    de.confidence as latest_confidence,
    de.detected_at as latest_detection_at,
    de.metadata as latest_detection_metadata,
    opening_de.metadata as opening_detection_metadata,
    de.channel_id as source_channel_id,
    de.message_id as source_message_id,
    aa.action_type as last_action_type,
    aa.admin_id as last_actor_id,
    aa.action_at as last_action_at,
    mo.outcome_type as latest_outcome_type,
    mo.source as latest_outcome_source,
    u.username as user_username,
    u.metadata as user_metadata,
    sm.user_id as member_user_id,
    sm.case_role_active,
    cc.provider as captcha_method,
    cc.method_revision as captcha_method_revision,
    cc.id::text as captcha_id,
    cc.status as captcha_status,
    cc.request_source as captcha_request_source,
    cc.pass_effect as captcha_pass_effect,
    cc.generation as captcha_generation,
    cc.submission_count as captcha_submission_count,
    cc.expires_at as captcha_expires_at,
    cc.requested_at as captcha_requested_at,
    cc.delivered_at as captcha_delivered_at,
    cc.delivery_error_code as captcha_delivery_error_code,
    cc.passed_at as captcha_passed_at,
    cc.bypassed_at as captcha_bypassed_at,
    cc.bypassed_by as captcha_bypassed_by,
    cc.bypass_reason as captcha_bypass_reason,
    captcha_history.history as captcha_history
  from verification_events ve
  join servers s on s.guild_id = ve.server_id
  left join users u on u.discord_id = ve.user_id
  left join server_members sm on sm.server_id = ve.server_id and sm.user_id = ve.user_id
  left join captcha_challenges cc on cc.verification_event_id = ve.id and cc.server_id = ve.server_id and cc.user_id = ve.user_id
  left join lateral (
    select jsonb_agg(
      jsonb_build_object(
        'method', captcha_request.provider,
        'methodRevision', captcha_request.method_revision,
        'generation', captcha_request.generation,
        'requestSource', captcha_request.request_source,
        'passEffect', captcha_request.pass_effect,
        'caseRevisionAtIssue', captcha_request.case_revision_at_issue,
        'requestedBy', captcha_request.requested_by,
        'requestedAt', captcha_request.requested_at,
        'presentedAt', captcha_request.presented_at,
        'outcome', captcha_request.outcome,
        'outcomeAt', captcha_request.outcome_at,
        'deliveryErrorCode', captcha_request.delivery_error_code,
        'bypassedBy', captcha_bypass.moderator_id,
        'bypassedAt', captcha_bypass.bypassed_at,
        'bypassReason', captcha_bypass.reason
      ) order by captcha_request.generation
    ) as history
    from captcha_challenge_requests captcha_request
    left join captcha_challenge_bypasses captcha_bypass
      on captcha_bypass.captcha_challenge_id = captcha_request.captcha_challenge_id
     and captcha_bypass.generation = captcha_request.generation
    where captcha_request.captcha_challenge_id = cc.id
  ) captcha_history on true
  left join detection_events opening_de on opening_de.id = ve.detection_event_id and opening_de.server_id = ve.server_id and opening_de.user_id = ve.user_id
  left join lateral (
    select detection_type, confidence, detected_at, metadata, channel_id, message_id
    from detection_events linked_de
    where linked_de.server_id = ve.server_id and linked_de.user_id = ve.user_id
      and (linked_de.id = ve.detection_event_id or linked_de.latest_verification_event_id = ve.id)
    order by detected_at desc nulls last
    limit 1
  ) de on true
  left join lateral (
    select action_type, action_at, admin_id
    from admin_actions
    where server_id = ve.server_id and verification_event_id = ve.id
    order by action_at desc nulls last
    limit 1
  ) aa on true
  left join lateral (
    select outcome_type, source
    from moderation_outcomes
    where server_id = ve.server_id and verification_event_id = ve.id
    order by occurred_at desc nulls last
    limit 1
  ) mo on true
`;

export class PostgresActiveCaseDataAdapter implements ActiveCaseDataAdapter {
  public canQueueCaseActions(): boolean {
    return true;
  }

  public async listActiveCases(guildId: string): Promise<CaseSummary[]> {
    const result = await getPostgresPool().query<CaseSummaryRow>(
      `${SUMMARY_QUERY}
       where ve.server_id = $1
         and ve.status = 'pending'
         and ve.attention_state = 'review_required'
         and ve.user_id is not null
       order by ve.updated_at asc`,
      [guildId]
    );
    return sortCaseSummariesForQueue(result.rows.map((row) => parseCaseSummaryRow(row)));
  }

  public async listParkedCases(guildId: string): Promise<CaseSummary[]> {
    const result = await getPostgresPool().query<CaseSummaryRow>(
      `${SUMMARY_QUERY}
       where ve.server_id = $1
         and ve.status = 'pending'
         and ve.attention_state = 'parked'
         and ve.user_id is not null
       order by ve.parked_at desc nulls last, ve.updated_at desc`,
      [guildId]
    );
    return result.rows.map((row) => parseCaseSummaryRow(row));
  }

  public async listCasesById(guildId: string, caseIds: readonly string[]): Promise<CaseSummary[]> {
    const result = await getPostgresPool().query<CaseSummaryRow>(
      `${SUMMARY_QUERY}
       where ve.server_id = $1 and ve.id = any($2::uuid[]) and ve.user_id is not null`,
      [guildId, caseIds]
    );
    return result.rows.map((row) => parseCaseSummaryRow(row));
  }

  public async listResolvedCases(guildId: string, limit = 50): Promise<CaseSummary[]> {
    const result = await getPostgresPool().query<CaseSummaryRow>(
      `${SUMMARY_QUERY}
       where ve.server_id = $1 and ve.status <> 'pending' and ve.user_id is not null
       order by coalesce(ve.resolved_at, ve.updated_at, ve.created_at) desc nulls last
       limit $2`,
      [guildId, limit]
    );
    return result.rows.map((row) => parseCaseSummaryRow(row));
  }

  public async listCasesForMember(
    guildId: string,
    userId: string,
    limit = 50
  ): Promise<CaseSummary[]> {
    const result = await getPostgresPool().query<CaseSummaryRow>(
      `${SUMMARY_QUERY}
       where ve.server_id = $1 and ve.user_id = $2
       order by coalesce(ve.resolved_at, ve.updated_at, ve.created_at) desc nulls last
       limit $3`,
      [guildId, userId, limit]
    );
    return result.rows.map((row) => parseCaseSummaryRow(row));
  }

  public async countResolvedCases(guildId: string): Promise<number> {
    const result = await getPostgresPool().query<{ count: string }>(
      `select count(*)::text
       from verification_events
       where server_id = $1 and status <> 'pending' and user_id is not null`,
      [guildId]
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  public async getCaseDetail(guildId: string, caseId: string): Promise<WebCaseDetail | null> {
    const summaryResult = await getPostgresPool().query<CaseSummaryRow & { case_revision: number }>(
      `${SUMMARY_QUERY}
       where ve.server_id = $1 and ve.id::text = $2 and ve.user_id is not null
       limit 1`,
      [guildId, caseId]
    );
    const row = summaryResult.rows[0];
    if (!row) {
      return null;
    }

    const latestDetectionMetadata = metadataToRecord(row.latest_detection_metadata);
    const reportIntakeId = resolveReportIntakeId(
      row.opening_detection_metadata,
      row.latest_detection_metadata
    );
    const summaryMetadata = metadataToRecord(row.metadata);
    const sourceMessageId =
      readString(summaryMetadata.source_message_id) ??
      row.source_message_id ??
      readString(latestDetectionMetadata.sourceMessageId) ??
      readString(latestDetectionMetadata.messageId);

    const evidenceQuery = reportIntakeId
      ? getPostgresPool().query<CaseEvidenceRow>(
          `select id, kind, source_message_id, source_channel_id, attachment_id, content, metadata, created_at
           from report_intake_evidence evidence
           where intake_id = $1 and exists (select 1 from report_intakes ri where ri.id = evidence.intake_id and ri.server_id = $2 and ri.confirmed_target_user_id = $3)
           order by created_at asc nulls last
           limit 25`,
          [reportIntakeId, guildId, row.user_id]
        )
      : Promise.resolve({ rows: [] as CaseEvidenceRow[] });

    const [detectionHistoryResult, outcomesResult, evidenceResult, messageContextResult] =
      await Promise.all([
        getPostgresPool().query<DetectionHistoryRow>(
          `select id, detection_type, confidence, detected_at, reasons
           from detection_events
           where server_id = $1 and user_id = $2
           order by detected_at desc nulls last
           limit 25`,
          [guildId, row.user_id]
        ),
        getPostgresPool().query<ModerationOutcomeRow>(
          `select id, outcome_type, source, actor_id, reason, occurred_at
            from moderation_outcomes
            where server_id = $1 and verification_event_id = $2
            order by occurred_at desc nulls last
            limit 25`,
          [guildId, row.id]
        ),
        evidenceQuery,
        getPostgresPool().query<MessageContextRow>(
          `select id, message_id, channel_id, content_preview, created_at
           from message_contexts
           where server_id = $1 and user_id = $2 and expires_at > now()
           order by created_at desc, observed_at desc
           limit 10`,
          [guildId, row.user_id]
        ),
      ]);

    const detail = caseDetailSchema.parse({
      ...parseCaseSummaryRow(row),
      notes: row.notes,
      evidenceItems: [
        ...(formatCaseActionFailures(row.metadata, row.case_role_active)
          ? [
              {
                id: `case-response:${row.id}`,
                kind: 'Moderation response incomplete',
                content: formatCaseActionFailures(row.metadata, row.case_role_active),
                createdAt: toIsoString(row.updated_at),
                url: null,
              },
            ]
          : []),
        ...evidenceResult.rows.map((evidenceRow) => parseEvidenceRow(evidenceRow, guildId)),
      ],
      messageContext: messageContextResult.rows.map((contextRow) =>
        parseMessageContextRow(contextRow, guildId, sourceMessageId)
      ),
      detectionHistory: detectionHistoryResult.rows.map(parseDetectionHistoryRow),
      moderationOutcomes: outcomesResult.rows.map(parseModerationOutcomeRow),
    });
    return {
      ...detail,
      caseRevision: row.case_revision,
      staffReview: parseCaseStaffReview(row),
    };
  }

  public async queueCaseAction(input: QueueCaseActionInput): Promise<CaseActionQueueResult> {
    const detail = await this.getCaseDetail(input.guildId, input.caseId);
    if (!detail) {
      return {
        action: input.action,
        caseId: input.caseId,
        requestId: null,
        status: 'case_not_found',
      };
    }
    const memberDecision =
      input.action === 'ban_user' || input.action === 'ban_by_id' || input.action === 'kick_user';

    if (!detail.allowedActions.includes(input.action)) return deniedAction(input);
    if (memberDecision && !matchesMemberDecision(input, detail)) return deniedAction(input);
    if (
      input.action === 'quarantine_compromised_account' &&
      !(await this.canQueueQuarantine(input, detail.userId))
    )
      return deniedAction(input);
    if (
      (input.action === 'retry_captcha' || input.action === 'bypass_captcha') &&
      !matchesCaptchaAttempt(input, detail)
    )
      return deniedAction(input);
    const result = buildQueuedCaseCommand(input, detail.userId);
    if (result.kind === 'denied') return deniedAction(input);

    const receipt = await submitQueuedAction({
      context: createWebActionContext({
        guildId: input.guildId,
        userId: input.adminId,
        requestId: input.attemptId ?? input.caseId,
        source: 'web',
      }),
      command: result.outcome,
      ...(memberDecision ? { expectedCaseRevision: input.expectedCaseRevision } : {}),
    });

    return {
      action: input.action,
      caseId: input.caseId,
      requestId: receipt.id,
      receipt,
      status: resolveCaseActionQueueStatus(receipt.status),
    };
  }

  private async canQueueQuarantine(
    input: QueueCaseActionInput,
    targetUserId: string
  ): Promise<boolean> {
    if (input.quarantinePhase === 'preview') return Boolean(input.attemptId);
    if (input.quarantinePhase === 'execute')
      return this.isValidAccountQuarantinePreview(input, targetUserId);
    return false;
  }

  private async isValidAccountQuarantinePreview(
    input: QueueCaseActionInput,
    targetUserId: string
  ): Promise<boolean> {
    if (!input.previewRequestId || !uuidSchema.safeParse(input.previewRequestId).success) {
      return false;
    }
    const result = await getPostgresPool().query<{ readonly id: string }>(
      `select id::text
       from moderation_action_requests
       where id = $1::uuid
         and server_id = $2
         and actor_id = $3
         and target_user_id = $4
         and verification_event_id = $5::uuid
         and action_type = 'preview_account_quarantine'
         and status = 'completed'
         and completed_at > now() - interval '10 minutes'
       limit 1`,
      [input.previewRequestId, input.guildId, input.adminId, targetUserId, input.caseId]
    );
    return result.rows.length === 1;
  }
}

export function createActiveCaseDataAdapter(): ActiveCaseDataAdapter {
  return new PostgresActiveCaseDataAdapter();
}
