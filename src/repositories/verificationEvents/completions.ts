import { VerificationReleaseConflictError, TerminalActionClaimConflictError } from './errors';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../types';
import type { VerificationEventDependencies } from './dependencies';
import { type TerminalActionCompletion, type VerificationReleaseCompletion } from './contracts';
import { mergeLockedMetadataPatch } from './quarantine';
import { handleRepositoryError as handleError } from '../repositoryErrors';
import type { Prisma } from '../../db/prisma';

function clearCaseContainment(
  metadata: Prisma.InputJsonValue
): Prisma.verification_eventsUpdateManyMutationInput {
  return {
    attention_state: CaseAttentionState.REVIEW_REQUIRED,
    containment_status: CaseContainmentStatus.NOT_APPLICABLE,
    quarantine_attempt_id: null,
    quarantine_lease_renewed_at: null,
    parked_at: null,
    parked_by: null,
    metadata,
    updated_at: new Date(),
  };
}

async function completedInInputOrder(
  transaction: Prisma.TransactionClient,
  completions: readonly { id: string }[]
): Promise<VerificationEvent[]> {
  const completedEvents = await transaction.verification_events.findMany({
    where: { id: { in: completions.map((completion) => completion.id) } },
  });
  const byId = new Map(completedEvents.map((event) => [event.id, event]));
  return completions.map((completion) => byId.get(completion.id) as VerificationEvent);
}

export async function completeTerminalActions(
  deps: VerificationEventDependencies,
  completions: readonly TerminalActionCompletion[],
  attemptId: string | null,
  status: VerificationStatus.BANNED | VerificationStatus.KICKED,
  resolvedBy: string,
  resolvedAt: Date,
  notes: string
): Promise<VerificationEvent[] | null> {
  if (completions.length === 0) {
    return [];
  }
  try {
    return (await deps.prisma.$transaction(async (transaction) => {
      for (const completion of completions) {
        if (completion.requiresTerminalActionClaim && !attemptId) {
          throw new TerminalActionClaimConflictError();
        }
        const metadata = await mergeLockedMetadataPatch(
          transaction,
          completion.id,
          completion.metadata,
          completion.clearActiveModerationOperation
        );
        const completed = await transaction.verification_events.updateMany({
          where: {
            id: completion.id,
            status: VerificationStatus.PENDING,
            ...(completion.requiresTerminalActionClaim
              ? {
                  containment_status: CaseContainmentStatus.IN_PROGRESS,
                  quarantine_attempt_id: attemptId as string,
                }
              : {
                  containment_status: { not: CaseContainmentStatus.IN_PROGRESS },
                }),
          },
          data: {
            status,
            resolved_by: resolvedBy,
            resolved_at: resolvedAt,
            notes,
            ...clearCaseContainment(metadata),
          },
        });
        if (completed.count !== 1) {
          throw new TerminalActionClaimConflictError();
        }
      }

      return completedInInputOrder(transaction, completions);
    })) as VerificationEvent[];
  } catch (error) {
    if (error instanceof TerminalActionClaimConflictError) {
      return null;
    }
    handleError(error, 'completeTerminalActions');
  }
}

export async function completeCaseRoleRelease(
  deps: VerificationEventDependencies,
  id: string,
  attemptId: string,
  resolvedBy: string,
  resolvedAt: Date,
  metadata: VerificationEvent['metadata']
): Promise<VerificationEvent | null> {
  try {
    return (await deps.prisma.$transaction(async (transaction) => {
      const mergedMetadata = await mergeLockedMetadataPatch(transaction, id, metadata);
      const completed = await transaction.verification_events.updateMany({
        where: {
          id,
          status: VerificationStatus.PENDING,
          case_kind: CaseKind.COMPROMISED_ACCOUNT,
          attention_state: CaseAttentionState.PARKED,
          containment_status: CaseContainmentStatus.IN_PROGRESS,
          quarantine_attempt_id: attemptId,
        },
        data: {
          status: VerificationStatus.VERIFIED,
          resolved_by: resolvedBy,
          resolved_at: resolvedAt,
          ...clearCaseContainment(mergedMetadata),
        },
      });
      if (completed.count !== 1) {
        return null;
      }
      return await transaction.verification_events.findUnique({ where: { id } });
    })) as VerificationEvent | null;
  } catch (error) {
    handleError(error, 'completeCaseRoleRelease');
  }
}

export async function completeVerificationRelease(
  deps: VerificationEventDependencies,
  completions: readonly VerificationReleaseCompletion[],
  attemptId: string,
  resolvedBy: string,
  resolvedAt: Date
): Promise<VerificationEvent[] | null> {
  try {
    return (await deps.prisma.$transaction(async (transaction) => {
      for (const completion of completions) {
        const metadata = await mergeLockedMetadataPatch(
          transaction,
          completion.id,
          completion.metadata
        );
        const completed = await transaction.verification_events.updateMany({
          where: {
            id: completion.id,
            status: VerificationStatus.PENDING,
            ...(completion.requiresCaseRoleReleaseClaim
              ? {
                  case_kind: CaseKind.COMPROMISED_ACCOUNT,
                  containment_status: CaseContainmentStatus.IN_PROGRESS,
                  quarantine_attempt_id: attemptId,
                }
              : {
                  containment_status: { not: CaseContainmentStatus.IN_PROGRESS },
                }),
          },
          data: {
            status: VerificationStatus.VERIFIED,
            resolved_by: resolvedBy,
            resolved_at: resolvedAt,
            ...clearCaseContainment(metadata),
          },
        });
        if (completed.count !== 1) {
          throw new VerificationReleaseConflictError();
        }
      }

      return completedInInputOrder(transaction, completions);
    })) as VerificationEvent[];
  } catch (error) {
    if (error instanceof VerificationReleaseConflictError) {
      return null;
    }
    handleError(error, 'completeVerificationRelease');
  }
}

export async function rollbackCaseRoleRelease(
  deps: VerificationEventDependencies,
  id: string,
  attemptId: string
): Promise<VerificationEvent | null> {
  try {
    return (await deps.prisma.$transaction(async (transaction) => {
      const claimedEvent = await transaction.verification_events.findFirst({
        where: {
          id,
          status: VerificationStatus.PENDING,
          case_kind: CaseKind.COMPROMISED_ACCOUNT,
          containment_status: CaseContainmentStatus.IN_PROGRESS,
          quarantine_attempt_id: attemptId,
        },
      });
      if (!claimedEvent) {
        return null;
      }
      const containmentStatus =
        claimedEvent.attention_state === CaseAttentionState.PARKED
          ? CaseContainmentStatus.CONTAINED
          : CaseContainmentStatus.INCOMPLETE;
      const rolledBack = await transaction.verification_events.updateMany({
        where: {
          id,
          status: VerificationStatus.PENDING,
          case_kind: CaseKind.COMPROMISED_ACCOUNT,
          attention_state: claimedEvent.attention_state,
          containment_status: CaseContainmentStatus.IN_PROGRESS,
          quarantine_attempt_id: attemptId,
        },
        data: {
          containment_status: containmentStatus,
          quarantine_attempt_id: null,
          quarantine_lease_renewed_at: null,
          updated_at: new Date(),
        },
      });
      if (rolledBack.count !== 1) {
        return null;
      }
      return await transaction.verification_events.findUnique({ where: { id } });
    })) as VerificationEvent | null;
  } catch (error) {
    handleError(error, 'rollbackCaseRoleRelease');
  }
}
