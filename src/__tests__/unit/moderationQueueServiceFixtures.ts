import { InMemoryReportIntakeRepository } from '../fakes/inMemoryRepositories';
import { ownsPresentation } from '../../repositories/reportIntakeProcessing';
import {
  acknowledgeIdentityReviewMetadata,
  projectReportIntakeState,
  isIdentityReviewItem,
} from '@drasil/application';
import {
  Collection,
  EmbedBuilder,
  type Message,
  type MessageCreateOptions,
  type MessageEditOptions,
} from 'discord.js';
import type { IModerationQueueRepository } from '../../repositories/ModerationQueueRepository';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  type ReportIntake,
  ReportPresentationClaim,
  CaseAttentionState,
  ModerationQueueItem,
  ModerationQueueItemType,
  VerificationStatus,
} from '../../repositories/types';

export class FakeDiscordMessage {
  public readonly id: string;
  public readonly channelId: string;
  public payload: Record<string, unknown>;
  public author = { id: 'bot' };
  public createdTimestamp = Date.now();
  public get embeds() {
    return ((this.payload.embeds ?? []) as EmbedBuilder[]).map((embed) => embed.toJSON());
  }
  public deleted = false;
  public edit = jest.fn(async (payload: MessageEditOptions) => {
    this.payload = { ...this.payload, ...payload };
    return this as unknown as Message;
  });
  public delete = jest.fn(async () => {
    this.deleted = true;
    return this as unknown as Message;
  });

  constructor(id: string, channelId: string, payload: Record<string, unknown>) {
    this.id = id;
    this.channelId = channelId;
    this.payload = payload;
  }
}

export class FakeDiscordChannel {
  public readonly id: string;
  public guildId = 'guild-1';
  public permissionsFor = jest.fn((subject?: { id: string }) => ({
    has: (): boolean => subject !== undefined,
  }));
  public guild = {
    roles: {
      fetch: jest.fn(
        async () =>
          new Collection([
            ['admin-role', { id: 'admin-role', permissions: { has: (): boolean => true } }],
          ])
      ),
    },
  };
  private nextMessageId = 0;
  public readonly sentMessages: FakeDiscordMessage[] = [];
  public readonly messages = {
    fetch: jest.fn(async (messageId: string | { limit: number }) => {
      if (typeof messageId !== 'string')
        return new Collection(
          this.sentMessages
            .filter((entry) => !entry.deleted)
            .map((entry) => [entry.id, entry as unknown as Message])
        );
      const message = this.sentMessages.find((entry) => entry.id === messageId && !entry.deleted);
      if (!message) {
        throw Object.assign(new Error(`Message ${messageId} not found`), { code: 10008 });
      }
      return message as unknown as Message;
    }),
  };
  public readonly send = jest.fn(async (payload: MessageCreateOptions) => {
    this.nextMessageId += 1;
    const message = new FakeDiscordMessage(
      `queue-msg-${this.nextMessageId}`,
      this.id,
      payload as unknown as Record<string, unknown>
    );
    this.sentMessages.push(message);
    return message as unknown as Message;
  });

  constructor(id: string) {
    this.id = id;
  }
}

function canAcknowledgeIdentityReview(intake: ReportIntake): boolean {
  if (intake.status !== 'needs_admin_confirmation' || intake.closed_at) return false;
  return !intake.confirmed_target_user_id || Boolean(projectReportIntakeState(intake).submission);
}

export class FakeModerationQueueRepository implements IModerationQueueRepository {
  public items: ModerationQueueItem[] = [];
  public intakeRepository?: InMemoryReportIntakeRepository;
  public verificationRepository?: IVerificationEventRepository;
  private nextId = 0;

  async reserveOrdinaryAcknowledgement(
    itemId: string,
    guildId: string
  ): Promise<ModerationQueueItem | null> {
    const item = this.items.find((row) => row.id === itemId && row.server_id === guildId);
    if (!item) return null;
    if (!isIdentityReviewItem(item) && !item.attention_cleanup_pending) {
      item.metadata = {
        ...(item.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)
          ? item.metadata
          : {}),
        attention_cleanup: {
          source_thread_id: item.source_thread_id,
          verification_event_id: item.verification_event_id,
          detection_event_id: item.detection_event_id,
        },
      };
      item.attention_cleanup_pending = true;
      item.source_thread_id = null;
      item.verification_event_id = null;
      item.detection_event_id = null;
    }
    return { ...item };
  }
  async completeOrdinaryAcknowledgement(item: ModerationQueueItem): Promise<boolean> {
    const row = this.items.find((value) => value.id === item.id && value.attention_cleanup_pending);
    return row ? Boolean(await this.deleteById(row.id)) : false;
  }

  async acknowledgeAutomaticResponse(): Promise<'already_handled'> {
    return 'already_handled';
  }

  async acknowledgeIdentityReview(input: {
    itemId: string;
    guildId: string;
    actorId: string;
    acknowledgedAt: Date;
  }): Promise<'acknowledged' | 'already_handled'> {
    const item = await this.findById(input.itemId);
    const intake =
      item?.report_intake_id && (await this.intakeRepository?.findById(item.report_intake_id));
    if (
      !item ||
      item.server_id !== input.guildId ||
      !intake ||
      !canAcknowledgeIdentityReview(intake)
    )
      return 'already_handled';
    const metadata = acknowledgeIdentityReviewMetadata(
      intake.metadata,
      input.actorId,
      input.acknowledgedAt
    );
    if (!metadata || !(await this.intakeRepository?.updateIfCurrent(intake, { metadata })))
      return 'already_handled';
    return 'acknowledged';
  }

  async findById(id: string): Promise<ModerationQueueItem | null> {
    return this.clone(this.items.find((item) => item.id === id) ?? null);
  }

  async findByCase(verificationEventId: string): Promise<ModerationQueueItem | null> {
    return this.clone(
      this.items.find(
        (item) =>
          item.item_type === ModerationQueueItemType.CASE_MIRROR &&
          item.verification_event_id === verificationEventId
      ) ?? null
    );
  }

  async listByCase(verificationEventId: string): Promise<ModerationQueueItem[]> {
    return this.items
      .filter(
        (item) =>
          item.item_type === ModerationQueueItemType.CASE_MIRROR &&
          item.verification_event_id === verificationEventId
      )
      .map((item) => ({ ...item }));
  }

  async listByVerificationEvent(verificationEventId: string): Promise<ModerationQueueItem[]> {
    return this.items
      .filter((item) => item.verification_event_id === verificationEventId)
      .map((item) => ({ ...item }));
  }

  async findByObservedAlert(detectionEventId: string): Promise<ModerationQueueItem | null> {
    return this.clone(
      this.items.find(
        (item) =>
          item.item_type === ModerationQueueItemType.OBSERVED_ALERT_MIRROR &&
          item.detection_event_id === detectionEventId
      ) ?? null
    );
  }

  async listByObservedAlert(detectionEventId: string): Promise<ModerationQueueItem[]> {
    return this.items
      .filter(
        (item) =>
          item.item_type === ModerationQueueItemType.OBSERVED_ALERT_MIRROR &&
          item.detection_event_id === detectionEventId
      )
      .map((item) => ({ ...item }));
  }

  async listByReportIntake(reportIntakeId: string): Promise<ModerationQueueItem[]> {
    return this.items
      .filter((item) => item.report_intake_id === reportIntakeId && !item.attention_cleanup_pending)
      .map((item) => ({ ...item }));
  }

  async findByPendingScreeningMember(
    serverId: string,
    userId: string
  ): Promise<ModerationQueueItem | null> {
    return this.clone(
      this.items.find(
        (item) =>
          item.item_type === ModerationQueueItemType.PENDING_SCREENING_MEMBER &&
          item.server_id === serverId &&
          item.user_id === userId
      ) ?? null
    );
  }

  async findAttentionByThread(
    itemType: ModerationQueueItemType,
    sourceThreadId: string
  ): Promise<ModerationQueueItem | null> {
    return this.clone(
      this.items.find(
        (item) =>
          !item.attention_cleanup_pending &&
          item.item_type === itemType &&
          item.source_thread_id === sourceThreadId
      ) ?? null
    );
  }

  async findAttentionByVerificationEvent(
    itemType: ModerationQueueItemType,
    verificationEventId: string
  ): Promise<ModerationQueueItem | null> {
    return this.clone(
      this.items.find(
        (item) =>
          !item.attention_cleanup_pending &&
          item.item_type === itemType &&
          item.verification_event_id === verificationEventId
      ) ?? null
    );
  }

  async listByServer(serverId: string): Promise<ModerationQueueItem[]> {
    return this.items.filter((item) => item.server_id === serverId).map((item) => ({ ...item }));
  }

  async listByServerAndTypes(
    serverId: string,
    itemTypes: ModerationQueueItemType[]
  ): Promise<ModerationQueueItem[]> {
    return this.items
      .filter((item) => item.server_id === serverId && itemTypes.includes(item.item_type))
      .map((item) => ({ ...item }));
  }

  async findCaseMirrorByMessage(
    serverId: string,
    queueChannelId: string,
    queueMessageId: string
  ): Promise<ModerationQueueItem | null> {
    const item = this.items.find(
      (candidate) =>
        candidate.server_id === serverId &&
        candidate.queue_channel_id === queueChannelId &&
        candidate.queue_message_id === queueMessageId &&
        candidate.item_type === ModerationQueueItemType.CASE_MIRROR
    );
    return item ? { ...item } : null;
  }

  async setReportDeliveryFailure(): Promise<void> {
    throw new Error('Not used by this fixture');
  }
  async upsertIdentityReview(
    data: Parameters<IModerationQueueRepository['upsert']>[0],
    claim: ReportPresentationClaim
  ): Promise<ModerationQueueItem | null> {
    const current = await this.intakeRepository?.findById(claim.intake.id);
    return current && ownsPresentation(current, claim, new Date()) ? this.upsert(data) : null;
  }
  async upsertAutomaticResponseAttention(
    data: Parameters<IModerationQueueRepository['upsert']>[0],
    deleteMessage: Parameters<IModerationQueueRepository['upsertAutomaticResponseAttention']>[1]
  ): Promise<ModerationQueueItem | null> {
    void deleteMessage;
    return this.upsert(data);
  }

  async upsert(
    data: Parameters<IModerationQueueRepository['upsert']>[0]
  ): Promise<ModerationQueueItem> {
    const existingIndex = this.items.findIndex(
      (item) => !item.attention_cleanup_pending && this.matches(item, data)
    );
    const now = new Date();
    if (existingIndex >= 0) {
      const existing = this.items[existingIndex];
      const updated: ModerationQueueItem = {
        ...existing,
        server_id: data.serverId,
        user_id: data.userId,
        verification_event_id: data.verificationEventId ?? existing.verification_event_id,
        detection_event_id: data.detectionEventId ?? existing.detection_event_id,
        report_intake_id: data.reportIntakeId ?? existing.report_intake_id,
        source_thread_id: data.sourceThreadId ?? existing.source_thread_id,
        queue_channel_id: data.queueChannelId ?? existing.queue_channel_id,
        queue_message_id: data.queueMessageId ?? existing.queue_message_id,
        last_source_message_id: data.lastSourceMessageId ?? existing.last_source_message_id,
        last_notified_at: data.lastNotifiedAt ?? existing.last_notified_at,
        metadata: data.metadata ?? existing.metadata,
        updated_at: now,
      };
      this.items[existingIndex] = updated;
      return { ...updated };
    }

    return this.createItem(data, now);
  }
  private createItem(
    data: Parameters<IModerationQueueRepository['upsert']>[0],
    now: Date
  ): ModerationQueueItem {
    this.nextId += 1;
    const created: ModerationQueueItem = {
      id: `queue-${this.nextId}`,
      server_id: data.serverId,
      user_id: data.userId,
      item_type: data.itemType,
      verification_event_id: data.verificationEventId ?? null,
      detection_event_id: data.detectionEventId ?? null,
      report_intake_id: data.reportIntakeId ?? null,
      source_thread_id: data.sourceThreadId ?? null,
      queue_channel_id: data.queueChannelId ?? null,
      queue_message_id: data.queueMessageId ?? null,
      last_source_message_id: data.lastSourceMessageId ?? null,
      last_notified_at: data.lastNotifiedAt ?? null,
      created_at: now,
      updated_at: now,
      metadata: data.metadata ?? {},
    };
    this.items.push(created);
    return { ...created };
  }

  async updateDiscordMessage(
    id: string,
    queueChannelId: string | null,
    queueMessageId: string | null,
    claim?: ReportPresentationClaim
  ): Promise<ModerationQueueItem | null> {
    if (claim) {
      const current = await this.intakeRepository?.findById(claim.intake.id);
      if (!current || !ownsPresentation(current, claim, new Date())) return null;
    }
    const item = this.items.find((entry) => entry.id === id);
    if (!item || item.attention_cleanup_pending) {
      return null;
    }
    item.queue_channel_id = queueChannelId;
    item.queue_message_id = queueMessageId;
    item.updated_at = new Date();
    return { ...item };
  }

  async deleteStaleCaseMirror(
    item: ModerationQueueItem,
    deleteMessage: Parameters<IModerationQueueRepository['deleteStaleCaseMirror']>[1]
  ): Promise<void> {
    const owner = item.verification_event_id
      ? await this.verificationRepository?.findById(item.verification_event_id)
      : null;
    if (
      owner?.status === VerificationStatus.PENDING &&
      owner.attention_state === CaseAttentionState.REVIEW_REQUIRED
    )
      return;
    if (await deleteMessage(item)) await this.deleteById(item.id);
  }

  async deleteById(id: string): Promise<ModerationQueueItem | null> {
    const index = this.items.findIndex((item) => item.id === id);
    if (index === -1) {
      return null;
    }
    const [deleted] = this.items.splice(index, 1);
    return { ...deleted };
  }

  private matches(
    item: ModerationQueueItem,
    data: Parameters<IModerationQueueRepository['upsert']>[0]
  ): boolean {
    if (item.item_type !== data.itemType) return false;
    switch (data.itemType) {
      case ModerationQueueItemType.CASE_MIRROR:
      case ModerationQueueItemType.QUARANTINE_BREACH_ATTENTION:
        return item.verification_event_id === data.verificationEventId;
      case ModerationQueueItemType.OBSERVED_ALERT_MIRROR:
        return item.detection_event_id === data.detectionEventId;
      case ModerationQueueItemType.PENDING_SCREENING_MEMBER:
        return item.server_id === data.serverId && item.user_id === data.userId;
      case ModerationQueueItemType.SUPPORT_THREAD_ATTENTION:
      case ModerationQueueItemType.REPORT_THREAD_ATTENTION:
        return item.source_thread_id === data.sourceThreadId;
      default:
        return false;
    }
  }

  private clone(item: ModerationQueueItem | null): ModerationQueueItem | null {
    return item ? { ...item } : null;
  }
}
