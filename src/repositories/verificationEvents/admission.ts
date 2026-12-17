import { VerificationCaseAdmissionSupersededError } from './errors';
import {
  parseReportBanOwnershipFence,
  parseReportBanAdmissionFence,
} from '../../utils/reportBanState';
import { Prisma, verification_status } from '../../db/prisma';
import { RepositoryError } from '../BaseRepository';
import { VerificationEvent, VerificationStatus } from '../types';
import type { VerificationEventDependencies } from './dependencies';

import { handleRepositoryError as handleError } from '../repositoryErrors';

export function activeReportBanMayOwnCase(
  persistedMetadata: Prisma.JsonObject,
  event: VerificationEvent
): boolean {
  const metadata = parseReportBanOwnershipFence(persistedMetadata);
  if (!metadata.report_ban_phase || metadata.report_ban_phase === 'preparing') return false;
  const snapshot = ((event.metadata ?? {}) as Prisma.JsonObject).user_snapshot as
    Prisma.JsonObject | undefined;
  const operationJoin = metadata.report_ban_membership_joined_at;
  const caseJoin = snapshot?.joined_at;
  if (
    typeof operationJoin === 'string' &&
    typeof caseJoin === 'string' &&
    Number.isFinite(Date.parse(operationJoin)) &&
    Number.isFinite(Date.parse(caseJoin)) &&
    Date.parse(operationJoin) !== Date.parse(caseJoin)
  )
    return false;
  const confirmedAt = metadata.report_ban_confirmed_at;
  return !(typeof confirmedAt === 'string' && event.created_at > new Date(confirmedAt));
}

export async function createFromDetection(
  deps: VerificationEventDependencies,
  detectionEventId: string | null,
  serverId: string,
  userId: string,
  status: VerificationStatus,
  metadata?: VerificationEvent['metadata']
): Promise<VerificationEvent> {
  const admissionAt = new Date();
  try {
    if (!serverId || !userId) {
      throw new RepositoryError('serverId and userId are required to create a verification event');
    }

    const created = await deps.prisma.$transaction(async (transaction) => {
      // Request locks precede the target fence and case insert. Adoption uses the same order.
      if (status === VerificationStatus.PENDING) {
        await transaction.$queryRaw`
            SELECT id FROM moderation_action_requests
            WHERE server_id = ${serverId} AND target_user_id = ${userId}
              AND action_type = 'ban_observed_detection'
            ORDER BY id FOR UPDATE`;
        await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['report-ban-case-admission', serverId, userId])}, 0))`;
        // A request can appear after the first read and finish before we acquire the fence.
        // Read its committed confirmation without reversing the request-before-target lock order.
        const requests = await transaction.$queryRaw<{ metadata: Prisma.JsonObject | null }[]>`
            SELECT metadata FROM moderation_action_requests
            WHERE server_id = ${serverId} AND target_user_id = ${userId}
              AND action_type = 'ban_observed_detection'`;
        const joinedAt = (metadata as Prisma.JsonObject | null)?.user_snapshot as
          Prisma.JsonObject | undefined;
        for (const request of requests) {
          const state = parseReportBanAdmissionFence(request.metadata);
          const confirmed = state.report_ban_confirmed_at;
          const expectedJoin = state.report_ban_membership_joined_at;
          if (
            typeof confirmed === 'string' &&
            admissionAt <= new Date(confirmed) &&
            typeof expectedJoin === 'string' &&
            typeof joinedAt?.joined_at === 'string' &&
            Number.isFinite(Date.parse(expectedJoin)) &&
            Date.parse(expectedJoin) === Date.parse(joinedAt.joined_at)
          )
            throw new VerificationCaseAdmissionSupersededError(
              'Confirmed ban superseded this case admission.'
            );
        }
      }
      const newEventData: Prisma.verification_eventsCreateInput = {
        servers: { connect: { guild_id: serverId } },
        users: { connect: { discord_id: userId } },
        detection_events_verification_events_detection_event_idTodetection_events: detectionEventId
          ? { connect: { id: detectionEventId } }
          : undefined,
        status: status as verification_status, // Cast to Prisma enum
        metadata: metadata ?? Prisma.JsonNull,
        created_at: admissionAt,
      };

      return await transaction.verification_events.create({ data: newEventData });
    });

    // Update the related detection event if applicable
    // If prisma.create fails, it throws an error caught by the outer try/catch.
    // If it succeeds, 'created' is guaranteed to be truthy.
    if (detectionEventId) {
      try {
        await deps.prisma.detection_events.update({
          where: { id: detectionEventId },
          data: { latest_verification_event_id: created.id },
        });
      } catch (updateError) {
        // Log error but don't fail the verification creation
        console.error(
          `Failed to link verification event ${created.id} to detection event ${detectionEventId}:`,
          updateError
        );
      }
    }

    return created as VerificationEvent;
  } catch (error) {
    if (error instanceof VerificationCaseAdmissionSupersededError) throw error;
    handleError(error, 'createFromDetection');
  }
}
