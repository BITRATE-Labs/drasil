import {
  SUBJECT_EVIDENCE_MESSAGE_ID_LIMIT,
  type IVerificationEventRepository,
  type VerificationMetadataPatchOptions,
} from '../../repositories/VerificationEventRepository';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { InMemoryVerificationClaims } from './inMemoryVerificationClaims';
import {
  mergeCaseMetadata,
  matchesPendingThread,
  canScheduleReview,
  canPatchCaseMetadata,
  canUpdateCase,
  updateCase,
  type VerificationUpdateOptions,
} from './verificationUpdates';

export class InMemoryVerificationEventRepository
  extends InMemoryVerificationClaims
  implements IVerificationEventRepository
{
  private idCounter = 0;

  private nextId(): string {
    this.idCounter += 1;
    return `ver-${this.idCounter}`;
  }

  async findByUserAndServer(
    userId: string,
    serverId: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<VerificationEvent[]> {
    const filtered = this.events
      .filter((event) => event.user_id === userId && event.server_id === serverId)
      .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());

    const start = options.offset ?? 0;
    const end = options.limit ? start + options.limit : undefined;
    return filtered
      .slice(start, end)
      .reverse()
      .map((event) => ({ ...event }));
  }

  async findActiveByUserAndServer(
    userId: string,
    serverId: string
  ): Promise<VerificationEvent | null> {
    const pending = this.events
      .filter(
        (event) =>
          event.user_id === userId &&
          event.server_id === serverId &&
          event.status === VerificationStatus.PENDING
      )
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
    return pending[0] ? { ...pending[0] } : null;
  }

  async findByDetectionEvent(detectionEventId: string): Promise<VerificationEvent[]> {
    return this.events
      .filter((event) => event.detection_event_id === detectionEventId)
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map((event) => ({ ...event }));
  }

  async findPendingByServer(serverId: string): Promise<VerificationEvent[]> {
    return this.events
      .filter(
        (event) => event.server_id === serverId && event.status === VerificationStatus.PENDING
      )
      .sort((a, b) => a.updated_at.getTime() - b.updated_at.getTime())
      .map((event) => ({ ...event }));
  }

  async scheduleCaseReview(
    expected: VerificationEvent,
    ownerId: string,
    reviewAfter: Date
  ): Promise<VerificationEvent | null> {
    const event = this.events.find((row) => row.id === expected.id);

    if (!event || !canScheduleReview(event, expected)) return null;

    const metadata =
      event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
        ? event.metadata
        : {};
    if (
      metadata.review_owner_id ||
      metadata.active_moderation_operation != null ||
      metadata.membership_state === 'left_or_removed'
    )
      return null;
    event.metadata = { ...metadata, review_owner_id: ownerId, review_activity: null };
    event.review_after = reviewAfter;
    return { ...event };
  }

  async findReviewablePendingByServer(serverId: string): Promise<VerificationEvent[]> {
    return this.events
      .filter(
        (event) =>
          event.server_id === serverId &&
          event.status === VerificationStatus.PENDING &&
          event.attention_state === CaseAttentionState.REVIEW_REQUIRED
      )
      .sort((a, b) => a.updated_at.getTime() - b.updated_at.getTime())
      .map((event) => ({ ...event }));
  }

  async findParkedByServer(serverId: string): Promise<VerificationEvent[]> {
    return this.events
      .filter(
        (event) =>
          event.server_id === serverId &&
          event.status === VerificationStatus.PENDING &&
          event.attention_state === CaseAttentionState.PARKED
      )
      .sort((a, b) => (b.parked_at?.getTime() ?? 0) - (a.parked_at?.getTime() ?? 0))
      .map((event) => ({ ...event }));
  }

  async findResolvedWithThreadsByServer(
    serverId: string,
    options: { days?: number | null; limit?: number | null; userId?: string | null } = {}
  ): Promise<VerificationEvent[]> {
    const days = Math.max(1, Math.min(options.days ?? 30, 365));
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    return this.events
      .filter(
        (event) =>
          event.server_id === serverId &&
          (!options.userId || event.user_id === options.userId) &&
          event.status !== VerificationStatus.PENDING &&
          event.updated_at >= since &&
          Boolean(event.thread_id || event.private_evidence_thread_id)
      )
      .sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime())
      .slice(0, limit)
      .map((event) => ({ ...event }));
  }

  async createFromDetection(
    detectionEventId: string | null,
    serverId: string,
    userId: string,
    status: VerificationStatus,
    metadata?: VerificationEvent['metadata']
  ): Promise<VerificationEvent> {
    const now = new Date();
    const event: VerificationEvent = {
      id: this.nextId(),
      server_id: serverId,
      user_id: userId,
      detection_event_id: detectionEventId,
      thread_id: null,
      private_evidence_thread_id: null,
      notification_channel_id: null,
      notification_message_id: null,
      status,
      case_revision: 0,
      case_kind: CaseKind.STANDARD,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.NOT_APPLICABLE,
      quarantine_attempt_id: null,
      quarantine_lease_renewed_at: null,
      quarantine_case_role_id: null,
      parked_at: null,
      parked_by: null,
      review_after: null,
      created_at: now,
      updated_at: now,
      resolved_at: null,
      resolved_by: null,
      notes: null,
      metadata: metadata ?? null,
    };

    this.events.push(event);
    return { ...event };
  }

  async getVerificationHistory(userId: string, serverId: string): Promise<VerificationEvent[]> {
    return this.findByUserAndServer(userId, serverId, { limit: 100 });
  }

  async findById(id: string): Promise<VerificationEvent | null> {
    const event = this.events.find((item) => item.id === id);
    return event ? { ...event } : null;
  }

  async findByThreadId(threadId: string): Promise<VerificationEvent | null> {
    const matchingEvents = this.events
      .filter((item) => item.thread_id === threadId && item.status === VerificationStatus.PENDING)
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());

    if (matchingEvents.length === 0) {
      return null;
    }

    return { ...matchingEvents[0] };
  }

  public async recordSubjectCaseEvidence(
    id: string,
    messageId: string,
    replyAt?: Date
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) => event.id === id && event.status === VerificationStatus.PENDING
    );
    if (eventIndex === -1) {
      return null;
    }
    const existing = this.events[eventIndex];
    const metadata =
      existing.metadata &&
      typeof existing.metadata === 'object' &&
      !Array.isArray(existing.metadata)
        ? existing.metadata
        : {};
    const subjectEvidenceMessageIds = Array.isArray(metadata.subject_evidence_message_ids)
      ? metadata.subject_evidence_message_ids.filter(
          (value): value is string => typeof value === 'string'
        )
      : [];
    if (subjectEvidenceMessageIds.includes(messageId)) {
      return null;
    }
    const updated: VerificationEvent = {
      ...existing,
      case_revision: existing.case_revision + 1,
      metadata: {
        ...metadata,
        review_activity: {
          kind: replyAt ? 'reply' : 'evidence',
          at: (replyAt ?? new Date()).toISOString(),
        },
        subject_evidence_message_ids: [...subjectEvidenceMessageIds, messageId].slice(
          -SUBJECT_EVIDENCE_MESSAGE_ID_LIMIT
        ),
      },
      updated_at: new Date(),
    };
    this.events[eventIndex] = updated;
    return { ...updated };
  }

  public async reopen(id: string): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        event.id === id &&
        event.status !== VerificationStatus.PENDING &&
        event.containment_status !== CaseContainmentStatus.IN_PROGRESS
    );
    if (eventIndex === -1) {
      return null;
    }
    const existing = this.events[eventIndex];
    const metadata =
      existing.metadata &&
      typeof existing.metadata === 'object' &&
      !Array.isArray(existing.metadata)
        ? { ...existing.metadata }
        : null;
    if (
      metadata &&
      (existing.review_after ||
        'review_activity' in metadata ||
        'support_thread_reminder' in metadata)
    ) {
      delete metadata.review_owner_id;
      metadata.review_activity = null;
    }
    const reopened: VerificationEvent = {
      ...existing,
      review_after: null,
      metadata: metadata ?? existing.metadata,
      status: VerificationStatus.PENDING,
      case_revision: existing.case_revision + 1,
      case_kind: CaseKind.STANDARD,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.NOT_APPLICABLE,
      quarantine_attempt_id: null,
      quarantine_lease_renewed_at: null,
      quarantine_case_role_id: null,
      parked_at: null,
      parked_by: null,
      resolved_at: null,
      resolved_by: null,
      updated_at: new Date(),
    };
    this.events[eventIndex] = reopened;
    return { ...reopened };
  }

  async updatePendingAfterMemberLeft(
    id: string,
    expectedQuarantineAttemptId: string | null,
    data: Partial<VerificationEvent>
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex(
      (event) =>
        event.id === id &&
        event.status === VerificationStatus.PENDING &&
        event.quarantine_attempt_id === expectedQuarantineAttemptId
    );
    if (eventIndex === -1) {
      return null;
    }
    const updated: VerificationEvent = {
      ...this.events[eventIndex],
      ...data,
      metadata:
        data.metadata === undefined
          ? this.events[eventIndex].metadata
          : mergeCaseMetadata(this.events[eventIndex].metadata, data.metadata),
    };
    this.events[eventIndex] = updated;
    return { ...updated };
  }

  async setThreadIdentity(
    id: string,
    threadId: string,
    threadType: 'verification' | 'report_review',
    metadataPatch: Record<string, unknown> = {},
    expectedPendingThreadId?: string | null
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex((event) => event.id === id);
    if (eventIndex === -1) return null;
    const event = this.events[eventIndex];

    if (!matchesPendingThread(event, expectedPendingThreadId)) return null;

    const metadata =
      event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
        ? event.metadata
        : {};
    const updated: VerificationEvent = {
      ...event,
      thread_id: threadId,
      metadata: JSON.parse(
        JSON.stringify({ ...metadata, ...metadataPatch, thread_type: threadType })
      ),
      updated_at: new Date(),
    };
    this.events[eventIndex] = updated;
    return { ...updated };
  }

  async patchMetadata(
    id: string,
    patch: Record<string, unknown>,
    options: VerificationMetadataPatchOptions = {}
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex((event) => event.id === id);
    if (eventIndex === -1) return null;
    const event = this.events[eventIndex];

    if (!matchesPendingThread(event, options.expectedPendingThreadId)) return null;

    const metadata =
      event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
        ? event.metadata
        : {};

    if (!canPatchCaseMetadata(event, metadata, options)) return null;

    const updated: VerificationEvent = {
      ...event,
      metadata: JSON.parse(JSON.stringify({ ...metadata, ...patch })),
      updated_at: options.touchUpdatedAt === false ? event.updated_at : new Date(),
    };
    this.events[eventIndex] = updated;
    return { ...updated };
  }

  async update(
    id: string,
    data: Partial<VerificationEvent>,

    options: VerificationUpdateOptions = {}
  ): Promise<VerificationEvent | null> {
    const eventIndex = this.events.findIndex((item) => item.id === id);
    if (eventIndex === -1) {
      return null;
    }

    const existing = this.events[eventIndex];

    if (!canUpdateCase(existing, data, options)) return null;
    const updated = updateCase(existing, data, options);

    this.events[eventIndex] = updated;
    return { ...updated };
  }
}
