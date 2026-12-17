import { IModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import { ModerationEvidenceService } from '../ModerationEvidenceService';
import { Client } from 'discord.js';
import { INotificationManager } from '../NotificationManager';
import { IDetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { IServerMemberRepository } from '../../repositories/ServerMemberRepository';
import { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { IServerRepository } from '../../repositories/ServerRepository';
import { IUserRepository } from '../../repositories/UserRepository';
import { IThreadManager } from '../ThreadManager';
import { ICombinedBanLifecycleService, IUserModerationService } from '../UserModerationService';
import { IAdminActionService } from '../AdminActionService';
import { IProductAnalyticsService } from '../ProductAnalyticsService';
import { ReportAiAnalyzer } from '../ReportAiAnalyzer';
import { ReportDetectionBuilder } from '../ReportDetectionBuilder';
import { RoleIntakeProcessor } from '../RoleIntakeProcessor';
import type { ICaptchaChallengeService } from '../CaptchaChallengeService';
import { IModerationQueueService } from '../ModerationQueueService';
import type { IMessageDeletionService } from '../MessageDeletionService';
import { IReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import type { SecurityActionService } from '../SecurityActionService';

export interface SecurityActionDependencies {
  readonly notificationManager: INotificationManager;
  readonly detectionEventsRepository: IDetectionEventsRepository;
  readonly serverMemberRepository: IServerMemberRepository;
  readonly verificationEventRepository: IVerificationEventRepository;
  readonly userRepository: IUserRepository;
  readonly serverRepository: IServerRepository;
  readonly adminActionService: IAdminActionService;
  readonly threadManager: IThreadManager;
  readonly userModerationService: IUserModerationService & ICombinedBanLifecycleService;
  readonly client: Client;
  readonly evidenceService: ModerationEvidenceService;
  readonly productAnalyticsService: IProductAnalyticsService;
  readonly moderationQueueService?: IModerationQueueService;
  readonly messageDeletionService?: IMessageDeletionService;
  readonly reportIntakeRepository?: IReportIntakeRepository;
  readonly captchaChallengeService?: ICaptchaChallengeService;
  readonly reportAiAnalyzer: ReportAiAnalyzer;
  readonly reportDetectionBuilder: ReportDetectionBuilder;
  readonly roleIntakeProcessor: RoleIntakeProcessor;
  readonly scheduledThreadRepairEventIds: Set<string>;
  readonly actionRequests?: IModerationActionRequestRepository;
  readonly actions: Pick<
    SecurityActionService,
    'recordAutomaticResponseFailure' | 'recordSuspiciousMessage' | 'openObservedDetectionCase'
  >;
}
