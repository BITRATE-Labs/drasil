import {
  type AutomaticModerationResponse,
  hasAutomaticResponseAttention,
  readAutomaticModerationResponse,
} from '@drasil/application';
import { injectable, inject } from 'inversify';
import { Prisma, PrismaClient, admin_action_type, detection_type } from '../db/prisma';
import { DetectionEvent, VerificationStatus } from './types'; // Keep existing domain types
import { TYPES } from '../di/symbols';
import { RepositoryError } from './BaseRepository'; // Keep using RepositoryError
import {
  DETECTION_ACCOUNTING_EXCLUDED_AT_METADATA_KEY,
  DETECTION_ACCOUNTING_EXCLUDED_BY_METADATA_KEY,
  DETECTION_ACCOUNTING_EXCLUDED_METADATA_KEY,
  DETECTION_ACCOUNTING_EXCLUSION_REASON_METADATA_KEY,
  DETECTION_ACCOUNTING_EXCLUSION_SCOPE_METADATA_KEY,
  isDetectionEventExcludedFromAccounting,
} from '../utils/detectionEventAccounting';

/**
 * Interface for Detection Events Repository (Remains the same)
 */
export interface AutomaticResponseCompletion {
  detectionEventId: string;
  serverId: string;
  userId: string;
  expectedResponse: AutomaticModerationResponse;
  actorId: string;
  completedAt: Date;
  caseId?: string;
}

export function mergeAutomaticResponseFailure(
  previous: AutomaticModerationResponse | null,
  incoming: AutomaticModerationResponse
): AutomaticModerationResponse {
  let response = incoming;
  if (
    previous?.action === 'kick' &&
    (incoming.action !== 'kick' || (previous.outcome === 'kicked' && incoming.outcome !== 'kicked'))
  ) {
    response = {
      ...previous,
      caseId: incoming.caseId,
      updatedAt: incoming.updatedAt,
      attention: incoming.attention,
      failures: [
        ...previous.failures,
        ...incoming.failures.filter(
          (failure) => previous.outcome !== 'kicked' || failure.step !== 'kick'
        ),
      ],
    };
  }
  if (previous?.action !== response.action || previous.outcome !== response.outcome)
    return { ...response, attention: 'required' };
  const added = response.failures.filter(
    (failure) =>
      !previous.failures.some((saved) => saved.step === failure.step && saved.code === failure.code)
  );
  return {
    ...response,
    failures: [...previous.failures, ...added],
    attention:
      !added.length && previous.caseId === response.caseId ? previous.attention : 'required',
  };
}

export interface IDetectionEventsRepository {
  create(data: Partial<DetectionEvent>): Promise<DetectionEvent>;
  findByServerAndUser(serverId: string, userId: string): Promise<DetectionEvent[]>;
  findByVerificationEventId(verificationEventId: string): Promise<DetectionEvent[]>;
  findCountedByServerAndUser(serverId: string, userId: string): Promise<DetectionEvent[]>;
  findRecentByServer(serverId: string, limit?: number): Promise<DetectionEvent[]>;
  findUnresolvedObservedNotificationsByServer(serverId: string): Promise<DetectionEvent[]>;
  findByReportIntakeId(reportIntakeId: string): Promise<DetectionEvent | null>;
  recordAdminAction(
    id: string,
    action: 'Verified' | 'Banned' | 'Ignored', // Keep string literal type for now
    adminId: string
  ): Promise<DetectionEvent | null>;
  linkToVerificationEvent(
    detectionEventId: string,
    verificationEventId: string
  ): Promise<DetectionEvent | null>;
  patchMetadata(
    detectionEventId: string,
    patch: Record<string, unknown>,
    expectedResponse?: AutomaticModerationResponse
  ): Promise<DetectionEvent | null>;
  updateMetadata(
    detectionEventId: string,
    metadata: Record<string, unknown>
  ): Promise<DetectionEvent | null>;
  markExcludedFromAccounting(
    detectionEventId: string,
    metadata: Record<string, unknown>
  ): Promise<DetectionEvent | null>;
  clearAccountingExclusion(detectionEventId: string): Promise<DetectionEvent | null>;
  claimObservedAction(
    detectionEventId: string,
    metadata: Record<string, unknown>
  ): Promise<DetectionEvent | null>;
  releaseObservedAction(
    detectionEventId: string,
    actionType: string,
    adminId: string,
    operationId?: string
  ): Promise<DetectionEvent | null>;
  clearObservedAction(
    detectionEventId: string,
    actionTypes: string[]
  ): Promise<DetectionEvent | null>;
  completeAutomaticResponseAttention(
    input: AutomaticResponseCompletion
  ): Promise<DetectionEvent | null>;
  recordAutomaticResponseFailure(
    detectionEventId: string,
    response: AutomaticModerationResponse
  ): Promise<AutomaticModerationResponse | null>;
  cleanupOldEvents(retentionDays: number): Promise<number>;
  findById(id: string): Promise<DetectionEvent | null>; // Add findById for consistency
}

/**
 * Repository for managing detection events using Prisma
 */
@injectable()
export class DetectionEventsRepository implements IDetectionEventsRepository {
  constructor(@inject(TYPES.PrismaClient) private prisma: PrismaClient) {}

  /**
   * Handle errors from Prisma operations
   */
  private handleError(error: unknown, operation: string): never {
    console.error(`Repository error during ${operation}:`, error);

    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      throw new RepositoryError(
        `Database error during ${operation}: ${error.message} (Code: ${error.code})`,
        error
      );
    } else if (error instanceof Error) {
      throw new RepositoryError(`Unexpected error during ${operation}: ${error.message}`, error);
    } else {
      throw new RepositoryError(`Unknown error during ${operation}`, error);
    }
  }

  /**
   * Find a detection event by its ID
   */
  async findById(id: string): Promise<DetectionEvent | null> {
    try {
      const event = await this.prisma.detection_events.findUnique({
        where: { id },
      });
      return event as DetectionEvent | null; // Cast needed if type differs
    } catch (error) {
      this.handleError(error, 'findById');
    }
  }

  /**
   * Create a new detection event
   */
  async create(data: Partial<DetectionEvent>): Promise<DetectionEvent> {
    try {
      if (!data.user_id || !data.detection_type || data.confidence === undefined) {
        throw new Error(
          'user_id, detection_type, and confidence are required to create a detection event'
        );
      }

      const eventData: Prisma.detection_eventsCreateInput = {
        // Use Prisma relations for server and user if IDs are UUIDs, otherwise use direct IDs
        servers: data.server_id ? { connect: { guild_id: data.server_id } } : undefined,
        users: data.user_id ? { connect: { discord_id: data.user_id } } : undefined,
        detection_type: data.detection_type as detection_type, // Cast to Prisma enum
        confidence: data.confidence,
        reasons: data.reasons ?? [],
        message_id: data.message_id,
        channel_id: data.channel_id,
        thread_id: data.thread_id,
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- metadata can be undefined
        metadata: (data.metadata as Prisma.InputJsonValue) ?? Prisma.JsonNull,
        // detected_at is handled by default
      };

      const created = await this.prisma.detection_events.create({
        data: eventData,
      });

      return created as DetectionEvent; // Cast needed if type differs
    } catch (error) {
      this.handleError(error, 'create');
    }
  }

  /**
   * Find detection events for a specific user in a server
   */
  async findByServerAndUser(serverId: string, userId: string): Promise<DetectionEvent[]> {
    try {
      const events = await this.prisma.detection_events.findMany({
        where: {
          server_id: serverId,
          user_id: userId,
        },
        include: {
          admin_actions: {
            where: {
              action_type: {
                in: [admin_action_type.false_positive, admin_action_type.undo_observed_action],
              },
            },
            orderBy: { action_at: 'desc' },
          },
        },
        orderBy: {
          detected_at: 'desc',
        },
      });
      // findMany always returns an array, which is truthy. The `|| []` is unnecessary.
      return events as DetectionEvent[];
    } catch (error) {
      this.handleError(error, 'findByServerAndUser');
    }
  }

  public async findByVerificationEventId(verificationEventId: string): Promise<DetectionEvent[]> {
    try {
      const events = await this.prisma.detection_events.findMany({
        where: { latest_verification_event_id: verificationEventId },
        orderBy: { detected_at: 'asc' },
      });
      return events as DetectionEvent[];
    } catch (error) {
      this.handleError(error, 'findByVerificationEventId');
    }
  }

  /**
   * Find detection events that still count toward future suspicion/accounting.
   * Full audit history remains available through findByServerAndUser.
   */
  async findCountedByServerAndUser(serverId: string, userId: string): Promise<DetectionEvent[]> {
    try {
      const events = await this.findByServerAndUser(serverId, userId);
      return events.filter(
        (event) => !isDetectionEventExcludedFromAccounting(event)
      ) as DetectionEvent[];
    } catch (error) {
      this.handleError(error, 'findCountedByServerAndUser');
    }
  }

  /**
   * Find recent detection events for a server
   */
  async findRecentByServer(serverId: string, limit: number = 50): Promise<DetectionEvent[]> {
    try {
      const events = await this.prisma.detection_events.findMany({
        where: { server_id: serverId },
        orderBy: { detected_at: 'desc' },
        take: limit,
      });
      // findMany always returns an array, which is truthy. The `|| []` is unnecessary.
      return events as DetectionEvent[];
    } catch (error) {
      this.handleError(error, 'findRecentByServer');
    }
  }

  async findUnresolvedObservedNotificationsByServer(serverId: string): Promise<DetectionEvent[]> {
    try {
      const events = await this.prisma.$queryRaw<DetectionEvent[]>`
        SELECT *
        FROM detection_events
        WHERE server_id = ${serverId}
          AND ((COALESCE(metadata, '{}'::jsonb) ? 'observed_notification_message_id'
          AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'observed_action'))
          OR COALESCE(metadata, '{}'::jsonb) ? 'automatic_moderation_response')
        ORDER BY detected_at ASC
      `;
      return events.filter((event) => {
        const response = readAutomaticModerationResponse(event.metadata);
        return response
          ? hasAutomaticResponseAttention(event.metadata)
          : Boolean(
              event.metadata &&
              'observed_notification_message_id' in event.metadata &&
              !('observed_action' in event.metadata)
            );
      });
    } catch (error) {
      this.handleError(error, 'findUnresolvedObservedNotificationsByServer');
    }
  }

  async findByReportIntakeId(reportIntakeId: string): Promise<DetectionEvent | null> {
    try {
      const event = await this.prisma.detection_events.findFirst({
        where: {
          metadata: {
            path: ['reportIntakeId'],
            equals: reportIntakeId,
          },
        },
        orderBy: { detected_at: 'desc' },
      });
      return event as DetectionEvent | null;
    } catch (error) {
      this.handleError(error, 'findByReportIntakeId');
    }
  }

  /**
   * Record an admin action on a detection event
   */
  async recordAdminAction(
    id: string,
    action: 'Verified' | 'Banned' | 'Ignored',
    adminId: string
  ): Promise<DetectionEvent | null> {
    try {
      const updatedEvent = await this.prisma.detection_events.update({
        where: { id },
        data: {
          admin_action: action,
          admin_action_by: adminId,
          admin_action_at: new Date(),
        },
      });
      return updatedEvent as DetectionEvent | null; // Cast needed if type differs
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        console.warn(`Attempted to record admin action on non-existent detection event: ${id}`);
        return null;
      }
      this.handleError(error, 'recordAdminAction');
    }
  }

  /**
   * Link a detection event to the case it most recently updated.
   */
  async linkToVerificationEvent(
    detectionEventId: string,
    verificationEventId: string
  ): Promise<DetectionEvent | null> {
    try {
      return (await this.prisma.$transaction(async (transaction) => {
        const lockedCases = await transaction.$queryRaw<
          Array<{ id: string; status: VerificationStatus }>
        >`
          SELECT id::text, status::text AS status
          FROM verification_events
          WHERE id = ${verificationEventId}::uuid
          FOR UPDATE
        `;
        if (lockedCases[0]?.status !== VerificationStatus.PENDING) {
          return null;
        }
        const changed = await transaction.detection_events.updateMany({
          where: {
            id: detectionEventId,
            OR: [
              { latest_verification_event_id: null },
              { latest_verification_event_id: { not: verificationEventId } },
            ],
          },
          data: { latest_verification_event_id: verificationEventId },
        });
        if (changed.count === 1) {
          // Creating the case establishes its primary detection. Only a fresh
          // secondary link should interrupt a scheduled review or advance evidence.
          await transaction.$executeRaw`
            UPDATE verification_events
            SET case_revision=case_revision+1,
                metadata=(CASE WHEN jsonb_typeof(metadata)='object' THEN metadata ELSE '{}'::jsonb END)
                  || jsonb_build_object('review_activity',jsonb_build_object(
                    'kind','evidence','at',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
            WHERE id=${verificationEventId}::uuid AND detection_event_id IS DISTINCT FROM ${detectionEventId}::uuid
          `;
        }
        return await transaction.detection_events.findUnique({
          where: { id: detectionEventId },
        });
      })) as DetectionEvent | null;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        console.warn(`Attempted to link non-existent detection event: ${detectionEventId}`);
        return null;
      }
      this.handleError(error, 'linkToVerificationEvent');
    }
  }

  async updateMetadata(
    detectionEventId: string,
    metadata: Record<string, unknown>
  ): Promise<DetectionEvent | null> {
    try {
      const updatedEvent = await this.prisma.detection_events.update({
        where: { id: detectionEventId },
        data: { metadata: metadata as Prisma.InputJsonValue },
      });
      return updatedEvent as DetectionEvent | null;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        console.warn(
          `Attempted to update metadata for non-existent detection event: ${detectionEventId}`
        );
        return null;
      }
      this.handleError(error, 'updateMetadata');
    }
  }

  async patchMetadata(
    detectionEventId: string,
    patch: Record<string, unknown>,
    expectedResponse?: AutomaticModerationResponse
  ): Promise<DetectionEvent | null> {
    const expected = expectedResponse ? JSON.stringify(expectedResponse) : null;
    const rows = await this.prisma.$queryRaw<DetectionEvent[]>`
      update detection_events set metadata = coalesce(metadata, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb
      where id = ${detectionEventId}::uuid
        and (${expected}::jsonb IS NULL OR metadata->'automatic_moderation_response' = ${expected}::jsonb)
      returning *`;
    return rows[0] ?? null;
  }

  async markExcludedFromAccounting(
    detectionEventId: string,
    metadata: Record<string, unknown>
  ): Promise<DetectionEvent | null> {
    try {
      const rows = await this.prisma.$queryRaw<DetectionEvent[]>`
        UPDATE detection_events
        SET metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify(metadata)}::jsonb
        WHERE id = ${detectionEventId}::uuid
        RETURNING *
      `;
      return rows[0] ?? null;
    } catch (error) {
      this.handleError(error, 'markExcludedFromAccounting');
    }
  }

  async clearAccountingExclusion(detectionEventId: string): Promise<DetectionEvent | null> {
    try {
      const rows = await this.prisma.$queryRaw<DetectionEvent[]>`
        UPDATE detection_events
        SET metadata = CASE
          WHEN COALESCE(metadata, '{}'::jsonb)->>'observed_action' = 'false_positive'
          THEN COALESCE(metadata, '{}'::jsonb)
            - 'observed_action'
            - 'observed_action_by'
            - 'observed_action_at'
            - ${DETECTION_ACCOUNTING_EXCLUDED_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUSION_SCOPE_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUDED_BY_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUDED_AT_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUSION_REASON_METADATA_KEY}
          ELSE COALESCE(metadata, '{}'::jsonb)
            - ${DETECTION_ACCOUNTING_EXCLUDED_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUSION_SCOPE_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUDED_BY_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUDED_AT_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUSION_REASON_METADATA_KEY}
        END
        WHERE id = ${detectionEventId}::uuid
        RETURNING *
      `;
      return rows[0] ?? null;
    } catch (error) {
      this.handleError(error, 'clearAccountingExclusion');
    }
  }

  async recordAutomaticResponseFailure(
    detectionEventId: string,
    incoming: AutomaticModerationResponse
  ): Promise<AutomaticModerationResponse | null> {
    return this.prisma.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<
        DetectionEvent[]
      >`SELECT * FROM detection_events WHERE id=${detectionEventId}::uuid FOR UPDATE`;
      const event = rows.at(0);
      if (!event) return null;
      const response = mergeAutomaticResponseFailure(
        readAutomaticModerationResponse(event.metadata),
        incoming
      );
      if (response.attention === 'resolved') return response;
      const saved = await transaction.$queryRaw<DetectionEvent[]>`
        UPDATE detection_events SET metadata=COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ automatic_moderation_response: response })}::jsonb
        WHERE id=${detectionEventId}::uuid RETURNING *`;
      return saved.at(0) ? response : null;
    });
  }

  async completeAutomaticResponseAttention(
    input: AutomaticResponseCompletion
  ): Promise<DetectionEvent | null> {
    const { expectedResponse } = input;
    if (expectedResponse.caseId || expectedResponse.attention === 'resolved') return null;
    const response = {
      ...expectedResponse,
      attention: input.caseId ? expectedResponse.attention : 'resolved',
      caseId: input.caseId ?? null,
      updatedAt: input.completedAt.toISOString(),
    };
    const patch = input.caseId
      ? { automatic_moderation_response: response }
      : {
          automatic_moderation_response: response,
          automatic_response_resolved_by: input.actorId,
          automatic_response_resolved_at: input.completedAt.toISOString(),
        };
    try {
      // The conditional update serializes with acknowledgement without overwriting renewed failures or ownership.
      const rows = await this.prisma.$queryRaw<DetectionEvent[]>`
        UPDATE detection_events SET metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb
        WHERE id = ${input.detectionEventId}::uuid AND server_id = ${input.serverId} AND user_id = ${input.userId}
          AND metadata->'automatic_moderation_response'->>'attention' IN ('required', 'acknowledged')
          AND ((metadata->'automatic_moderation_response') - 'attention') = (${JSON.stringify(expectedResponse)}::jsonb - 'attention')
          AND (${input.caseId ?? null}::text IS NULL OR EXISTS (
            SELECT 1 FROM verification_events v WHERE v.id::text = ${input.caseId ?? null}
              AND v.server_id = ${input.serverId} AND v.user_id = ${input.userId}
              AND v.status = 'pending' AND v.attention_state <> 'parked'))
        RETURNING *`;
      return rows[0] ?? null;
    } catch (error) {
      this.handleError(error, 'completeAutomaticResponseAttention');
    }
  }

  async claimObservedAction(
    detectionEventId: string,
    metadata: Record<string, unknown>
  ): Promise<DetectionEvent | null> {
    try {
      const openingCase = metadata.observed_action === 'open_case';
      const claim = async (
        transaction: Prisma.TransactionClient
      ): Promise<DetectionEvent | null> => {
        const rows = await transaction.$queryRaw<DetectionEvent[]>`
          UPDATE detection_events d
          SET metadata = COALESCE(d.metadata, '{}'::jsonb) || ${JSON.stringify(metadata)}::jsonb
          WHERE d.id = ${detectionEventId}::uuid
            AND NOT (COALESCE(d.metadata, '{}'::jsonb) ? 'observed_action')
            AND COALESCE(d.metadata->'automatic_moderation_response'->>'attention', '') <> 'resolved'
            AND COALESCE(d.metadata->'automatic_moderation_response'->>'caseId', '') = ''
            AND (NOT ${openingCase} OR NOT EXISTS (
              SELECT 1 FROM report_intakes r WHERE r.id::text = d.metadata->>'reportIntakeId'
                AND coalesce(r.metadata->>'report_ban_operation_id', '') <> ''
            ))
          RETURNING d.*
        `;
        return rows[0] ?? null;
      };
      const operationId = metadata.report_ban_operation_id;
      if (metadata.observed_action === 'ban' && typeof operationId === 'string') {
        return await this.prisma.$transaction(async (transaction) => {
          const owner = await transaction.$queryRaw<
            Array<{ token: string | null; phase: string | null }>
          >`
            SELECT metadata->>'report_ban_attempt_token' AS token, metadata->>'report_ban_phase' AS phase
            FROM moderation_action_requests WHERE id::text = ${operationId} FOR UPDATE`;
          if (
            !owner.length ||
            owner[0].token !== metadata.report_ban_attempt_token ||
            owner[0].phase !== 'preparing'
          )
            return null;
          return claim(transaction);
        });
      }
      if (!openingCase) return await claim(this.prisma);
      return await this.prisma.$transaction(async (transaction) => {
        // Serialize with claimBan, then read its committed marker in the next statement.
        await transaction.$queryRaw`
          SELECT r.id FROM report_intakes r JOIN detection_events d
            ON r.id::text = d.metadata->>'reportIntakeId'
          WHERE d.id = ${detectionEventId}::uuid FOR UPDATE OF r
        `;
        return claim(transaction);
      });
    } catch (error) {
      this.handleError(error, 'claimObservedAction');
    }
  }

  async releaseObservedAction(
    detectionEventId: string,
    actionType: string,
    adminId: string,
    operationId?: string
  ): Promise<DetectionEvent | null> {
    try {
      const rows = await this.prisma.$queryRaw<DetectionEvent[]>`
        UPDATE detection_events
        SET metadata = CASE
          WHEN ${actionType} = 'false_positive' THEN COALESCE(metadata, '{}'::jsonb)
            - 'observed_action'
            - 'observed_action_by'
            - 'observed_action_at'
            - 'observed_ban_reconciliation_pending'
            - 'report_ban_operation_id'
            - ${DETECTION_ACCOUNTING_EXCLUDED_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUSION_SCOPE_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUDED_BY_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUDED_AT_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUSION_REASON_METADATA_KEY}
          ELSE COALESCE(metadata, '{}'::jsonb)
            - 'observed_action'
            - 'observed_action_by'
            - 'observed_action_at'
            - 'observed_ban_reconciliation_pending'
            - 'report_ban_operation_id'
        END
        WHERE id = ${detectionEventId}::uuid
          AND COALESCE(metadata, '{}'::jsonb)->>'observed_action' = ${actionType}
          AND COALESCE(metadata, '{}'::jsonb)->>'observed_action_by' = ${adminId}
          AND (${operationId ?? null}::text is null OR metadata->>'report_ban_operation_id' = ${operationId ?? null}::text)
        RETURNING *
      `;
      return rows[0] ?? null;
    } catch (error) {
      this.handleError(error, 'releaseObservedAction');
    }
  }

  async clearObservedAction(
    detectionEventId: string,
    actionTypes: string[]
  ): Promise<DetectionEvent | null> {
    try {
      const rows = await this.prisma.$queryRaw<DetectionEvent[]>`
        UPDATE detection_events
        SET metadata = CASE
          WHEN COALESCE(metadata, '{}'::jsonb)->>'observed_action' = 'false_positive'
          THEN COALESCE(metadata, '{}'::jsonb)
            - 'observed_action'
            - 'observed_action_by'
            - 'observed_action_at'
            - ${DETECTION_ACCOUNTING_EXCLUDED_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUSION_SCOPE_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUDED_BY_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUDED_AT_METADATA_KEY}
            - ${DETECTION_ACCOUNTING_EXCLUSION_REASON_METADATA_KEY}
          ELSE COALESCE(metadata, '{}'::jsonb)
            - 'observed_action'
            - 'observed_action_by'
            - 'observed_action_at'
        END
        WHERE id = ${detectionEventId}::uuid
          AND COALESCE(metadata, '{}'::jsonb)->>'observed_action' IN (${Prisma.join(actionTypes)})
        RETURNING *
      `;
      return rows[0] ?? null;
    } catch (error) {
      this.handleError(error, 'clearObservedAction');
    }
  }

  /**
   * Clean up old detection events based on retention policy
   */
  async cleanupOldEvents(retentionDays: number): Promise<number> {
    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

      const result = await this.prisma.detection_events.deleteMany({
        where: {
          detected_at: {
            lt: cutoffDate,
          },
        },
      });

      return result.count;
    } catch (error) {
      this.handleError(error, 'cleanupOldEvents');
    }
  }
}
