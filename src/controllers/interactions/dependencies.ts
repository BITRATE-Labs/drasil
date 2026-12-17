import type { BotApplication } from '../../application/createBotApplication';
import { IReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import { IModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import { Client } from 'discord.js';
import { INotificationManager } from '../../services/NotificationManager';
import { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { IDetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { IAdminActionRepository } from '../../repositories/AdminActionRepository';
import { IConfigService } from '../../config/ConfigService';
import { ReportInteractionHandler } from '../ReportInteractionHandler';
import { SetupVerificationModalHandler } from '../SetupVerificationModalHandler';
import { IRoleGateService } from '../../services/RoleGateService';
import { IAccountQuarantineService } from '../../services/AccountQuarantineService';
import type { ICaptchaChallengeService } from '../../services/CaptchaChallengeService';

export interface InteractionDependencies {
  readonly client: Client;
  readonly notificationManager: INotificationManager;
  readonly configService: IConfigService;
  readonly verificationEventRepository: IVerificationEventRepository;
  readonly adminActionRepository: IAdminActionRepository;
  readonly reportInteractionHandler: ReportInteractionHandler;
  readonly setupVerificationModalHandler: SetupVerificationModalHandler;
  readonly roleGateService?: IRoleGateService;
  readonly detectionEventsRepository?: IDetectionEventsRepository;
  readonly accountQuarantineService?: IAccountQuarantineService;
  readonly captchaChallengeService?: ICaptchaChallengeService;
  readonly application?: BotApplication;
  readonly actionRequests?: IModerationActionRequestRepository;
  readonly reportIntakes?: IReportIntakeRepository;
}
