import { case_attention_state, case_containment_status, case_kind, Prisma } from '../../db/prisma';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../types';
import { REPORT_BAN_TERMINAL_ATTEMPT_PREFIX } from '../../utils/caseRoleRelease';
import type { VerificationEventDependencies } from './dependencies';
import { handleRepositoryError as handleError } from '../repositoryErrors';

export async function renewQuarantineAttempt(
  deps: VerificationEventDependencies,
  id: string,
  attemptId: string
): Promise<boolean> {
  try {
    const renewed = await deps.prisma.verification_events.updateMany({
      where: {
        id,
        status: VerificationStatus.PENDING,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
      },
      data: { quarantine_lease_renewed_at: new Date() },
    });
    return renewed.count === 1;
  } catch (error) {
    handleError(error, 'renewQuarantineAttempt');
  }
}

export async function recordQuarantineCaseRole(
  deps: VerificationEventDependencies,
  id: string,
  attemptId: string,
  roleId: string
): Promise<boolean> {
  try {
    const updated = await deps.prisma.verification_events.updateMany({
      where: {
        id,
        status: VerificationStatus.PENDING,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
      },
      data: {
        quarantine_case_role_id: roleId,
        quarantine_lease_renewed_at: new Date(),
        updated_at: new Date(),
      },
    });
    return updated.count === 1;
  } catch (error) {
    handleError(error, 'recordQuarantineCaseRole');
  }
}

async function updatePendingCase(
  deps: VerificationEventDependencies,
  id: string,
  guard: Prisma.verification_eventsWhereInput,
  data: Partial<VerificationEvent>,
  changes: (
    metadata: Prisma.InputJsonValue | undefined
  ) => Prisma.verification_eventsUpdateManyMutationInput
): Promise<VerificationEvent | null> {
  return await deps.prisma.$transaction(async (transaction) => {
    const metadata =
      data.metadata === undefined
        ? undefined
        : await mergeLockedMetadataPatch(transaction, id, data.metadata);
    const updated = await transaction.verification_events.updateMany({
      where: {
        id,
        status: VerificationStatus.PENDING,
        ...guard,
      },
      data: changes(metadata),
    });
    if (updated.count !== 1) {
      return null;
    }
    return (await transaction.verification_events.findUnique({
      where: { id },
    })) as VerificationEvent | null;
  });
}

function releasedAttempt(
  data: Partial<VerificationEvent>
): Prisma.verification_eventsUpdateManyMutationInput {
  return {
    attention_state: data.attention_state as case_attention_state | undefined,
    containment_status: data.containment_status as case_containment_status | undefined,
    quarantine_attempt_id: null,
    quarantine_lease_renewed_at: null,
    parked_at: data.parked_at,
    parked_by: data.parked_by,
  };
}

export async function recoverExpiredQuarantineAttempt(
  deps: VerificationEventDependencies,
  id: string,
  attemptId: string,
  staleBefore: Date,
  data: Partial<VerificationEvent>
): Promise<VerificationEvent | null> {
  try {
    return await updatePendingCase(
      deps,
      id,
      {
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
        NOT: { quarantine_attempt_id: { startsWith: REPORT_BAN_TERMINAL_ATTEMPT_PREFIX } },
        OR: [
          { quarantine_lease_renewed_at: null },
          { quarantine_lease_renewed_at: { lte: staleBefore } },
        ],
      },
      data,
      (metadata) => ({ ...releasedAttempt(data), metadata, updated_at: new Date() })
    );
  } catch (error) {
    handleError(error, 'recoverExpiredQuarantineAttempt');
  }
}

export async function updateQuarantineAttempt(
  deps: VerificationEventDependencies,
  id: string,
  attemptId: string,
  data: Partial<VerificationEvent>
): Promise<VerificationEvent | null> {
  try {
    return await updatePendingCase(
      deps,
      id,
      {
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
      },
      data,
      (metadata) => ({
        case_kind: data.case_kind as case_kind | undefined,
        ...releasedAttempt(data),
        quarantine_case_role_id: data.quarantine_case_role_id,
        metadata,
        updated_at: new Date(),
      })
    );
  } catch (error) {
    handleError(error, 'updateQuarantineAttempt');
  }
}

export async function mergeLockedMetadataPatch(
  transaction: Prisma.TransactionClient,
  id: string,
  patch: VerificationEvent['metadata'],
  clearActiveModerationOperation = false
): Promise<Prisma.InputJsonValue> {
  const rows = await transaction.$queryRaw<Array<Pick<VerificationEvent, 'metadata'>>>`
      SELECT metadata FROM verification_events WHERE id = ${id}::uuid FOR UPDATE
    `;
  const current = rows.at(0)?.metadata;
  const metadata = {
    ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}),
    ...(patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}),
  };
  if (clearActiveModerationOperation) delete metadata.active_moderation_operation;
  return metadata as Prisma.InputJsonValue;
}

export async function updatePendingAfterMemberLeft(
  deps: VerificationEventDependencies,
  id: string,
  expectedQuarantineAttemptId: string | null,
  data: Partial<VerificationEvent>
): Promise<VerificationEvent | null> {
  try {
    return await updatePendingCase(
      deps,
      id,
      {
        quarantine_attempt_id: expectedQuarantineAttemptId,
      },
      data,
      (metadata) => ({
        attention_state: data.attention_state as case_attention_state | undefined,
        containment_status: data.containment_status as case_containment_status | undefined,
        quarantine_attempt_id: data.quarantine_attempt_id,
        quarantine_lease_renewed_at: data.quarantine_lease_renewed_at,
        parked_at: data.parked_at,
        parked_by: data.parked_by,
        metadata,
      })
    );
  } catch (error) {
    handleError(error, 'updatePendingAfterMemberLeft');
  }
}

export async function markParkedContainmentIncomplete(
  deps: VerificationEventDependencies,
  id: string,
  metadata: VerificationEvent['metadata']
): Promise<VerificationEvent | null> {
  try {
    return await deps.prisma.$transaction(async (transaction) => {
      const mergedMetadata = await mergeLockedMetadataPatch(transaction, id, metadata);
      const updated = await transaction.verification_events.updateMany({
        where: {
          id,
          status: VerificationStatus.PENDING,
          case_kind: CaseKind.COMPROMISED_ACCOUNT,
          attention_state: CaseAttentionState.PARKED,
          containment_status: CaseContainmentStatus.CONTAINED,
          quarantine_attempt_id: null,
        },
        data: {
          attention_state: CaseAttentionState.REVIEW_REQUIRED,
          containment_status: CaseContainmentStatus.INCOMPLETE,
          parked_at: null,
          parked_by: null,
          metadata: mergedMetadata,
          updated_at: new Date(),
        },
      });
      if (updated.count !== 1) {
        return null;
      }
      return (await transaction.verification_events.findUnique({
        where: { id },
      })) as VerificationEvent | null;
    });
  } catch (error) {
    handleError(error, 'markParkedContainmentIncomplete');
  }
}
