import { TerminalActionClaimConflictError } from './errors';
import type { ExpectedCaseRevision } from '@drasil/application';
import { RepositoryError } from '../BaseRepository';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../types';
import {
  CASE_ATTENTION_ATTEMPT_PREFIX,
  CASE_TERMINAL_ACTION_ATTEMPT_PREFIX,
} from '../../utils/caseRoleRelease';
import type { VerificationEventDependencies } from './dependencies';
import { handleRepositoryError as handleError } from '../repositoryErrors';

import { claimLease, expiredLease, expiredRoleRelease } from './leases';
import type { Prisma } from '../../db/prisma';

interface ClaimTarget {
  id: string;
  serverId: string;
  userId: string;
  attemptId: string;
}

async function claimPendingCase(
  deps: VerificationEventDependencies,
  target: ClaimTarget,
  eligibility: Prisma.verification_eventsWhereInput,
  operation: 'claimQuarantineAttempt' | 'claimCaseRoleRelease' | 'claimAccountQuarantineAttention'
): Promise<VerificationEvent | null> {
  const { id, serverId, userId, attemptId } = target;
  try {
    return (await deps.prisma.$transaction(async (transaction) => {
      const claimed = await transaction.verification_events.updateMany({
        where: {
          id,
          server_id: serverId,
          user_id: userId,
          status: VerificationStatus.PENDING,
          ...eligibility,
        },
        data: {
          ...(operation === 'claimQuarantineAttempt'
            ? { case_kind: CaseKind.COMPROMISED_ACCOUNT }
            : {}),
          ...claimLease(attemptId),
        },
      });
      if (claimed.count !== 1) {
        return null;
      }
      return await transaction.verification_events.findUnique({ where: { id } });
    })) as VerificationEvent | null;
  } catch (error) {
    handleError(error, operation);
  }
}

export async function claimQuarantineAttempt(
  deps: VerificationEventDependencies,
  id: string,
  serverId: string,
  userId: string,
  attemptId: string,
  staleBefore: Date
): Promise<VerificationEvent | null> {
  return claimPendingCase(
    deps,
    { id, serverId, userId, attemptId },
    {
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      OR: [
        { containment_status: { not: CaseContainmentStatus.IN_PROGRESS } },
        {
          containment_status: CaseContainmentStatus.IN_PROGRESS,
          AND: [
            expiredLease(staleBefore),
            {
              OR: [
                { quarantine_attempt_id: null },
                { NOT: { quarantine_attempt_id: { contains: ':' } } },
              ],
            },
          ],
        },
      ],
    },
    'claimQuarantineAttempt'
  );
}

export async function claimCaseRoleRelease(
  deps: VerificationEventDependencies,
  id: string,
  serverId: string,
  userId: string,
  attemptId: string,
  staleBefore: Date
): Promise<VerificationEvent | null> {
  return claimPendingCase(
    deps,
    { id, serverId, userId, attemptId },
    {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      OR: [
        {
          attention_state: CaseAttentionState.PARKED,
          containment_status: CaseContainmentStatus.CONTAINED,
          quarantine_attempt_id: null,
        },
        {
          attention_state: CaseAttentionState.REVIEW_REQUIRED,
          containment_status: CaseContainmentStatus.INCOMPLETE,
          quarantine_attempt_id: null,
        },
        expiredRoleRelease(staleBefore),
      ],
    },
    'claimCaseRoleRelease'
  );
}

export async function claimAccountQuarantineAttention(
  deps: VerificationEventDependencies,
  id: string,
  serverId: string,
  userId: string,
  attemptId: string
): Promise<VerificationEvent | null> {
  if (!attemptId.startsWith(CASE_ATTENTION_ATTEMPT_PREFIX)) {
    throw new RepositoryError(
      'Account-quarantine attention claims require an attention attempt ID.'
    );
  }
  return claimPendingCase(
    deps,
    { id, serverId, userId, attemptId },
    {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: {
        in: [CaseAttentionState.PARKED, CaseAttentionState.REVIEW_REQUIRED],
      },
      containment_status: {
        in: [CaseContainmentStatus.CONTAINED, CaseContainmentStatus.INCOMPLETE],
      },
      quarantine_attempt_id: null,
    },
    'claimAccountQuarantineAttention'
  );
}

export async function claimTerminalActions(
  deps: VerificationEventDependencies,
  ids: readonly string[],
  serverId: string,
  userId: string,
  attemptId: string,
  reportBanAttempt?: { operationId: string; attemptToken: string },
  expectedCase?: ExpectedCaseRevision
): Promise<VerificationEvent[] | null> {
  if (!attemptId.startsWith(CASE_TERMINAL_ACTION_ATTEMPT_PREFIX) || ids.length === 0) {
    throw new RepositoryError('Terminal-action claims require case IDs and a terminal attempt ID.');
  }
  try {
    return (await deps.prisma.$transaction(async (transaction) => {
      if (reportBanAttempt) {
        const owner = await transaction.$queryRaw<
          Array<{ token: string | null; phase: string | null }>
        >`
            SELECT metadata->>'report_ban_attempt_token' AS token, metadata->>'report_ban_phase' AS phase
            FROM moderation_action_requests WHERE id = ${reportBanAttempt.operationId}::uuid FOR UPDATE`;
        if (owner[0]?.token !== reportBanAttempt.attemptToken || owner[0]?.phase !== 'preparing')
          return null;
      }
      // Reopening preserves the ID. Check the approved revision under the same locks as the claim.
      const locked = await transaction.$queryRaw<Array<{ id: string; case_revision: number }>>`
          SELECT id, case_revision FROM verification_events
          WHERE id::text = ANY(${[...ids].sort()}::text[]) ORDER BY id FOR UPDATE`;
      if (
        expectedCase &&
        !locked.some(
          (row) => row.id === expectedCase.caseId && row.case_revision === expectedCase.revision
        )
      )
        return null;
      const claimed = await transaction.verification_events.updateMany({
        where: {
          id: { in: [...ids] },
          server_id: serverId,
          user_id: userId,
          status: VerificationStatus.PENDING,
          containment_status: { not: CaseContainmentStatus.IN_PROGRESS },
          quarantine_attempt_id: null,
        },
        data: claimLease(attemptId),
      });
      if (claimed.count !== ids.length) {
        throw new TerminalActionClaimConflictError();
      }
      const events = await transaction.verification_events.findMany({
        where: { id: { in: [...ids] } },
      });
      const byId = new Map(events.map((event) => [event.id, event]));
      return ids.map((id) => byId.get(id) as VerificationEvent);
    })) as VerificationEvent[];
  } catch (error) {
    if (error instanceof TerminalActionClaimConflictError) {
      return null;
    }
    handleError(error, 'claimTerminalActions');
  }
}
