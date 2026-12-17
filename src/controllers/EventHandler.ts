import { MessageScamShadow } from '../services/MessageScamShadow';
import { WelcomeMessageCleanupService } from '../services/WelcomeMessageCleanupService';
import { isInLocalGuildScope } from '../localGuildScope';
import { IReportMemberDirectory } from '../services/ReportMemberDirectory';
import {
  Client,
  GuildBan,
  Message,
  GuildMember,
  PartialGuildMember,
  Interaction,
  Guild,
  Events,
  type PartialMessage,
} from 'discord.js';
import * as dotenv from 'dotenv';
import { injectable, inject, optional } from 'inversify';
import { DetectionResult, IDetectionOrchestrator } from '../services/DetectionOrchestrator';
import { INotificationManager } from '../services/NotificationManager';
import { IConfigService } from '../config/ConfigService';
import { ISecurityActionService } from '../services/SecurityActionService';
import { TYPES } from '../di/symbols';
import { IInteractionHandler } from './InteractionHandler';
import { ICommandHandler } from './CommandHandler';
import { IVerificationThreadAnalysisService } from '../services/VerificationThreadAnalysisService';
import { DetectionResponseSettings } from '../utils/detectionResponseSettings';
import {
  IProductAnalyticsService,
  NOOP_PRODUCT_ANALYTICS_SERVICE,
} from '../services/ProductAnalyticsService';
import { type Server, type VerificationEvent } from '../repositories/types';
import {
  ISetupDiagnosticsService,
  SetupDiagnosticReport,
} from '../services/SetupDiagnosticsService';
import { IReportIntakeService } from '../services/ReportIntakeService';
import { IReportIntakeAgentService } from '../services/ReportIntakeAgentService';
import { ICaseReviewReminderService } from '../services/CaseReviewReminderService';
import { IMessageContextRepository } from '../repositories/MessageContextRepository';
import { IUserModerationService } from '../services/UserModerationService';
import { IModerationQueueService } from '../services/ModerationQueueService';
import { ICaseRoleReleaseReconciliationService } from '../services/CaseRoleReleaseReconciliationService';
import { IRoleQuarantineService } from '../services/RoleQuarantineService';
import { IVerificationEventRepository } from '../repositories/VerificationEventRepository';
import type { IGlobalMessageWatchlistRepository } from '../repositories/GlobalMessageWatchlistRepository';
import {
  ActiveAccountQuarantineCache,
  IActiveAccountQuarantineCache,
} from '../services/ActiveAccountQuarantineCache';
import { EventState, type EventDependencies } from './events/dependencies';
import { handleReady, handleInteraction } from './events/lifecycle';
import { handleMessage } from './events/memberMessages';
import { handleAutomaticDetection } from './events/detection';
import { handleGuildMemberAdd, handleGuildMemberUpdate } from './events/membership';
import {
  enforceActiveCaseRoleQuarantine,
  recordParkedQuarantineBreach,
  findEnforcedActiveCase,
} from './events/quarantine';
import { handleGuildBanAdd, handleGuildMemberRemove } from './events/enforcement';
import {
  handleGuildCreate,
  handleGuildDelete,
  maybeSendDetectionSetupWarning,
} from './events/guildSetup';

// Load environment variables
dotenv.config();

/**
 * Interface for the Bot class
 */
export interface IEventHandler {
  setupEventHandlers(): Promise<void>;
}

@injectable()
export class EventHandler implements IEventHandler {
  private client: Client;
  private detectionOrchestrator: IDetectionOrchestrator;
  private notificationManager: INotificationManager;
  private configService: IConfigService;
  private securityActionService: ISecurityActionService;
  private commandHandler: ICommandHandler;
  private interactionHandler: IInteractionHandler;
  private verificationThreadAnalysisService: IVerificationThreadAnalysisService;
  private productAnalyticsService: IProductAnalyticsService;
  private setupDiagnosticsService?: ISetupDiagnosticsService;
  private reportIntakeService?: IReportIntakeService;
  private reportIntakeAgentService?: IReportIntakeAgentService;
  private caseReviewReminderService?: ICaseReviewReminderService;
  private messageContextRepository?: IMessageContextRepository;
  private userModerationService?: IUserModerationService;
  private moderationQueueService?: IModerationQueueService;
  private caseRoleReleaseReconciliationService?: ICaseRoleReleaseReconciliationService;
  private roleQuarantineService?: IRoleQuarantineService;
  private verificationEventRepository?: IVerificationEventRepository;
  private globalMessageWatchlistRepository?: IGlobalMessageWatchlistRepository;

  private serverConfigWarmups: Set<string> = new Set();

  private manualIntakeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private readonly pendingMessageSenders = new Map<string, Set<string>>();
  private activeQuarantineCache: IActiveAccountQuarantineCache;

  private readonly messageScamShadow = new MessageScamShadow();
  private readonly state = new EventState();

  constructor(
    @inject(TYPES.DiscordClient) client: Client,
    @inject(TYPES.DetectionOrchestrator) detectionOrchestrator: IDetectionOrchestrator,
    @inject(TYPES.NotificationManager) notificationManager: INotificationManager,
    @inject(TYPES.ConfigService) configService: IConfigService,
    @inject(TYPES.SecurityActionService) securityActionService: ISecurityActionService,
    @inject(TYPES.CommandHandler) commandHandler: ICommandHandler,
    @inject(TYPES.InteractionHandler) interactionHandler: IInteractionHandler,
    @inject(TYPES.VerificationThreadAnalysisService)
    verificationThreadAnalysisService: IVerificationThreadAnalysisService,
    @inject(TYPES.ProductAnalyticsService)
    @optional()
    productAnalyticsService?: IProductAnalyticsService,
    @inject(TYPES.SetupDiagnosticsService)
    @optional()
    setupDiagnosticsService?: ISetupDiagnosticsService,
    @inject(TYPES.ReportIntakeService)
    @optional()
    reportIntakeService?: IReportIntakeService,
    @inject(TYPES.ReportIntakeAgentService)
    @optional()
    reportIntakeAgentService?: IReportIntakeAgentService,
    @inject(TYPES.CaseReviewReminderService)
    @optional()
    caseReviewReminderService?: ICaseReviewReminderService,
    @inject(TYPES.MessageContextRepository)
    @optional()
    messageContextRepository?: IMessageContextRepository,
    @inject(TYPES.UserModerationService)
    @optional()
    userModerationService?: IUserModerationService,
    @inject(TYPES.ModerationQueueService)
    @optional()
    moderationQueueService?: IModerationQueueService,
    @inject(TYPES.RoleQuarantineService)
    @optional()
    roleQuarantineService?: IRoleQuarantineService,
    @inject(TYPES.VerificationEventRepository)
    @optional()
    verificationEventRepository?: IVerificationEventRepository,
    @inject(TYPES.GlobalMessageWatchlistRepository)
    @optional()
    globalMessageWatchlistRepository?: IGlobalMessageWatchlistRepository,
    @inject(TYPES.CaseRoleReleaseReconciliationService)
    @optional()
    caseRoleReleaseReconciliationService?: ICaseRoleReleaseReconciliationService,
    @inject(TYPES.ActiveAccountQuarantineCache)
    @optional()
    activeQuarantineCache?: IActiveAccountQuarantineCache,
    @inject(TYPES.ReportMemberDirectory)
    @optional()
    private reportMemberDirectory?: IReportMemberDirectory,
    @inject(TYPES.WelcomeMessageCleanupService)
    @optional()
    private readonly welcomeCleanup?: WelcomeMessageCleanupService
  ) {
    this.client = client;
    this.detectionOrchestrator = detectionOrchestrator;
    this.notificationManager = notificationManager;
    this.configService = configService;
    this.securityActionService = securityActionService;
    this.commandHandler = commandHandler;
    this.interactionHandler = interactionHandler;
    this.verificationThreadAnalysisService = verificationThreadAnalysisService;
    this.productAnalyticsService = productAnalyticsService ?? NOOP_PRODUCT_ANALYTICS_SERVICE;
    this.setupDiagnosticsService = setupDiagnosticsService;
    this.reportIntakeService = reportIntakeService;
    this.reportIntakeAgentService = reportIntakeAgentService;
    this.caseReviewReminderService = caseReviewReminderService;
    this.messageContextRepository = messageContextRepository;
    this.userModerationService = userModerationService;
    this.moderationQueueService = moderationQueueService;
    this.roleQuarantineService = roleQuarantineService;
    this.verificationEventRepository = verificationEventRepository;
    this.globalMessageWatchlistRepository = globalMessageWatchlistRepository;
    this.caseRoleReleaseReconciliationService = caseRoleReleaseReconciliationService;
    this.activeQuarantineCache = activeQuarantineCache ?? new ActiveAccountQuarantineCache();
  }

  public async setupEventHandlers(): Promise<void> {
    // Member events depend on SDK cache presence; raw dispatches also cover uncached members.
    this.client.on(Events.Raw, (packet: unknown) => {
      if (!packet || typeof packet !== 'object' || !('t' in packet) || !('d' in packet)) return;
      if (
        packet.t !== 'GUILD_MEMBER_ADD' &&
        packet.t !== 'GUILD_MEMBER_UPDATE' &&
        packet.t !== 'GUILD_MEMBER_REMOVE'
      )
        return;
      const data = packet.d;
      if (
        data &&
        typeof data === 'object' &&
        'guild_id' in data &&
        typeof data.guild_id === 'string'
      ) {
        if (isInLocalGuildScope({ guildId: data.guild_id }))
          this.reportMemberDirectory?.invalidate(data.guild_id);
      }
    });
    this.client.on(Events.UserUpdate, () => this.reportMemberDirectory?.invalidate());
    this.client.on(Events.ShardDisconnect, () => this.reportMemberDirectory?.invalidate());
    this.client.on(Events.ShardReconnecting, () => this.reportMemberDirectory?.invalidate());
    this.client.on(Events.Invalidated, () => this.reportMemberDirectory?.invalidate());
    this.client.on(Events.GuildUnavailable, (guild) =>
      this.reportMemberDirectory?.invalidate(guild.id)
    );
    // Ready-time initialization is critical startup work and intentionally remains outside the
    // recoverable operational event boundary.
    this.client.on(Events.ClientReady, this.handleReady.bind(this));
    this.client.on(
      Events.MessageCreate,
      this.createRecoverableEventHandler(Events.MessageCreate, this.handleMessage.bind(this))
    );
    this.client.on(
      Events.MessageUpdate,
      this.createRecoverableEventHandler(
        Events.MessageUpdate,
        async (_previous, message: Message | PartialMessage) => {
          await this.reportIntakeService?.handleThreadMessageUpdate(message);
        }
      )
    );
    this.client.on(
      Events.MessageDelete,
      this.createRecoverableEventHandler(
        Events.MessageDelete,
        async (message: Message | PartialMessage) => {
          if (!message.guildId) return;
          await this.reportIntakeService?.handleThreadMessageDelete({
            guildId: message.guildId,
            threadId: message.channelId,
            messageId: message.id,
          });
        }
      )
    );
    this.client.on(
      Events.GuildMemberAdd,
      this.createRecoverableEventHandler(
        Events.GuildMemberAdd,
        this.handleGuildMemberAdd.bind(this)
      )
    );
    this.client.on(
      Events.GuildMemberUpdate,
      this.createRecoverableEventHandler(
        Events.GuildMemberUpdate,
        this.handleGuildMemberUpdate.bind(this)
      )
    );
    this.client.on(
      Events.GuildMemberRemove,
      this.createRecoverableEventHandler(
        Events.GuildMemberRemove,
        this.handleGuildMemberRemove.bind(this)
      )
    );
    this.client.on(
      Events.GuildBanAdd,
      this.createRecoverableEventHandler(Events.GuildBanAdd, this.handleGuildBanAdd.bind(this))
    );
    this.client.on(
      Events.InteractionCreate,
      this.createRecoverableEventHandler(
        Events.InteractionCreate,
        this.handleInteraction.bind(this)
      )
    );
    this.client.on(
      Events.GuildCreate,
      this.createRecoverableEventHandler(Events.GuildCreate, this.handleGuildCreate.bind(this))
    );
    this.client.on(
      Events.GuildDelete,
      this.createRecoverableEventHandler(Events.GuildDelete, this.handleGuildDelete.bind(this))
    );
  }

  private createRecoverableEventHandler<TArguments extends unknown[]>(
    eventName: string,
    handler: (...args: TArguments) => Promise<void>
  ): (...args: TArguments) => Promise<void> {
    return async (...args: TArguments): Promise<void> => {
      try {
        const subject =
          eventName === Events.MessageUpdate || eventName === Events.GuildMemberUpdate
            ? args[1]
            : args[0];
        if (!isInLocalGuildScope(subject)) return;
        await handler(...args);
      } catch (error) {
        console.error(`Unexpected error in recoverable Discord event "${eventName}":`, error);
      }
    };
  }

  private get dependencies(): EventDependencies {
    return {
      client: this.client,
      detectionOrchestrator: this.detectionOrchestrator,
      notificationManager: this.notificationManager,
      configService: this.configService,
      securityActionService: this.securityActionService,
      commandHandler: this.commandHandler,
      interactionHandler: this.interactionHandler,
      verificationThreadAnalysisService: this.verificationThreadAnalysisService,
      productAnalyticsService: this.productAnalyticsService,
      setupDiagnosticsService: this.setupDiagnosticsService,
      reportIntakeService: this.reportIntakeService,
      reportIntakeAgentService: this.reportIntakeAgentService,
      caseReviewReminderService: this.caseReviewReminderService,
      messageContextRepository: this.messageContextRepository,
      userModerationService: this.userModerationService,
      moderationQueueService: this.moderationQueueService,
      caseRoleReleaseReconciliationService: this.caseRoleReleaseReconciliationService,
      roleQuarantineService: this.roleQuarantineService,
      verificationEventRepository: this.verificationEventRepository,
      globalMessageWatchlistRepository: this.globalMessageWatchlistRepository,
      serverConfigWarmups: this.serverConfigWarmups,
      manualIntakeTimers: this.manualIntakeTimers,
      pendingMessageSenders: this.pendingMessageSenders,
      activeQuarantineCache: this.activeQuarantineCache,
      messageScamShadow: this.messageScamShadow,
      reportMemberDirectory: this.reportMemberDirectory,
      welcomeCleanup: this.welcomeCleanup,
      state: this.state,
    };
  }

  private handleReady(): Promise<void> {
    return handleReady(this.dependencies);
  }

  private handleInteraction(interaction: Interaction): Promise<void> {
    return handleInteraction(this.dependencies, interaction);
  }

  private handleMessage(message: Message): Promise<void> {
    return handleMessage(this.dependencies, message);
  }

  private handleAutomaticDetection(
    member: GuildMember,
    detectionResult: DetectionResult,
    responseSettings: DetectionResponseSettings,
    actionThreshold: number,
    sourceMessage?: Message
  ): Promise<void> {
    return handleAutomaticDetection(
      this.dependencies,
      member,
      detectionResult,
      responseSettings,
      actionThreshold,
      sourceMessage
    );
  }

  private handleGuildMemberAdd(member: GuildMember): Promise<void> {
    return handleGuildMemberAdd(this.dependencies, member);
  }

  private handleGuildMemberUpdate(
    oldMember: GuildMember | PartialGuildMember,
    newMember: GuildMember
  ): Promise<void> {
    return handleGuildMemberUpdate(this.dependencies, oldMember, newMember);
  }

  private enforceActiveCaseRoleQuarantine(
    oldMember: GuildMember | PartialGuildMember,
    newMember: GuildMember,
    serverConfig: Server
  ): Promise<void> {
    return enforceActiveCaseRoleQuarantine(this.dependencies, oldMember, newMember, serverConfig);
  }

  private recordParkedQuarantineBreach(message: Message): Promise<void> {
    return recordParkedQuarantineBreach(this.dependencies, message);
  }

  private findEnforcedActiveCase(
    userId: string,
    serverId: string
  ): Promise<VerificationEvent | null> {
    return findEnforcedActiveCase(this.dependencies, userId, serverId);
  }

  private handleGuildBanAdd(ban: GuildBan): Promise<void> {
    return handleGuildBanAdd(this.dependencies, ban);
  }

  private handleGuildMemberRemove(member: GuildMember | PartialGuildMember): Promise<void> {
    return handleGuildMemberRemove(this.dependencies, member);
  }

  private handleGuildCreate(guild: Guild): Promise<void> {
    return handleGuildCreate(this.dependencies, guild);
  }

  private handleGuildDelete(guild: Guild): Promise<void> {
    return handleGuildDelete(this.dependencies, guild);
  }

  private maybeSendDetectionSetupWarning(
    guild: Guild,
    knownConfig?: Server,
    knownReport?: SetupDiagnosticReport
  ): Promise<void> {
    return maybeSendDetectionSetupWarning(this.dependencies, guild, knownConfig, knownReport);
  }
}
