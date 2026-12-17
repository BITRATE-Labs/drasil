import { IReportIntakeRepository } from '../repositories/ReportIntakeRepository';
import { Client, Message } from 'discord.js';
import { injectable, inject, optional } from 'inversify';
import { IConfigService } from '../config/ConfigService';
import { TYPES } from '../di/symbols';
import { IDetectionEventsRepository } from '../repositories/DetectionEventsRepository';
import { IModerationQueueRepository } from '../repositories/ModerationQueueRepository';
import { IServerRepository } from '../repositories/ServerRepository';
import { IVerificationEventRepository } from '../repositories/VerificationEventRepository';
import {
  DetectionEvent,
  ModerationQueueItem,
  ReportIntake,
  ServerMember,
  VerificationEvent,
} from '../repositories/types';
import { NotificationPresentationBuilder } from './NotificationPresentationBuilder';
import { type ReportAnalysisOutcome } from '@drasil/application';
import type {
  IModerationQueueService,
  ScreeningMirror,
  ModerationQueueAttentionResult,
} from './moderationQueue/contracts';
import {
  buildAcknowledgeCustomId,
  QUEUE_ACK_CUSTOM_ID_PREFIX,
} from './moderationQueue/queueMessages';
import type { QueueDependencies } from './moderationQueue/dependencies';
import {
  syncAllActiveServerQueues,
  syncServerQueue,
  clearServerQueue,
} from './moderationQueue/synchronization';
import {
  upsertCaseMirror,
  deleteCaseMirror,
  deleteCaseAttention,
  upsertObservedAlertMirror,
  upsertObservedAlertMirrorById,
  deleteObservedAlertMirror,
  upsertPendingScreeningMember,
  upsertPendingScreeningMembers,
  deletePendingScreeningMember,
} from './moderationQueue/mirrors';
import {
  recordSupportThreadAttention,
  recordQuarantineBreachAttention,
  recordReportThreadAttention,
  deleteReportThreadAttention,
} from './moderationQueue/attention';
import { upsertReportIdentityReview } from './moderationQueue/identityReview';
import { deleteQueueMessage } from './moderationQueue/delivery';

const MODERATION_QUEUE_RECONCILIATION_INTERVAL_MS = 24 * 60 * 60 * 1000;

@injectable()
export class ModerationQueueService implements IModerationQueueService {
  private readonly presentationBuilder = new NotificationPresentationBuilder();

  private readonly attentionChains = new Map<string, Promise<void>>();
  private reconciliationTimer: ReturnType<typeof setInterval> | null = null;

  private reconciliationRunning = false;

  constructor(
    @inject(TYPES.DiscordClient) private client: Client,
    @inject(TYPES.ConfigService) private configService: IConfigService,
    @inject(TYPES.ServerRepository) private serverRepository: IServerRepository,
    @inject(TYPES.VerificationEventRepository)
    private verificationEventRepository: IVerificationEventRepository,
    @inject(TYPES.DetectionEventsRepository)
    private detectionEventsRepository: IDetectionEventsRepository,
    @inject(TYPES.ModerationQueueRepository)
    private moderationQueueRepository: IModerationQueueRepository,
    @inject(TYPES.ReportIntakeRepository)
    @optional()
    private intakeRepository?: IReportIntakeRepository
  ) {}

  public static buildAcknowledgeCustomId(itemId: string): string {
    return buildAcknowledgeCustomId(itemId);
  }

  public static parseAcknowledgeCustomId(customId: string): string | null {
    const prefix = `${QUEUE_ACK_CUSTOM_ID_PREFIX}:`;
    return customId.startsWith(prefix) ? customId.slice(prefix.length) : null;
  }

  public start(): void {
    if (this.reconciliationTimer) {
      return;
    }

    void this.runScheduledReconciliation();
    this.reconciliationTimer = setInterval(() => {
      void this.runScheduledReconciliation();
    }, MODERATION_QUEUE_RECONCILIATION_INTERVAL_MS);
  }

  public stop(): void {
    if (!this.reconciliationTimer) {
      return;
    }

    clearInterval(this.reconciliationTimer);
    this.reconciliationTimer = null;
  }

  private get dependencies(): QueueDependencies {
    return {
      presentationBuilder: this.presentationBuilder,
      attentionChains: this.attentionChains,
      client: this.client,
      configService: this.configService,
      serverRepository: this.serverRepository,
      verificationEventRepository: this.verificationEventRepository,
      detectionEventsRepository: this.detectionEventsRepository,
      moderationQueueRepository: this.moderationQueueRepository,
      intakeRepository: this.intakeRepository,
      actions: this,
    };
  }

  public syncAllActiveServerQueues(): Promise<void> {
    return syncAllActiveServerQueues(this.dependencies);
  }

  public syncServerQueue(serverId: string): Promise<void> {
    return syncServerQueue(this.dependencies, serverId);
  }

  public clearServerQueue(serverId: string): Promise<number> {
    return clearServerQueue(this.dependencies, serverId);
  }

  public upsertCaseMirror(verificationEvent: VerificationEvent): Promise<void> {
    return upsertCaseMirror(this.dependencies, verificationEvent);
  }

  public deleteCaseMirror(verificationEventId: string): Promise<void> {
    return deleteCaseMirror(this.dependencies, verificationEventId);
  }

  public deleteCaseAttention(verificationEventId: string): Promise<void> {
    return deleteCaseAttention(this.dependencies, verificationEventId);
  }

  public upsertObservedAlertMirror(detectionEvent: DetectionEvent): Promise<void> {
    return upsertObservedAlertMirror(this.dependencies, detectionEvent);
  }

  public upsertObservedAlertMirrorById(detectionEventId: string): Promise<void> {
    return upsertObservedAlertMirrorById(this.dependencies, detectionEventId);
  }

  public deleteObservedAlertMirror(detectionEventId: string): Promise<void> {
    return deleteObservedAlertMirror(this.dependencies, detectionEventId);
  }

  public upsertPendingScreeningMember(
    member: ServerMember,
    thresholdDays: number,
    now: Date = new Date()
  ): Promise<void> {
    return upsertPendingScreeningMember(this.dependencies, member, thresholdDays, now);
  }

  public upsertPendingScreeningMembers(
    serverId: string,
    members: ServerMember[],
    thresholdDays: number,
    now: Date = new Date()
  ): Promise<ScreeningMirror | null> {
    return upsertPendingScreeningMembers(this.dependencies, serverId, members, thresholdDays, now);
  }

  public deletePendingScreeningMember(serverId: string, userId: string): Promise<void> {
    return deletePendingScreeningMember(this.dependencies, serverId, userId);
  }

  public recordSupportThreadAttention(
    verificationEvent: VerificationEvent,
    message: Message
  ): Promise<ModerationQueueAttentionResult> {
    return recordSupportThreadAttention(this.dependencies, verificationEvent, message);
  }

  public recordQuarantineBreachAttention(
    verificationEvent: VerificationEvent,
    message: Message
  ): Promise<ModerationQueueAttentionResult> {
    return recordQuarantineBreachAttention(this.dependencies, verificationEvent, message);
  }

  public recordReportThreadAttention(reportIntake: ReportIntake, message: Message): Promise<void> {
    return recordReportThreadAttention(this.dependencies, reportIntake, message);
  }

  public upsertReportIdentityReview(input: {
    intake: ReportIntake;
    outcome: ReportAnalysisOutcome;
    revision: number;
  }): Promise<ModerationQueueAttentionResult> {
    return upsertReportIdentityReview(this.dependencies, input);
  }

  public deleteReportThreadAttention(reportIntakeId: string): Promise<void> {
    return deleteReportThreadAttention(this.dependencies, reportIntakeId);
  }

  private async runScheduledReconciliation(): Promise<void> {
    if (this.reconciliationRunning) {
      return;
    }

    this.reconciliationRunning = true;
    try {
      await this.syncAllActiveServerQueues();
    } catch (error) {
      console.warn('Failed to reconcile live moderation queues:', error);
    } finally {
      this.reconciliationRunning = false;
    }
  }

  public deleteQueueMessage(
    item: Pick<ModerationQueueItem, 'id' | 'queue_channel_id' | 'queue_message_id'>
  ): Promise<boolean> {
    return deleteQueueMessage(this.dependencies, item);
  }
}

export {
  type ScreeningMirror,
  type IModerationQueueService,
  type ModerationQueueAttentionResult,
} from './moderationQueue/contracts';
