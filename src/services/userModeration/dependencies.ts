import { IDetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { IServerMemberRepository } from '../../repositories/ServerMemberRepository';
import { INotificationManager } from '../NotificationManager';
import { IRoleManager } from '../RoleManager';
import { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import type { IRoleGateService } from '../RoleGateService';
import { ICaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { IAdminActionService } from '../AdminActionService';
import { IThreadManager } from '../ThreadManager';
import { IProductAnalyticsService } from '../ProductAnalyticsService';
import { IModerationOutcomeService } from '../ModerationOutcomeService';
import { IModerationQueueService } from '../ModerationQueueService';
import { IRoleQuarantineService } from '../RoleQuarantineService';
import type { UserModerationService } from '../UserModerationService';

export interface UserModerationDependencies {
  readonly serverMemberRepository: IServerMemberRepository;
  readonly notificationManager: INotificationManager;
  readonly roleManager: IRoleManager;
  readonly verificationEventRepository: IVerificationEventRepository;
  readonly adminActionService: IAdminActionService;
  readonly threadManager: IThreadManager;
  readonly productAnalyticsService: IProductAnalyticsService;
  readonly moderationOutcomeService?: IModerationOutcomeService;
  readonly moderationQueueService?: IModerationQueueService;
  readonly roleQuarantineService?: IRoleQuarantineService;
  readonly captchaChallengeRepository?: ICaptchaChallengeRepository;
  readonly detectionEventsRepository?: IDetectionEventsRepository;
  readonly roleGateService?: IRoleGateService;
  readonly actions: Pick<
    UserModerationService,
    'performDiscordMemberBan' | 'finalizeSuccessfulMemberBan'
  >;
}
