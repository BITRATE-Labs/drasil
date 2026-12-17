import { type ReportActions } from '@drasil/application';
import { ButtonInteraction, Client } from 'discord.js';
import { IConfigService } from '../../config/ConfigService';
import { DiscordUserResolver } from '../../services/DiscordUserResolver';
import { IReportIntakeService } from '../../services/ReportIntakeService';
import { ReportSubmissionService } from '../../services/ReportSubmissionService';
import { IThreadManager } from '../../services/ThreadManager';
import type { ReportInteractionHandler } from '../ReportInteractionHandler';

export interface ReportInteractionDependencies {
  readonly userResolver: DiscordUserResolver;
  readonly client: Client;
  readonly reportSubmissionService: ReportSubmissionService;
  readonly configService: IConfigService;
  readonly threadManager: IThreadManager;
  readonly reportIntakeService?: IReportIntakeService;
  readonly showReportBan?: (interaction: ButtonInteraction, intakeId: string) => Promise<void>;
  readonly reports?: ReportActions;
  readonly actions: Pick<ReportInteractionHandler, 'handleReportIntakeReject'>;
}
