import type { Prisma } from '../../db/prisma';
import { CaseAttentionState, CaseContainmentStatus } from '../types';
import {
  CASE_ROLE_RELEASE_ATTEMPT_PREFIX,
  CASE_ROLE_RELEASE_RECONCILIATION_ATTEMPT_PREFIX,
} from '../../utils/caseRoleRelease';

export function expiredLease(staleBefore: Date): Prisma.verification_eventsWhereInput {
  return {
    OR: [
      { quarantine_lease_renewed_at: null },
      { quarantine_lease_renewed_at: { lte: staleBefore } },
    ],
  };
}

export function expiredRoleRelease(staleBefore: Date): Prisma.verification_eventsWhereInput {
  return {
    attention_state: {
      in: [CaseAttentionState.PARKED, CaseAttentionState.REVIEW_REQUIRED],
    },
    containment_status: CaseContainmentStatus.IN_PROGRESS,
    AND: [
      {
        OR: [
          { quarantine_attempt_id: { startsWith: CASE_ROLE_RELEASE_ATTEMPT_PREFIX } },
          {
            quarantine_attempt_id: {
              startsWith: CASE_ROLE_RELEASE_RECONCILIATION_ATTEMPT_PREFIX,
            },
          },
        ],
      },
      expiredLease(staleBefore),
    ],
  };
}

export function claimLease(attemptId: string): Prisma.verification_eventsUpdateManyMutationInput {
  return {
    containment_status: CaseContainmentStatus.IN_PROGRESS,
    quarantine_attempt_id: attemptId,
    quarantine_lease_renewed_at: new Date(),
    updated_at: new Date(),
  };
}
