import {
  hasAutomaticResponseAttention,
  readAutomaticModerationResponse,
} from '@drasil/application';
import { isDeepStrictEqual } from 'util';
import {
  mergeAutomaticResponseFailure,
  type IDetectionEventsRepository,
} from '../../repositories/DetectionEventsRepository';
import { DetectionEvent } from '../../repositories/types';
import {
  DETECTION_ACCOUNTING_EXCLUDED_AT_METADATA_KEY,
  DETECTION_ACCOUNTING_EXCLUDED_BY_METADATA_KEY,
  DETECTION_ACCOUNTING_EXCLUDED_METADATA_KEY,
  DETECTION_ACCOUNTING_EXCLUSION_REASON_METADATA_KEY,
  DETECTION_ACCOUNTING_EXCLUSION_SCOPE_METADATA_KEY,
  isDetectionEventExcludedFromAccounting,
} from '../../utils/detectionEventAccounting';
import { toTimestamp } from './eventTimestamp';

function clearExclusionFields(metadata: Record<string, unknown>): void {
  delete metadata[DETECTION_ACCOUNTING_EXCLUDED_METADATA_KEY];
  delete metadata[DETECTION_ACCOUNTING_EXCLUSION_SCOPE_METADATA_KEY];
  delete metadata[DETECTION_ACCOUNTING_EXCLUDED_BY_METADATA_KEY];
  delete metadata[DETECTION_ACCOUNTING_EXCLUDED_AT_METADATA_KEY];
  delete metadata[DETECTION_ACCOUNTING_EXCLUSION_REASON_METADATA_KEY];
}

function clearObservedFields(metadata: Record<string, unknown>): void {
  delete metadata.observed_action;
  delete metadata.observed_action_by;
  delete metadata.observed_action_at;
}

export class InMemoryDetectionEventsRepository implements IDetectionEventsRepository {
  private events: DetectionEvent[] = [];
  private idCounter = 0;

  private nextId(): string {
    this.idCounter += 1;
    return `det-${this.idCounter}`;
  }

  async patchMetadata(
    id: string,
    patch: Record<string, unknown>,
    expectedResponse?: import('@drasil/application').AutomaticModerationResponse
  ): Promise<DetectionEvent | null> {
    const event = await this.findById(id);
    if (
      expectedResponse &&
      !isDeepStrictEqual(readAutomaticModerationResponse(event?.metadata), expectedResponse)
    )
      return null;
    return event ? this.updateMetadata(id, { ...event.metadata, ...patch }) : null;
  }

  async create(data: Partial<DetectionEvent>): Promise<DetectionEvent> {
    if (!data.user_id || !data.detection_type || data.confidence === undefined) {
      throw new Error(
        'user_id, detection_type, and confidence are required to create a detection event'
      );
    }

    const event: DetectionEvent = {
      id: this.nextId(),
      server_id: data.server_id ?? null,
      user_id: data.user_id,
      detection_type: data.detection_type,
      confidence: data.confidence,
      reasons: data.reasons ?? [],
      detected_at: data.detected_at ?? new Date(),
      thread_id: data.thread_id ?? null,
      message_id: data.message_id ?? null,
      channel_id: data.channel_id ?? null,
      latest_verification_event_id: data.latest_verification_event_id ?? null,
      metadata: data.metadata ?? {},
    };

    this.events.push(event);
    return { ...event };
  }

  async findByServerAndUser(serverId: string, userId: string): Promise<DetectionEvent[]> {
    return this.events
      .filter((event) => event.server_id === serverId && event.user_id === userId)
      .sort((a, b) => toTimestamp(b.detected_at) - toTimestamp(a.detected_at))
      .map((event) => ({ ...event }));
  }

  async findByVerificationEventId(verificationEventId: string): Promise<DetectionEvent[]> {
    return this.events
      .filter((event) => event.latest_verification_event_id === verificationEventId)
      .sort((a, b) => toTimestamp(a.detected_at) - toTimestamp(b.detected_at))
      .map((event) => ({ ...event }));
  }

  async findCountedByServerAndUser(serverId: string, userId: string): Promise<DetectionEvent[]> {
    return this.events
      .filter(
        (event) =>
          event.server_id === serverId &&
          event.user_id === userId &&
          !isDetectionEventExcludedFromAccounting(event)
      )
      .sort((a, b) => toTimestamp(b.detected_at) - toTimestamp(a.detected_at))
      .map((event) => ({ ...event }));
  }

  async findRecentByServer(serverId: string, limit: number = 50): Promise<DetectionEvent[]> {
    return this.events
      .filter((event) => event.server_id === serverId)
      .sort((a, b) => toTimestamp(b.detected_at) - toTimestamp(a.detected_at))
      .slice(0, limit)
      .map((event) => ({ ...event }));
  }

  async findUnresolvedObservedNotificationsByServer(serverId: string): Promise<DetectionEvent[]> {
    return this.events
      .filter((event) => {
        const metadata = event.metadata ?? {};
        return (
          event.server_id === serverId &&
          (readAutomaticModerationResponse(metadata)
            ? hasAutomaticResponseAttention(metadata)
            : typeof metadata.observed_notification_message_id === 'string' &&
              typeof metadata.observed_action !== 'string')
        );
      })
      .sort((a, b) => toTimestamp(a.detected_at) - toTimestamp(b.detected_at))
      .map((event) => ({ ...event }));
  }

  async findByReportIntakeId(reportIntakeId: string): Promise<DetectionEvent | null> {
    const event = this.events.find(
      (item) =>
        item.metadata &&
        typeof item.metadata === 'object' &&
        !Array.isArray(item.metadata) &&
        item.metadata.reportIntakeId === reportIntakeId
    );
    return event ? { ...event } : null;
  }

  async recordAdminAction(
    id: string,
    action: 'Verified' | 'Banned' | 'Ignored',
    adminId: string
  ): Promise<DetectionEvent | null> {
    const event = this.events.find((item) => item.id === id);
    if (!event) {
      return null;
    }

    const mutableEvent = event as DetectionEvent & {
      admin_action?: string;
      admin_action_by?: string;
      admin_action_at?: Date;
    };

    mutableEvent.admin_action = action;
    mutableEvent.admin_action_by = adminId;
    mutableEvent.admin_action_at = new Date();

    return { ...event };
  }

  async cleanupOldEvents(retentionDays: number): Promise<number> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - retentionDays);
    const beforeCount = this.events.length;
    this.events = this.events.filter((event) => toTimestamp(event.detected_at) >= cutoff.getTime());
    return beforeCount - this.events.length;
  }

  async findById(id: string): Promise<DetectionEvent | null> {
    const event = this.events.find((item) => item.id === id);
    return event ? { ...event } : null;
  }

  async linkToVerificationEvent(
    detectionEventId: string,
    verificationEventId: string
  ): Promise<DetectionEvent | null> {
    const eventIndex = this.events.findIndex((item) => item.id === detectionEventId);
    if (eventIndex === -1) {
      return null;
    }

    const updated = {
      ...this.events[eventIndex],
      latest_verification_event_id: verificationEventId,
    };
    this.events[eventIndex] = updated;
    return { ...updated };
  }

  private changeMetadata(
    detectionEventId: string,
    change: (current: Record<string, unknown>) => Record<string, unknown> | null
  ): DetectionEvent | null {
    const eventIndex = this.events.findIndex((item) => item.id === detectionEventId);
    if (eventIndex === -1) return null;
    const metadata = change(this.events[eventIndex].metadata ?? {});
    if (metadata === null) return null;
    const updated = { ...this.events[eventIndex], metadata };
    this.events[eventIndex] = updated;
    return { ...updated };
  }

  async updateMetadata(
    detectionEventId: string,
    metadata: Record<string, unknown>
  ): Promise<DetectionEvent | null> {
    return this.changeMetadata(detectionEventId, () => metadata);
  }

  async markExcludedFromAccounting(
    detectionEventId: string,
    metadata: Record<string, unknown>
  ): Promise<DetectionEvent | null> {
    return this.changeMetadata(detectionEventId, (current) => ({ ...current, ...metadata }));
  }

  async clearAccountingExclusion(detectionEventId: string): Promise<DetectionEvent | null> {
    return this.changeMetadata(detectionEventId, (existingMetadata) => {
      const metadata = { ...existingMetadata };
      if (metadata.observed_action === 'false_positive') {
        clearObservedFields(metadata);
      }
      clearExclusionFields(metadata);

      return metadata;
    });
  }

  async recordAutomaticResponseFailure(
    detectionEventId: string,
    incoming: import('@drasil/application').AutomaticModerationResponse
  ): Promise<import('@drasil/application').AutomaticModerationResponse | null> {
    const event = await this.findById(detectionEventId);
    if (!event) return null;
    const response = mergeAutomaticResponseFailure(
      readAutomaticModerationResponse(event.metadata),
      incoming
    );
    if (response.attention === 'resolved') return response;
    const saved = await this.patchMetadata(event.id, { automatic_moderation_response: response });
    return saved ? response : null;
  }

  async completeAutomaticResponseAttention(
    input: import('../../repositories/DetectionEventsRepository').AutomaticResponseCompletion
  ): Promise<DetectionEvent | null> {
    const event = await this.findById(input.detectionEventId);
    const response = readAutomaticModerationResponse(event?.metadata);
    if (
      !event ||
      event.server_id !== input.serverId ||
      event.user_id !== input.userId ||
      !response ||
      response.caseId ||
      response.attention === 'resolved' ||
      JSON.stringify({ ...response, attention: null }) !==
        JSON.stringify({ ...input.expectedResponse, attention: null })
    )
      return null;
    return this.patchMetadata(event.id, {
      automatic_moderation_response: {
        ...response,
        attention: input.caseId ? response.attention : 'resolved',
        caseId: input.caseId ?? null,
        updatedAt: input.completedAt.toISOString(),
      },
      ...(!input.caseId
        ? {
            automatic_response_resolved_by: input.actorId,
            automatic_response_resolved_at: input.completedAt.toISOString(),
          }
        : {}),
    });
  }

  async claimObservedAction(
    detectionEventId: string,
    metadata: Record<string, unknown>
  ): Promise<DetectionEvent | null> {
    return this.changeMetadata(detectionEventId, (existingMetadata) => {
      const response = readAutomaticModerationResponse(existingMetadata);
      if (
        existingMetadata.observed_action ||
        response?.attention === 'resolved' ||
        response?.caseId
      ) {
        return null;
      }

      return { ...existingMetadata, ...metadata };
    });
  }

  async releaseObservedAction(
    detectionEventId: string,
    actionType: string,
    adminId: string,
    operationId?: string
  ): Promise<DetectionEvent | null> {
    return this.changeMetadata(detectionEventId, (existingMetadata) => {
      if (
        existingMetadata.observed_action !== actionType ||
        existingMetadata.observed_action_by !== adminId ||
        (operationId !== undefined && existingMetadata.report_ban_operation_id !== operationId)
      ) {
        return null;
      }

      const metadata = { ...existingMetadata };
      clearObservedFields(metadata);
      delete metadata.observed_ban_reconciliation_pending;
      delete metadata.report_ban_operation_id;
      if (actionType === 'false_positive') {
        clearExclusionFields(metadata);
      }
      return metadata;
    });
  }

  async clearObservedAction(
    detectionEventId: string,
    actionTypes: string[]
  ): Promise<DetectionEvent | null> {
    return this.changeMetadata(detectionEventId, (existingMetadata) => {
      if (!actionTypes.includes(String(existingMetadata.observed_action))) {
        return null;
      }

      const metadata = { ...existingMetadata };
      const wasFalsePositive = existingMetadata.observed_action === 'false_positive';
      clearObservedFields(metadata);
      if (wasFalsePositive) {
        clearExclusionFields(metadata);
      }
      return metadata;
    });
  }
}
