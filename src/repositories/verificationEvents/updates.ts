import { reportBanPhases, parseReportBanObservationEvidence } from '../../utils/reportBanState';
import { randomUUID } from 'crypto';
import {
  case_attention_state,
  case_containment_status,
  case_kind,
  Prisma,
  verification_status,
} from '../../db/prisma';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../types';
import { REPORT_BAN_TERMINAL_ATTEMPT_PREFIX } from '../../utils/caseRoleRelease';
import type { VerificationEventDependencies } from './dependencies';
import { activeReportBanMayOwnCase } from './admission';
import { handleRepositoryError as handleError } from '../repositoryErrors';
import type { VerificationUpdateOptions } from './contracts';

interface ReportBanOperation {
  id: string;
  metadata: Prisma.JsonObject;
  result: Prisma.JsonObject;
  requested_at: Date | null;
}

function observedCaseStillCurrent(
  current: VerificationEvent | undefined,
  data: Partial<VerificationEvent>
): current is VerificationEvent {
  return !(
    !current ||
    current.status !== VerificationStatus.PENDING ||
    (data.case_revision !== undefined && current.case_revision !== data.case_revision) ||
    (current.quarantine_attempt_id &&
      current.quarantine_attempt_id !== data.quarantine_attempt_id) ||
    (data.resolved_at && current.created_at > data.resolved_at)
  );
}

async function saveGatewayEvidence(
  transaction: Prisma.TransactionClient,
  owners: ReportBanOperation[],
  current: VerificationEvent,
  data: Partial<VerificationEvent>
): Promise<void> {
  // Save delivered gateway evidence before deferring to the operation. Review takes
  // this same request lock first, so either it sees the observation or we see release.
  if (data.status === VerificationStatus.BANNED && data.resolved_at) {
    for (const operation of owners) {
      if (operation.requested_at && operation.requested_at > data.resolved_at) continue;
      const state = parseReportBanObservationEvidence(operation.metadata);
      const prior = state.report_ban_observed_ban;
      const evidence = (data.metadata ?? {}) as Prisma.JsonObject;
      const observation = {
        id: randomUUID(),
        attempt_token: state.report_ban_attempt_token,
        occurred_at: data.resolved_at.toISOString(),
        source: evidence.moderation_outcome_source ?? null,
        source_detail: evidence.source_detail ?? null,
        actor_id: evidence.moderation_outcome_actor_id ?? null,
        audit_log_entry_id: evidence.audit_log_entry_id ?? null,
        membership_joined_at: state.report_ban_membership_joined_at ?? null,
        case_id: current.id,
        case_revision: current.case_revision,
        uncertain_result: prior?.uncertain_result ?? operation.result,
      };
      await transaction.$executeRaw`
                UPDATE moderation_action_requests SET metadata = metadata ||
                  jsonb_build_object('report_ban_observed_ban', ${JSON.stringify(observation)}::jsonb), updated_at = clock_timestamp()
                WHERE id = ${operation.id}::uuid`;
    }
  }
}

async function resolveObservedReportBan(
  deps: VerificationEventDependencies,
  id: string,
  data: Partial<VerificationEvent>,
  updateData: Prisma.verification_eventsUpdateInput
): Promise<VerificationEvent | null> {
  return deps.prisma.$transaction(async (transaction) => {
    const binding = await transaction.verification_events.findUnique({ where: { id } });
    if (!binding) return null;
    // The gateway can precede HTTP confirmation and adoption of a late case.
    const operations = await transaction.$queryRaw<ReportBanOperation[]>`
            SELECT id, metadata, result, requested_at FROM moderation_action_requests
            WHERE server_id = ${binding.server_id} AND target_user_id = ${binding.user_id}
              AND action_type = 'ban_observed_detection'
              AND metadata->>'report_ban_phase' IN (${Prisma.join([...reportBanPhases])})
            ORDER BY id FOR UPDATE`;
    const rows = await transaction.$queryRaw<VerificationEvent[]>`
            SELECT * FROM verification_events WHERE id = ${id}::uuid FOR UPDATE`;
    const current = rows.at(0);
    if (!observedCaseStillCurrent(current, data)) return null;
    const owners = operations.filter((operation) =>
      activeReportBanMayOwnCase(operation.metadata, current)
    );
    await saveGatewayEvidence(transaction, owners, current, data);
    if (
      owners.length ||
      (current.quarantine_attempt_id?.startsWith(REPORT_BAN_TERMINAL_ATTEMPT_PREFIX) &&
        (current.metadata as Record<string, unknown> | null)?.report_ban_enforcement_operation_id)
    )
      return null;
    // A review may have released ownership while this observer waited. Keep its
    // current metadata instead of copying the stale operation claim back onto the case.
    updateData.metadata = {
      ...((current.metadata ?? {}) as Prisma.JsonObject),
      ...Object.fromEntries(
        Object.entries((data.metadata ?? {}) as Prisma.JsonObject).filter(([key]) =>
          [
            'source_detail',
            'audit_log_entry_id',
            'moderation_outcome_source',
            'moderation_outcome_actor_id',
          ].includes(key)
        )
      ),
    };
    return (await transaction.verification_events.update({
      where: { id },
      data: {
        status: updateData.status,
        resolved_at: updateData.resolved_at,
        resolved_by: updateData.resolved_by,
        notes: updateData.notes,
        attention_state: updateData.attention_state,
        containment_status: updateData.containment_status,
        quarantine_attempt_id: null,
        quarantine_lease_renewed_at: null,
        parked_at: null,
        parked_by: null,
        metadata: updateData.metadata,
        updated_at: updateData.updated_at,
      },
    })) as VerificationEvent;
  });
}

function isResolutionStatus(status: VerificationStatus | undefined): boolean {
  return (
    status === VerificationStatus.VERIFIED ||
    status === VerificationStatus.BANNED ||
    status === VerificationStatus.KICKED ||
    status === VerificationStatus.CLOSED_NO_ACTION
  );
}

function verificationUpdateData(
  data: Partial<VerificationEvent>,
  options: VerificationUpdateOptions,
  now: Date
): Prisma.verification_eventsUpdateInput {
  // Map partial VerificationEvent to Prisma update input
  const updateData: Prisma.verification_eventsUpdateInput = {
    // Existing fields
    thread_id: data.thread_id,
    private_evidence_thread_id: data.private_evidence_thread_id,
    notification_channel_id: data.notification_channel_id,
    notification_message_id: data.notification_message_id,
    case_kind: data.case_kind as case_kind | undefined,
    attention_state: data.attention_state as case_attention_state | undefined,
    containment_status: data.containment_status as case_containment_status | undefined,
    quarantine_attempt_id: data.quarantine_attempt_id,
    quarantine_lease_renewed_at: data.quarantine_lease_renewed_at,
    quarantine_case_role_id: data.quarantine_case_role_id,
    parked_at: data.parked_at,
    parked_by: data.parked_by,
    review_after: data.review_after,
    notes: data.notes,
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- data.metadata can be null or undefined
    metadata: (data.metadata as Prisma.InputJsonValue) ?? undefined, // Handle potential null/undefined
    updated_at: options.touchUpdatedAt === false ? data.updated_at : now,
  };

  // Handle status and resolution fields if provided
  if (data.status !== undefined) {
    updateData.status = data.status as verification_status; // Cast to Prisma enum

    if (isResolutionStatus(data.status)) {
      // Set resolution fields if status is resolved
      updateData.resolved_at = data.resolved_at instanceof Date ? data.resolved_at : now; // Use provided date or now
      updateData.resolved_by = data.resolved_by; // Use provided admin ID
      updateData.attention_state = CaseAttentionState.REVIEW_REQUIRED;
      updateData.containment_status = CaseContainmentStatus.NOT_APPLICABLE;
      updateData.quarantine_attempt_id = null;
      updateData.quarantine_lease_renewed_at = null;
      updateData.parked_at = null;
      updateData.parked_by = null;
    } else if (data.status === VerificationStatus.PENDING) {
      // Nullify resolution fields if status is pending
      updateData.resolved_at = null;
      updateData.resolved_by = null;
      if (options.preservePendingCaseState !== true) {
        updateData.case_kind = CaseKind.STANDARD;
        updateData.attention_state = CaseAttentionState.REVIEW_REQUIRED;
        updateData.containment_status = CaseContainmentStatus.NOT_APPLICABLE;
        updateData.quarantine_attempt_id = null;
        updateData.quarantine_lease_renewed_at = null;
        updateData.quarantine_case_role_id = null;
        updateData.parked_at = null;
        updateData.parked_by = null;
      }
    }
  }

  return updateData;
}

async function guardedResolution(
  deps: VerificationEventDependencies,
  id: string,
  where: Prisma.verification_eventsWhereInput,
  updateData: Prisma.verification_eventsUpdateInput
): Promise<VerificationEvent | null> {
  const updated = await deps.prisma.verification_events.updateMany({ where, data: updateData });
  if (updated.count !== 1) {
    return null;
  }
  return (await deps.prisma.verification_events.findUnique({
    where: { id },
  })) as VerificationEvent | null;
}

export async function update(
  deps: VerificationEventDependencies,
  id: string,
  data: Partial<VerificationEvent>,
  options: VerificationUpdateOptions = {}
): Promise<VerificationEvent | null> {
  try {
    const now = new Date();
    const updateData = verificationUpdateData(data, options, now);
    const isResolution = isResolutionStatus(data.status);
    if (isResolution && options.deferReportBanEnforcement) {
      return resolveObservedReportBan(deps, id, data, updateData);
    }
    if (isResolution && options.expectedQuarantineAttemptId) {
      return await guardedResolution(
        deps,
        id,
        {
          id,
          status: VerificationStatus.PENDING,
          containment_status: CaseContainmentStatus.IN_PROGRESS,
          quarantine_attempt_id: options.expectedQuarantineAttemptId,
        },
        updateData
      );
    }
    if (isResolution && options.allowQuarantineOverride !== true) {
      return await guardedResolution(
        deps,
        id,
        {
          id,
          containment_status: { not: CaseContainmentStatus.IN_PROGRESS },
        },
        updateData
      );
    }

    const updatedEvent = await deps.prisma.verification_events.update({
      where: { id },
      data: updateData,
    });
    return updatedEvent as VerificationEvent | null; // Cast needed if type differs
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      console.warn(`Attempted to update non-existent verification event: ${id}`);
      return null;
    }
    handleError(error, 'update');
  }
}
