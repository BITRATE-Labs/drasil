import { isDeepStrictEqual } from 'util';
import { type VerificationMetadataPatchOptions } from '../../repositories/VerificationEventRepository';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { REPORT_BAN_TERMINAL_ATTEMPT_PREFIX } from '../../utils/caseRoleRelease';

export function mergeCaseMetadata(
  current: VerificationEvent['metadata'],
  patch: VerificationEvent['metadata'],
  clearActiveModerationOperation = false
): VerificationEvent['metadata'] {
  const metadata = {
    ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}),
    ...(patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}),
  };
  if (clearActiveModerationOperation) delete metadata.active_moderation_operation;
  return metadata;
}

export function canScheduleReview(event: VerificationEvent, expected: VerificationEvent): boolean {
  if (
    event.server_id !== expected.server_id ||
    event.user_id !== expected.user_id ||
    event.status !== VerificationStatus.PENDING ||
    event.resolved_at ||
    event.attention_state !== CaseAttentionState.REVIEW_REQUIRED ||
    event.case_kind !== CaseKind.STANDARD ||
    event.containment_status !== CaseContainmentStatus.NOT_APPLICABLE ||
    event.quarantine_attempt_id ||
    event.review_after ||
    event.case_revision !== expected.case_revision ||
    event.updated_at.getTime() !== expected.updated_at.getTime() ||
    event.thread_id !== expected.thread_id ||
    JSON.stringify(event.metadata) !== JSON.stringify(expected.metadata)
  )
    return false;
  return true;
}

export function matchesPendingThread(
  event: VerificationEvent,
  expectedPendingThreadId: string | null | undefined
): boolean {
  return (
    expectedPendingThreadId === undefined ||
    (event.status === VerificationStatus.PENDING && event.thread_id === expectedPendingThreadId)
  );
}

type CaseMetadata = Record<string, unknown>;

function matchesTrapBinding(
  metadata: CaseMetadata,
  options: VerificationMetadataPatchOptions
): boolean {
  if (
    options.expectedTrapConfirmation !== undefined &&
    !isDeepStrictEqual(
      metadata.trap_restriction_confirmed ?? null,
      options.expectedTrapConfirmation
    )
  )
    return false;
  if (
    options.expectedTrapRelease !== undefined &&
    !isDeepStrictEqual(metadata.trap_release ?? null, options.expectedTrapRelease)
  )
    return false;
  return true;
}

function matchesTrapStatus(
  event: VerificationEvent,
  metadata: CaseMetadata,
  options: VerificationMetadataPatchOptions
): boolean {
  if (
    options.expectedTrapPass &&
    event.captcha_challenges &&
    (event.captcha_challenges.id !== options.expectedTrapPass.id ||
      event.captcha_challenges.generation !== options.expectedTrapPass.generation ||
      event.captcha_challenges.status !== 'passed')
  )
    return false;
  if (
    options.expectedTrapHold !== undefined &&
    (event.status !== VerificationStatus.PENDING ||
      event.resolved_at ||
      !isDeepStrictEqual(metadata.trap_check_hold ?? null, options.expectedTrapHold))
  )
    return false;
  return true;
}

function matchesRepairState(
  metadata: CaseMetadata,
  options: VerificationMetadataPatchOptions
): boolean {
  if (options.expectedRepairState !== undefined) {
    const expected =
      options.expectedRepairState &&
      typeof options.expectedRepairState === 'object' &&
      !Array.isArray(options.expectedRepairState)
        ? options.expectedRepairState
        : {};
    if (
      !isDeepStrictEqual(
        metadata.automatic_moderation_response ?? null,
        expected.automatic_moderation_response ?? null
      ) ||
      !isDeepStrictEqual(metadata.action_failures ?? null, expected.action_failures ?? null)
    )
      return false;
  }
  return true;
}

export function canPatchCaseMetadata(
  event: VerificationEvent,
  metadata: CaseMetadata,
  options: VerificationMetadataPatchOptions
): boolean {
  if (
    options.expectedCaseRevision !== undefined &&
    (event.status !== VerificationStatus.PENDING ||
      event.resolved_at ||
      event.case_revision !== options.expectedCaseRevision)
  )
    return false;
  return (
    matchesTrapBinding(metadata, options) &&
    matchesTrapStatus(event, metadata, options) &&
    matchesRepairState(metadata, options)
  );
}

export type VerificationUpdateOptions = {
  touchUpdatedAt?: boolean;
  allowQuarantineOverride?: boolean;
  deferReportBanEnforcement?: boolean;
  preservePendingCaseState?: boolean;
  expectedQuarantineAttemptId?: string;
};

function reportBanBlocksUpdate(existing: VerificationEvent): boolean {
  return (
    existing.status !== VerificationStatus.PENDING ||
    Boolean(
      existing.quarantine_attempt_id?.startsWith(REPORT_BAN_TERMINAL_ATTEMPT_PREFIX) &&
      (existing.metadata as Record<string, unknown> | null)?.report_ban_enforcement_operation_id
    )
  );
}

export function canUpdateCase(
  existing: VerificationEvent,
  data: Partial<VerificationEvent>,
  options: VerificationUpdateOptions
): boolean {
  if (options.deferReportBanEnforcement && reportBanBlocksUpdate(existing)) return false;
  if (
    options.expectedQuarantineAttemptId !== undefined &&
    (existing.status !== VerificationStatus.PENDING ||
      existing.containment_status !== CaseContainmentStatus.IN_PROGRESS ||
      existing.quarantine_attempt_id !== options.expectedQuarantineAttemptId)
  ) {
    return false;
  }
  if (
    data.status !== undefined &&
    data.status !== VerificationStatus.PENDING &&
    existing.containment_status === CaseContainmentStatus.IN_PROGRESS &&
    options.expectedQuarantineAttemptId === undefined &&
    options.allowQuarantineOverride !== true
  ) {
    return false;
  }
  return true;
}

function applyThreadFields(updated: VerificationEvent, data: Partial<VerificationEvent>): void {
  if (data.thread_id !== undefined) updated.thread_id = data.thread_id;
  if (data.private_evidence_thread_id !== undefined)
    updated.private_evidence_thread_id = data.private_evidence_thread_id;
  if (data.notification_channel_id !== undefined)
    updated.notification_channel_id = data.notification_channel_id;
  if (data.notification_message_id !== undefined)
    updated.notification_message_id = data.notification_message_id;
}

function applyContainmentFields(
  updated: VerificationEvent,
  data: Partial<VerificationEvent>
): void {
  if (data.case_kind !== undefined) updated.case_kind = data.case_kind;
  if (data.attention_state !== undefined) updated.attention_state = data.attention_state;
  if (data.containment_status !== undefined) updated.containment_status = data.containment_status;
  if (data.quarantine_attempt_id !== undefined)
    updated.quarantine_attempt_id = data.quarantine_attempt_id;
  if (data.quarantine_lease_renewed_at !== undefined)
    updated.quarantine_lease_renewed_at = data.quarantine_lease_renewed_at;
  if (data.quarantine_case_role_id !== undefined)
    updated.quarantine_case_role_id = data.quarantine_case_role_id;
  if (data.parked_at !== undefined) updated.parked_at = data.parked_at;
  if (data.parked_by !== undefined) updated.parked_by = data.parked_by;
  if (data.review_after !== undefined) updated.review_after = data.review_after;
}

function applyStatus(
  updated: VerificationEvent,
  data: Partial<VerificationEvent>,
  options: VerificationUpdateOptions
): void {
  if (data.status === undefined) return;
  updated.status = data.status;
  if (
    data.status === VerificationStatus.VERIFIED ||
    data.status === VerificationStatus.BANNED ||
    data.status === VerificationStatus.KICKED ||
    data.status === VerificationStatus.CLOSED_NO_ACTION
  ) {
    updated.resolved_at = data.resolved_at ?? new Date();
    updated.resolved_by = data.resolved_by ?? updated.resolved_by;
    updated.attention_state = CaseAttentionState.REVIEW_REQUIRED;
    updated.containment_status = CaseContainmentStatus.NOT_APPLICABLE;
    updated.quarantine_attempt_id = null;
    updated.quarantine_lease_renewed_at = null;
    updated.parked_at = null;
    updated.parked_by = null;
  }
  if (data.status === VerificationStatus.PENDING) {
    updated.resolved_at = null;
    updated.resolved_by = null;
    if (options.preservePendingCaseState !== true) {
      updated.case_kind = CaseKind.STANDARD;
      updated.attention_state = CaseAttentionState.REVIEW_REQUIRED;
      updated.containment_status = CaseContainmentStatus.NOT_APPLICABLE;
      updated.quarantine_attempt_id = null;
      updated.quarantine_lease_renewed_at = null;
      updated.quarantine_case_role_id = null;
      updated.parked_at = null;
      updated.parked_by = null;
    }
  }
}

export function updateCase(
  existing: VerificationEvent,
  data: Partial<VerificationEvent>,
  options: VerificationUpdateOptions
): VerificationEvent {
  const updated: VerificationEvent = { ...existing };
  applyThreadFields(updated, data);
  applyContainmentFields(updated, data);
  if (data.notes !== undefined) updated.notes = data.notes;
  if (data.metadata !== undefined) updated.metadata = data.metadata;
  if (data.resolved_at !== undefined) updated.resolved_at = data.resolved_at;
  if (data.resolved_by !== undefined) updated.resolved_by = data.resolved_by;
  applyStatus(updated, data, options);
  updated.updated_at =
    options.touchUpdatedAt === false ? (data.updated_at ?? updated.updated_at) : new Date();
  return updated;
}
