import { IReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import { Client } from 'discord.js';
import { IConfigService } from '../../config/ConfigService';
import { IDetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { IModerationQueueRepository } from '../../repositories/ModerationQueueRepository';
import { IServerRepository } from '../../repositories/ServerRepository';
import { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { NotificationPresentationBuilder } from '../NotificationPresentationBuilder';
import type { ModerationQueueService } from '../ModerationQueueService';

export interface QueueDependencies {
  readonly presentationBuilder: NotificationPresentationBuilder;
  readonly attentionChains: Map<string, Promise<void>>;
  readonly client: Client;
  readonly configService: IConfigService;
  readonly serverRepository: IServerRepository;
  readonly verificationEventRepository: IVerificationEventRepository;
  readonly detectionEventsRepository: IDetectionEventsRepository;
  readonly moderationQueueRepository: IModerationQueueRepository;
  readonly intakeRepository?: IReportIntakeRepository;
  readonly actions: Pick<
    ModerationQueueService,
    | 'syncServerQueue'
    | 'upsertCaseMirror'
    | 'upsertObservedAlertMirror'
    | 'deleteCaseMirror'
    | 'deleteObservedAlertMirror'
    | 'deleteQueueMessage'
    | 'deletePendingScreeningMember'
    | 'upsertObservedAlertMirrorById'
  >;
}
