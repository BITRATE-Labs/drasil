import { expiredLease, expiredRoleRelease } from './leases';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../types';
import {
  CAPTCHA_PRESENTATION_ATTEMPT_PREFIX,
  CASE_ROLE_RELEASE_ATTEMPT_PREFIX,
  CASE_ROLE_RELEASE_RECONCILIATION_ATTEMPT_PREFIX,
  REPORT_BAN_TERMINAL_ATTEMPT_PREFIX,
} from '../../utils/caseRoleRelease';
import type { VerificationEventDependencies } from './dependencies';
import { handleRepositoryError as handleError } from '../repositoryErrors';

const reviewCheck = {
  captcha_challenges: {
    select: {
      id: true,
      generation: true,
      status: true,
      request_source: true,
      pass_effect: true,
      delivered_at: true,
      delivery_error_code: true,
    },
  },
} as const;

export async function findById(
  deps: VerificationEventDependencies,
  id: string,
  options?: { includeReviewCheck: true }
): Promise<VerificationEvent | null> {
  try {
    const event = await deps.prisma.verification_events.findUnique({
      where: { id },
      ...(options?.includeReviewCheck ? { include: reviewCheck } : {}),
    });
    return event as VerificationEvent | null; // Cast needed if type differs
  } catch (error) {
    handleError(error, 'findById');
  }
}

export async function findByThreadId(
  deps: VerificationEventDependencies,
  threadId: string
): Promise<VerificationEvent | null> {
  try {
    const event = await deps.prisma.verification_events.findFirst({
      where: {
        thread_id: threadId,
        status: VerificationStatus.PENDING,
      },
      orderBy: { created_at: 'desc' },
    });
    return event as VerificationEvent | null;
  } catch (error) {
    handleError(error, 'findByThreadId');
  }
}

export async function findByUserAndServer(
  deps: VerificationEventDependencies,
  userId: string,
  serverId: string,
  options: { limit?: number; offset?: number } = {}
): Promise<VerificationEvent[]> {
  try {
    const events = await deps.prisma.verification_events.findMany({
      where: {
        user_id: userId,
        server_id: serverId,
      },
      orderBy: { created_at: 'desc' },
      take: options.limit,
      skip: options.offset,
    });
    // findMany always returns an array, which is truthy. The `|| []` is unnecessary.
    return events as VerificationEvent[];
  } catch (error) {
    handleError(error, 'findByUserAndServer');
  }
}

export async function findActiveByUserAndServer(
  deps: VerificationEventDependencies,
  userId: string,
  serverId: string
): Promise<VerificationEvent | null> {
  try {
    const event = await deps.prisma.verification_events.findFirst({
      where: {
        user_id: userId,
        server_id: serverId,
        status: VerificationStatus.PENDING, // Use local enum
      },
      orderBy: { created_at: 'desc' },
    });
    return event as VerificationEvent | null; // Cast needed if type differs
  } catch (error) {
    handleError(error, 'findActiveByUserAndServer');
  }
}

export async function findByDetectionEvent(
  deps: VerificationEventDependencies,
  detectionEventId: string
): Promise<VerificationEvent[]> {
  try {
    const events = await deps.prisma.verification_events.findMany({
      where: { detection_event_id: detectionEventId },
      orderBy: { created_at: 'desc' },
    });
    // findMany always returns an array, which is truthy. The `|| []` is unnecessary.
    return events as VerificationEvent[];
  } catch (error) {
    handleError(error, 'findByDetectionEvent');
  }
}

export async function findPendingByServer(
  deps: VerificationEventDependencies,
  serverId: string
): Promise<VerificationEvent[]> {
  try {
    const events = await deps.prisma.verification_events.findMany({
      where: {
        server_id: serverId,
        status: VerificationStatus.PENDING,
      },
      orderBy: { updated_at: 'asc' },
    });
    return events as VerificationEvent[];
  } catch (error) {
    handleError(error, 'findPendingByServer');
  }
}

export async function scheduleCaseReview(
  deps: VerificationEventDependencies,
  expected: VerificationEvent,
  ownerId: string,
  reviewAfter: Date
): Promise<VerificationEvent | null> {
  try {
    // Compare the displayed snapshot, including repairs which can change metadata without
    // touching updated_at. Neither the member's clock nor a live challenge revision moves.
    const rows = await deps.prisma.$queryRaw<VerificationEvent[]>`
        UPDATE verification_events
        SET review_after = ${reviewAfter},
            metadata = CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END
              || jsonb_build_object('review_owner_id', ${ownerId}::text, 'review_activity', NULL)
        WHERE id = ${expected.id}::uuid AND server_id = ${expected.server_id} AND user_id = ${expected.user_id}
          AND status = 'pending' AND resolved_at IS NULL AND attention_state = 'review_required'
          AND case_kind = 'standard' AND containment_status = 'not_applicable'
          AND quarantine_attempt_id IS NULL AND review_after IS NULL
          AND metadata->>'review_owner_id' IS NULL
          AND metadata->>'active_moderation_operation' IS NULL
          AND metadata->>'membership_state' IS DISTINCT FROM 'left_or_removed'
          AND case_revision = ${expected.case_revision}
          AND date_trunc('milliseconds', updated_at) = ${expected.updated_at}
          AND thread_id IS NOT DISTINCT FROM ${expected.thread_id}
          AND coalesce(metadata,'null'::jsonb) = ${JSON.stringify(expected.metadata)}::jsonb
        RETURNING *
      `;
    return rows[0] ?? null;
  } catch (error) {
    handleError(error, 'scheduleCaseReview');
  }
}

export async function findReviewablePendingByServer(
  deps: VerificationEventDependencies,
  serverId: string
): Promise<VerificationEvent[]> {
  try {
    const events = await deps.prisma.verification_events.findMany({
      where: {
        server_id: serverId,
        status: VerificationStatus.PENDING,
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
      },
      include: reviewCheck,
      orderBy: { updated_at: 'asc' },
    });
    return events as VerificationEvent[];
  } catch (error) {
    handleError(error, 'findReviewablePendingByServer');
  }
}

export async function findParkedByServer(
  deps: VerificationEventDependencies,
  serverId: string
): Promise<VerificationEvent[]> {
  try {
    const events = await deps.prisma.verification_events.findMany({
      where: {
        server_id: serverId,
        status: VerificationStatus.PENDING,
        attention_state: CaseAttentionState.PARKED,
      },
      orderBy: { parked_at: 'desc' },
    });
    return events as VerificationEvent[];
  } catch (error) {
    handleError(error, 'findParkedByServer');
  }
}

export async function findExpiredCaseRoleReleases(
  deps: VerificationEventDependencies,
  staleBefore: Date
): Promise<VerificationEvent[]> {
  try {
    return (await deps.prisma.verification_events.findMany({
      where: {
        status: VerificationStatus.PENDING,
        case_kind: CaseKind.COMPROMISED_ACCOUNT,
        ...expiredRoleRelease(staleBefore),
      },
      orderBy: { updated_at: 'asc' },
    })) as VerificationEvent[];
  } catch (error) {
    handleError(error, 'findExpiredCaseRoleReleases');
  }
}

export async function findExpiredQuarantineAttempts(
  deps: VerificationEventDependencies,
  staleBefore: Date
): Promise<VerificationEvent[]> {
  try {
    return (await deps.prisma.verification_events.findMany({
      where: {
        status: VerificationStatus.PENDING,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: { not: null },
        NOT: { quarantine_attempt_id: { startsWith: REPORT_BAN_TERMINAL_ATTEMPT_PREFIX } },
        AND: [
          expiredLease(staleBefore),
          {
            OR: [
              {
                quarantine_attempt_id: {
                  startsWith: CAPTCHA_PRESENTATION_ATTEMPT_PREFIX,
                },
              },
              {
                case_kind: CaseKind.COMPROMISED_ACCOUNT,
                NOT: [
                  { quarantine_attempt_id: { startsWith: CASE_ROLE_RELEASE_ATTEMPT_PREFIX } },
                  {
                    quarantine_attempt_id: {
                      startsWith: CASE_ROLE_RELEASE_RECONCILIATION_ATTEMPT_PREFIX,
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
      orderBy: { updated_at: 'asc' },
    })) as VerificationEvent[];
  } catch (error) {
    handleError(error, 'findExpiredQuarantineAttempts');
  }
}

export async function findResolvedWithThreadsByServer(
  deps: VerificationEventDependencies,
  serverId: string,
  options: { days?: number | null; limit?: number | null; userId?: string | null } = {}
): Promise<VerificationEvent[]> {
  try {
    const days = Math.max(1, Math.min(options.days ?? 30, 365));
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const events = await deps.prisma.verification_events.findMany({
      where: {
        server_id: serverId,
        ...(options.userId ? { user_id: options.userId } : {}),
        status: {
          in: [
            VerificationStatus.VERIFIED,
            VerificationStatus.BANNED,
            VerificationStatus.KICKED,
            VerificationStatus.CLOSED_NO_ACTION,
          ],
        },
        updated_at: { gte: since },
        OR: [{ thread_id: { not: null } }, { private_evidence_thread_id: { not: null } }],
      },
      orderBy: { updated_at: 'desc' },
      take: limit,
    });
    return events as VerificationEvent[];
  } catch (error) {
    handleError(error, 'findResolvedWithThreadsByServer');
  }
}

export async function getVerificationHistory(
  deps: VerificationEventDependencies,
  userId: string,
  serverId: string
): Promise<VerificationEvent[]> {
  // Re-implement using findByUserAndServer
  return deps.actions.findByUserAndServer(userId, serverId, { limit: 100 });
}
