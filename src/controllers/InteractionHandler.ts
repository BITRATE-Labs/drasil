import type { BotApplication } from '../application/createBotApplication';
import { IReportIntakeRepository } from '../repositories/ReportIntakeRepository';
import { IModerationActionRequestRepository } from '../repositories/ModerationActionRequestRepository';
import {
  Client,
  ButtonInteraction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';
import * as dotenv from 'dotenv';
import { injectable, inject, optional } from 'inversify';
import { INotificationManager } from '../services/NotificationManager';
import { TYPES } from '../di/symbols';
import 'reflect-metadata';
import { IUserModerationService } from '../services/UserModerationService';
import { IVerificationEventRepository } from '../repositories/VerificationEventRepository';
import { IDetectionEventsRepository } from '../repositories/DetectionEventsRepository';
import { IServerMemberRepository } from '../repositories/ServerMemberRepository';
import { IThreadManager } from '../services/ThreadManager';
import { IAdminActionRepository } from '../repositories/AdminActionRepository';
import { ISecurityActionService } from '../services/SecurityActionService';
import { IConfigService } from '../config/ConfigService';
import { ISetupDiagnosticsService } from '../services/SetupDiagnosticsService';
import { IReportIntakeService } from '../services/ReportIntakeService';
import { IProductAnalyticsService } from '../services/ProductAnalyticsService';
import { ReportSubmissionService } from '../services/ReportSubmissionService';
import { type ParsedAdminActionCustomId } from '../utils/adminActionCustomIds';
import { ReportInteractionHandler } from './ReportInteractionHandler';
import { SetupVerificationModalHandler } from './SetupVerificationModalHandler';
import { IRoleGateService } from '../services/RoleGateService';
import { IAccountQuarantineService } from '../services/AccountQuarantineService';
import type { ICaptchaChallengeService } from '../services/CaptchaChallengeService';
import { showReportBanModal } from './interactions/moderationForms';
import type { InteractionDependencies } from './interactions/dependencies';
import {
  handleButtonInteraction,
  handleStringSelectMenuInteraction,
} from './interactions/buttonRouter';
import { truncateSelectText } from './interactions/presentation';
import {
  getAdminActionConfirmation,
  showAdminActionConfirmation,
} from './interactions/confirmations';
import { buildAccountQuarantineConfirmationMessage } from './interactions/quarantine';
import { handleModalSubmit } from './interactions/modalRouter';

// Load environment variables
dotenv.config();

/**
 * Interface for the Bot class
 */
export interface IInteractionHandler {
  /**
   * Handle a button interaction
   */
  handleButtonInteraction(interaction: ButtonInteraction): Promise<void>;

  handleStringSelectMenuInteraction(interaction: StringSelectMenuInteraction): Promise<void>;

  /**
   * Handle a modal submission interaction
   */
  handleModalSubmit(interaction: ModalSubmitInteraction): Promise<void>; // Added
}

@injectable()
export class InteractionHandler implements IInteractionHandler {
  private client: Client;
  private notificationManager: INotificationManager;
  private userModerationService: IUserModerationService;
  private securityActionService: ISecurityActionService;
  private configService: IConfigService;

  // TODO: Handlers calling a repository is a smell, and should be improved
  private verificationEventRepository: IVerificationEventRepository;
  private serverMemberRepository?: IServerMemberRepository;
  private threadManager: IThreadManager;
  private adminActionRepository: IAdminActionRepository;
  private reportInteractionHandler: ReportInteractionHandler;
  private setupVerificationModalHandler: SetupVerificationModalHandler;
  private roleGateService?: IRoleGateService;
  private detectionEventsRepository?: IDetectionEventsRepository;
  private accountQuarantineService?: IAccountQuarantineService;
  private captchaChallengeService?: ICaptchaChallengeService;

  constructor(
    @inject(TYPES.DiscordClient) client: Client,
    @inject(TYPES.NotificationManager) notificationManager: INotificationManager,
    @inject(TYPES.UserModerationService) userModerationService: IUserModerationService,
    @inject(TYPES.SecurityActionService) securityActionService: ISecurityActionService,
    @inject(TYPES.ConfigService) configService: IConfigService,
    @inject(TYPES.VerificationEventRepository)
    verificationEventRepository: IVerificationEventRepository,
    @inject(TYPES.ThreadManager) threadManager: IThreadManager,
    @inject(TYPES.AdminActionRepository) adminActionRepository: IAdminActionRepository,
    @inject(TYPES.SetupDiagnosticsService)
    @optional()
    setupDiagnosticsService?: ISetupDiagnosticsService,
    @inject(TYPES.ReportIntakeService)
    @optional()
    reportIntakeService?: IReportIntakeService,
    @inject(TYPES.ProductAnalyticsService)
    @optional()
    productAnalyticsService?: IProductAnalyticsService,
    @inject(TYPES.ServerMemberRepository)
    @optional()
    serverMemberRepository?: IServerMemberRepository,
    @inject(TYPES.BotApplication)
    @optional()
    private readonly application?: BotApplication,
    @inject(TYPES.RoleGateService)
    @optional()
    roleGateService?: IRoleGateService,
    @inject(TYPES.DetectionEventsRepository)
    @optional()
    detectionEventsRepository?: IDetectionEventsRepository,
    @inject(TYPES.AccountQuarantineService)
    @optional()
    accountQuarantineService?: IAccountQuarantineService,
    @inject(TYPES.CaptchaChallengeService)
    @optional()
    captchaChallengeService?: ICaptchaChallengeService,
    @inject(TYPES.ModerationActionRequestRepository)
    @optional()
    private readonly actionRequests?: IModerationActionRequestRepository,
    @inject(TYPES.ReportIntakeRepository)
    @optional()
    private readonly reportIntakes?: IReportIntakeRepository
  ) {
    this.client = client;
    this.notificationManager = notificationManager;
    this.userModerationService = userModerationService;
    this.securityActionService = securityActionService;
    this.configService = configService;
    this.verificationEventRepository = verificationEventRepository;
    this.serverMemberRepository = serverMemberRepository;
    this.threadManager = threadManager;
    this.adminActionRepository = adminActionRepository;
    this.roleGateService = roleGateService;
    this.detectionEventsRepository = detectionEventsRepository;
    this.accountQuarantineService = accountQuarantineService;
    this.captchaChallengeService = captchaChallengeService;
    const reportSubmissionService = new ReportSubmissionService(
      this.configService,
      this.securityActionService
    );
    this.reportInteractionHandler = new ReportInteractionHandler(
      this.client,
      reportSubmissionService,
      this.configService,
      this.threadManager,
      reportIntakeService,
      (interaction, intakeId) => showReportBanModal(this.dependencies, interaction, intakeId),
      application?.reports
    );
    this.setupVerificationModalHandler = new SetupVerificationModalHandler(
      this.client,
      setupDiagnosticsService,
      application
    );
  }

  private get dependencies(): InteractionDependencies {
    return {
      client: this.client,
      notificationManager: this.notificationManager,
      configService: this.configService,
      verificationEventRepository: this.verificationEventRepository,
      adminActionRepository: this.adminActionRepository,
      reportInteractionHandler: this.reportInteractionHandler,
      setupVerificationModalHandler: this.setupVerificationModalHandler,
      roleGateService: this.roleGateService,
      detectionEventsRepository: this.detectionEventsRepository,
      accountQuarantineService: this.accountQuarantineService,
      captchaChallengeService: this.captchaChallengeService,
      application: this.application,
      actionRequests: this.actionRequests,
      reportIntakes: this.reportIntakes,
    };
  }

  public handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
    return handleButtonInteraction(this.dependencies, interaction);
  }

  public handleStringSelectMenuInteraction(
    interaction: StringSelectMenuInteraction
  ): Promise<void> {
    return handleStringSelectMenuInteraction(this.dependencies, interaction);
  }

  private truncateSelectText(value: string, maxLength: number): string {
    return truncateSelectText(value, maxLength);
  }

  private showAdminActionConfirmation(
    interaction: ButtonInteraction,
    parsed: ParsedAdminActionCustomId,
    confirmation: NonNullable<ReturnType<typeof getAdminActionConfirmation>>,
    options?: { update?: boolean }
  ): Promise<void> {
    return showAdminActionConfirmation(
      this.dependencies,
      interaction,
      parsed,
      confirmation,
      options
    );
  }

  private buildAccountQuarantineConfirmationMessage(
    interaction: ButtonInteraction,
    parsed: ParsedAdminActionCustomId,
    baseMessage: string
  ): Promise<{
    readonly message: string;
    readonly verificationEventId: string | null;
    readonly confirmationFingerprint: string | null;
  }> {
    return buildAccountQuarantineConfirmationMessage(
      this.dependencies,
      interaction,
      parsed,
      baseMessage
    );
  }

  public handleModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
    return handleModalSubmit(this.dependencies, interaction);
  }
}
