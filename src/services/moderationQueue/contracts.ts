import { type Collection, Message, MessageCreateOptions } from 'discord.js';
import {
  DetectionEvent,
  ReportIntake,
  ServerMember,
  VerificationEvent,
} from '../../repositories/types';
import { type ReportAnalysisOutcome, type QueueAttentionItemRecord } from '@drasil/application';

export interface QueueTextChannel {
  readonly guildId?: string;
  readonly id: string;
  send(options: MessageCreateOptions): Promise<Message>;
  messages: {
    fetch(messageId: string): Promise<Message>;
    fetch(options: { limit: number; before?: string }): Promise<Collection<string, Message>>;
  };
}

export interface QueueMessagePayload {
  readonly content?: string;
  readonly allowedMentions: MessageCreateOptions['allowedMentions'];
  readonly embeds: NonNullable<MessageCreateOptions['embeds']>;
  readonly components: NonNullable<MessageCreateOptions['components']>;
}

export interface ScreeningMirror {
  readonly channelId: string;
  readonly episodes: ReadonlyMap<string, number>;
}

export interface IModerationQueueService {
  start(): void;
  stop(): void;
  syncAllActiveServerQueues(): Promise<void>;
  syncServerQueue(serverId: string): Promise<void>;
  clearServerQueue(serverId: string): Promise<number>;
  upsertCaseMirror(verificationEvent: VerificationEvent): Promise<void>;
  deleteCaseMirror(verificationEventId: string): Promise<void>;
  deleteCaseAttention(verificationEventId: string): Promise<void>;
  upsertObservedAlertMirror(detectionEvent: DetectionEvent): Promise<void>;
  upsertObservedAlertMirrorById(detectionEventId: string): Promise<void>;
  deleteObservedAlertMirror(detectionEventId: string): Promise<void>;
  upsertPendingScreeningMember(
    member: ServerMember,
    thresholdDays: number,
    now?: Date
  ): Promise<void>;
  upsertPendingScreeningMembers(
    serverId: string,
    members: ServerMember[],
    thresholdDays: number,
    now?: Date
  ): Promise<ScreeningMirror | null>;
  deletePendingScreeningMember(serverId: string, userId: string): Promise<void>;
  recordSupportThreadAttention(
    verificationEvent: VerificationEvent,
    message: Message
  ): Promise<ModerationQueueAttentionResult>;
  recordQuarantineBreachAttention(
    verificationEvent: VerificationEvent,
    message: Message
  ): Promise<ModerationQueueAttentionResult>;
  upsertReportIdentityReview(input: {
    intake: ReportIntake;
    outcome: ReportAnalysisOutcome;
    revision: number;
  }): Promise<ModerationQueueAttentionResult>;
  recordReportThreadAttention(reportIntake: ReportIntake, message: Message): Promise<void>;
  deleteReportThreadAttention(reportIntakeId: string): Promise<void>;
  deleteQueueMessage(item: QueueAttentionItemRecord): Promise<boolean>;
}

export interface ModerationQueueAttentionResult {
  readonly delivered: boolean;
  readonly created: boolean;
  readonly channelId?: string;
  readonly messageId?: string;
}
