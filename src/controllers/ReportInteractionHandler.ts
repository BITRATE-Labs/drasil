import { type ReportActions } from '@drasil/application';
import { ButtonInteraction, Client, ModalSubmitInteraction } from 'discord.js';
import { IConfigService } from '../config/ConfigService';
import { DiscordUserResolver } from '../services/DiscordUserResolver';
import { IReportIntakeService } from '../services/ReportIntakeService';
import { ReportSubmissionService } from '../services/ReportSubmissionService';
import { IThreadManager } from '../services/ThreadManager';
import { isReportIntakeAdminActionCustomId } from '../utils/reportIntakeAdminActions';
import type { ReportInteractionDependencies } from './reportInteractions/dependencies';
import {
  handleReportUserInitiate,
  handleReportMessageModalSubmit,
  handleReportUserModalSubmit,
} from './reportInteractions/submissions';
import {
  handleReportIntakeConfirm,
  handleReportIntakeReject,
  isReportIntakeConfirmCustomId,
} from './reportInteractions/confirmations';
import {
  handleReportIntakeAdminAction,
  handleReportIntakeReviewModal,
} from './reportInteractions/adminActions';

export class ReportInteractionHandler {
  private readonly userResolver: DiscordUserResolver;

  public constructor(
    private readonly client: Client,
    private readonly reportSubmissionService: ReportSubmissionService,
    private readonly configService: IConfigService,
    private readonly threadManager: IThreadManager,
    private readonly reportIntakeService?: IReportIntakeService,
    private readonly showReportBan?: (
      interaction: ButtonInteraction,
      intakeId: string
    ) => Promise<void>,
    private readonly reports?: ReportActions
  ) {
    this.userResolver = new DiscordUserResolver(client);
  }

  private get dependencies(): ReportInteractionDependencies {
    return {
      userResolver: this.userResolver,
      client: this.client,
      reportSubmissionService: this.reportSubmissionService,
      configService: this.configService,
      threadManager: this.threadManager,
      reportIntakeService: this.reportIntakeService,
      showReportBan: this.showReportBan,
      reports: this.reports,
      actions: this,
    };
  }

  public handleReportUserInitiate(interaction: ButtonInteraction): Promise<void> {
    return handleReportUserInitiate(this.dependencies, interaction);
  }

  public handleReportIntakeConfirm(
    interaction: ButtonInteraction,
    customId: string
  ): Promise<void> {
    return handleReportIntakeConfirm(this.dependencies, interaction, customId);
  }

  public handleReportIntakeReject(interaction: ButtonInteraction, customId: string): Promise<void> {
    return handleReportIntakeReject(this.dependencies, interaction, customId);
  }

  public isReportIntakeAdminActionCustomId(customId: string): boolean {
    return isReportIntakeAdminActionCustomId(customId);
  }

  public handleReportIntakeAdminAction(
    interaction: ButtonInteraction,
    customId: string
  ): Promise<void> {
    return handleReportIntakeAdminAction(this.dependencies, interaction, customId);
  }

  public handleReportIntakeReviewModal(interaction: ModalSubmitInteraction): Promise<void> {
    return handleReportIntakeReviewModal(this.dependencies, interaction);
  }

  public handleReportMessageModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
    return handleReportMessageModalSubmit(this.dependencies, interaction);
  }

  public handleReportUserModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
    return handleReportUserModalSubmit(this.dependencies, interaction);
  }

  public isReportIntakeConfirmCustomId(customId: string): boolean {
    return isReportIntakeConfirmCustomId(customId);
  }
}

export {
  REPORT_USER_INITIATE_CUSTOM_ID,
  REPORT_USER_TYPED_MODAL_ID,
} from './reportInteractions/contracts';
