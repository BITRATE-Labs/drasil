import { metadataToRecord, toIsoString, toNullableIsoString } from './postgresValues';
import { parseAttachment } from './reportEvidenceAttachment';
import {
  evaluateCasePolicy,
  readAutomaticModerationResponse,
  readCasePolicy,
  readStaffReview,
} from '@drasil/application';
import {
  caseSummarySchema,
  type CaseDetectionHistoryItem,
  type CaseEvidenceItem,
  type CaseMessageContextItem,
  type CaseModerationOutcome,
  type CaseSummary,
} from '@drasil/contracts';
import { discordMessageUrl } from './discordUrls';
import {
  type CaseStaffReview,
  type CaseSummaryRow,
  readNestedRecord,
  readArrayLength,
  type DetectionHistoryRow,
  type CaseEvidenceRow,
  type MessageContextRow,
  type ModerationOutcomeRow,
  readString,
} from './activeCaseRows';
import { resolvePresenceState, resolveAllowedActions } from './activeCaseActions';
import {
  closureSource,
  verificationSource,
  resolveUserIdentity,
  buildSurfaces,
} from './activeCaseSurfaces';

const DEFAULT_STALE_HOURS = 24;

export function parseCaseSummaryRow(row: CaseSummaryRow, now = new Date()): CaseSummary {
  const updatedAt = new Date(toIsoString(row.updated_at));
  const staleHours = Math.max(0, Math.floor((now.getTime() - updatedAt.getTime()) / 3_600_000));
  const presenceState = resolvePresenceState(row);
  const policy = readCasePolicy(metadataToRecord(row.server_settings));
  const response = readAutomaticModerationResponse(row.metadata);
  const quarantine = readNestedRecord(metadataToRecord(row.metadata), 'account_quarantine');
  const quarantineEffects =
    row.case_kind === 'compromised_account'
      ? {
          removedRoleCount: readArrayLength(quarantine.removed_role_ids),
          retainedRoleCount: readArrayLength(quarantine.retained_roles),
          failedRoleCount: readArrayLength(quarantine.failed_removals),
          memberBypassCount: readArrayLength(quarantine.member_bypasses),
        }
      : null;

  return caseSummarySchema.parse({
    id: row.id,
    status: row.status,
    verificationSource: verificationSource(row),
    closureSource: closureSource(row),
    guildId: row.server_id,
    userId: row.user_id,
    userIdentity: resolveUserIdentity(row),
    createdAt: toIsoString(row.created_at),
    updatedAt: updatedAt.toISOString(),
    caseKind: row.case_kind ?? 'standard',
    attentionState: row.attention_state ?? 'review_required',
    containmentStatus: row.containment_status ?? 'not_applicable',
    parkedAt: toNullableIsoString(row.parked_at),
    parkedBy: row.parked_by ?? null,
    quarantineEffects,
    stale: staleHours >= DEFAULT_STALE_HOURS,
    staleHours,
    presenceState,
    confidence: row.latest_confidence,
    latestDetectionType: row.latest_detection_type,
    latestDetectionAt: toNullableIsoString(row.latest_detection_at),
    lastActionType: row.last_action_type,
    lastActionAt: toNullableIsoString(row.last_action_at),
    surfaces: buildSurfaces(row),
    allowedActions: resolveAllowedActions(row, presenceState).filter((action) => {
      if (action === 'kick_user' && response?.action === 'kick' && response.outcome !== 'failed')
        return false;
      if (action === 'ban_user' || action === 'ban_by_id')
        return (
          evaluateCasePolicy({ kind: 'ban_case_user', reason: null }, policy) !== 'policy_disabled'
        );
      if (action === 'kick_user')
        return (
          evaluateCasePolicy({ kind: 'kick_case_user', reason: null }, policy) !== 'policy_disabled'
        );
      return true;
    }),
    captchaChallenge: row.captcha_status
      ? {
          id: row.captcha_id,
          method: row.captcha_method ?? 'turnstile',
          methodRevision: row.captcha_method_revision ?? 0,
          status: row.captcha_status,
          requestSource: row.captcha_request_source,
          passEffect: row.captcha_pass_effect,
          generation: row.captcha_generation,
          submissionCount: row.captcha_submission_count,
          expiresAt: toIsoString(row.captcha_expires_at),
          requestedAt: toIsoString(row.captcha_requested_at),
          deliveredAt: toNullableIsoString(row.captcha_delivered_at),
          deliveryErrorCode: row.captcha_delivery_error_code,
          passedAt: toNullableIsoString(row.captcha_passed_at),
          bypassedAt: toNullableIsoString(row.captcha_bypassed_at),
          bypassedBy: row.captcha_bypassed_by,
          bypassReason: row.captcha_bypass_reason,
          history: row.captcha_history ?? [],
        }
      : null,
  });
}

/** Matches the inbox list: a case resolved again after a reopen has no open review. */
export function parseCaseStaffReview(row: CaseSummaryRow): CaseStaffReview | undefined {
  const marker = readStaffReview(row.metadata);
  if (!marker) return;
  if (marker.reviewed_at)
    return { reviewedAt: marker.reviewed_at, reviewedBy: marker.reviewed_by ?? null };
  return closureSource(row) ? { reviewedAt: null, reviewedBy: null } : undefined;
}

export function parseDetectionHistoryRow(row: DetectionHistoryRow): CaseDetectionHistoryItem {
  return {
    id: row.id,
    detectionType: row.detection_type,
    confidence: row.confidence,
    detectedAt: toNullableIsoString(row.detected_at),
    reasons: row.reasons ?? [],
  };
}

export function parseEvidenceRow(row: CaseEvidenceRow, guildId: string): CaseEvidenceItem {
  return {
    attachment: parseAttachment(row),
    id: row.id,
    kind: row.kind,
    content: row.content,
    createdAt: toNullableIsoString(row.created_at),
    url:
      row.source_channel_id && row.source_message_id
        ? discordMessageUrl(guildId, row.source_channel_id, row.source_message_id)
        : null,
  };
}

export function parseMessageContextRow(
  row: MessageContextRow,
  guildId: string,
  sourceMessageId: string | null
): CaseMessageContextItem {
  return {
    id: row.id,
    messageId: row.message_id,
    channelId: row.channel_id,
    contentPreview: row.content_preview,
    createdAt: toIsoString(row.created_at),
    url: row.channel_id ? discordMessageUrl(guildId, row.channel_id, row.message_id) : null,
    isSource: row.message_id === sourceMessageId,
  };
}

export function parseModerationOutcomeRow(row: ModerationOutcomeRow): CaseModerationOutcome {
  return {
    id: row.id,
    outcomeType: row.outcome_type,
    source: row.source,
    actorId: row.actor_id,
    reason: row.reason,
    occurredAt: toNullableIsoString(row.occurred_at),
  };
}

export function resolveReportIntakeId(
  openingDetectionMetadata: unknown,
  latestDetectionMetadata: unknown
): string | null {
  return (
    readString(metadataToRecord(openingDetectionMetadata).reportIntakeId) ??
    readString(metadataToRecord(latestDetectionMetadata).reportIntakeId)
  );
}
