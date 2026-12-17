import type { BotApplication } from '../application/createBotApplication';
import { ChatInputCommandInteraction } from 'discord.js';
import { IConfigService } from '../config/ConfigService';
import { IHeuristicService } from '../services/HeuristicService';
import { IProductAnalyticsService } from '../services/ProductAnalyticsService';
import { IModerationQueueService } from '../services/ModerationQueueService';
import type { ConfigurationDependencies } from './configuration/dependencies';
import {
  handleRoleGateConfigCommand,
  handleRoleQuarantineConfigCommand,
  handleManualIntakeConfigCommand,
} from './configuration/rolePolicy';
import {
  handleCaseQueueConfigCommand,
  handleCaseStaffConfigCommand,
  handleCaseReviewConfigCommand,
} from './configuration/caseManagement';
import { handleDetectionConfigCommand } from './configuration/detection';
import { handleReportConfigCommand, handleAnalyticsConfigCommand } from './configuration/reporting';
import {
  handleVerificationConfigCommand,
  handleHeuristicConfigCommand,
} from './configuration/verification';

export class ConfigSubcommandHandler {
  public constructor(
    private readonly configService: IConfigService,
    private readonly heuristicService: IHeuristicService,
    private readonly productAnalyticsService: IProductAnalyticsService,
    private readonly moderationQueueService?: IModerationQueueService,
    private readonly application?: BotApplication
  ) {}

  private get dependencies(): ConfigurationDependencies {
    return {
      configService: this.configService,
      productAnalyticsService: this.productAnalyticsService,
      application: this.application,
    };
  }

  public handleRoleGateConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleRoleGateConfigCommand(this.dependencies, interaction, guildId);
  }

  public handleRoleQuarantineConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleRoleQuarantineConfigCommand(this.dependencies, interaction, guildId);
  }

  public handleCaseQueueConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleCaseQueueConfigCommand(this.dependencies, interaction, guildId);
  }

  public handleManualIntakeConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleManualIntakeConfigCommand(this.dependencies, interaction, guildId);
  }

  public handleDetectionConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleDetectionConfigCommand(this.dependencies, interaction, guildId);
  }

  public handleCaseStaffConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleCaseStaffConfigCommand(this.dependencies, interaction, guildId);
  }

  public handleCaseReviewConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleCaseReviewConfigCommand(this.dependencies, interaction, guildId);
  }

  public handleReportConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleReportConfigCommand(this.dependencies, interaction, guildId);
  }

  public handleAnalyticsConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleAnalyticsConfigCommand(this.dependencies, interaction, guildId);
  }

  public handleVerificationConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleVerificationConfigCommand(this.dependencies, interaction, guildId);
  }

  public handleHeuristicConfigCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> {
    return handleHeuristicConfigCommand(this.dependencies, interaction, guildId);
  }
}
