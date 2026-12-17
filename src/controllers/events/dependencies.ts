import { MessageScamShadow } from '../../services/MessageScamShadow';
import { WelcomeMessageCleanupService } from '../../services/WelcomeMessageCleanupService';
import { IReportMemberDirectory } from '../../services/ReportMemberDirectory';
import { Client } from 'discord.js';
import { IDetectionOrchestrator } from '../../services/DetectionOrchestrator';
import { INotificationManager } from '../../services/NotificationManager';
import { IConfigService } from '../../config/ConfigService';
import { ISecurityActionService } from '../../services/SecurityActionService';
import { IInteractionHandler } from '../InteractionHandler';
import { ICommandHandler } from '../CommandHandler';
import { IVerificationThreadAnalysisService } from '../../services/VerificationThreadAnalysisService';
import { IProductAnalyticsService } from '../../services/ProductAnalyticsService';
import { type GlobalMessageWatchlistEntry } from '../../repositories/types';
import { ISetupDiagnosticsService } from '../../services/SetupDiagnosticsService';
import { IReportIntakeService } from '../../services/ReportIntakeService';
import { IReportIntakeAgentService } from '../../services/ReportIntakeAgentService';
import { ICaseReviewReminderService } from '../../services/CaseReviewReminderService';
import { IMessageContextRepository } from '../../repositories/MessageContextRepository';
import { IUserModerationService } from '../../services/UserModerationService';
import { IModerationQueueService } from '../../services/ModerationQueueService';
import { ICaseRoleReleaseReconciliationService } from '../../services/CaseRoleReleaseReconciliationService';
import { IRoleQuarantineService } from '../../services/RoleQuarantineService';
import { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import type { IGlobalMessageWatchlistRepository } from '../../repositories/GlobalMessageWatchlistRepository';
import { IActiveAccountQuarantineCache } from '../../services/ActiveAccountQuarantineCache';

export class EventState {
  configInitializePromise: Promise<void> | null = null;
  lastMessageContextPruneAt = 0;
  globalMessageWatchlistCache: readonly GlobalMessageWatchlistEntry[] = [];
  globalMessageWatchlistLoadedAt = 0;
  globalMessageWatchlistRetryAfter = 0;
  globalMessageWatchlistHasLoaded = false;
  globalMessageWatchlistLoadPromise: Promise<readonly GlobalMessageWatchlistEntry[]> | null = null;
}

export interface EventDependencies {
  readonly client: Client;
  readonly detectionOrchestrator: IDetectionOrchestrator;
  readonly notificationManager: INotificationManager;
  readonly configService: IConfigService;
  readonly securityActionService: ISecurityActionService;
  readonly commandHandler: ICommandHandler;
  readonly interactionHandler: IInteractionHandler;
  readonly verificationThreadAnalysisService: IVerificationThreadAnalysisService;
  readonly productAnalyticsService: IProductAnalyticsService;
  readonly setupDiagnosticsService?: ISetupDiagnosticsService;
  readonly reportIntakeService?: IReportIntakeService;
  readonly reportIntakeAgentService?: IReportIntakeAgentService;
  readonly caseReviewReminderService?: ICaseReviewReminderService;
  readonly messageContextRepository?: IMessageContextRepository;
  readonly userModerationService?: IUserModerationService;
  readonly moderationQueueService?: IModerationQueueService;
  readonly caseRoleReleaseReconciliationService?: ICaseRoleReleaseReconciliationService;
  readonly roleQuarantineService?: IRoleQuarantineService;
  readonly verificationEventRepository?: IVerificationEventRepository;
  readonly globalMessageWatchlistRepository?: IGlobalMessageWatchlistRepository;
  readonly serverConfigWarmups: Set<string>;
  readonly manualIntakeTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly pendingMessageSenders: Map<string, Set<string>>;
  readonly activeQuarantineCache: IActiveAccountQuarantineCache;
  readonly messageScamShadow: MessageScamShadow;
  readonly reportMemberDirectory?: IReportMemberDirectory;
  readonly welcomeCleanup?: WelcomeMessageCleanupService;
  readonly state: EventState;
}
