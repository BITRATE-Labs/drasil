import { IReportIntakePresentationService } from './ReportIntakePresentationService';
import { Message, type PartialMessage } from 'discord.js';
import { injectable, inject, optional } from 'inversify';
import { IConfigService } from '../config/ConfigService';
import { TYPES } from '../di/symbols';
import { IReportIntakeRepository } from '../repositories/ReportIntakeRepository';
import { IServerMemberRepository } from '../repositories/ServerMemberRepository';
import { IServerRepository } from '../repositories/ServerRepository';
import { ReportIntake, ReportPresentationClaim } from '../repositories/types';
import { IUserRepository } from '../repositories/UserRepository';
import type { IThreadManager } from './ThreadManager';
import { IReportCandidateService } from './ReportCandidateService';
import { IModerationQueueService } from './ModerationQueueService';
import type {
  ConfirmCandidateInput,
  ConfirmationResult,
  RejectCandidatesInput,
  RejectionResult,
  CloseIntakeInput,
  AgentAnalysis,
  IReportIntakeService,
  OpenReportIntakeInput,
  ReportIntakeCloseResult,
} from './reportIntake/contracts';
import type { ReportIntakeDependencies } from './reportIntake/dependencies';
import { refreshPresentation, publishSavedConfirmation } from './reportIntake/presentation';
import {
  openIntakeFromThread,
  findOpenIntakeForReporter,
  findIntakeById,
  handleThreadMessage,
  handleThreadMessageUpdate,
  handleThreadMessageDelete,
} from './reportIntake/messages';
import { confirmCandidate, rejectCandidates } from './reportIntake/decisions';
import { recordAgentAnalysis } from './reportIntake/analysis';
import {
  beginConfirmedSubmission,
  settleConfirmedSubmission,
  markSubmitted,
  markOpenFailed,
  restoreFailedThreadClose,
} from './reportIntake/submission';
import { closeIntakeForThread } from './reportIntake/closeout';

@injectable()
export class ReportIntakeService implements IReportIntakeService {
  constructor(
    @inject(TYPES.ReportIntakeRepository)
    private reportIntakeRepository: IReportIntakeRepository,
    @inject(TYPES.ServerRepository) private serverRepository: IServerRepository,
    @inject(TYPES.UserRepository) private userRepository: IUserRepository,
    @inject(TYPES.ServerMemberRepository) private serverMemberRepository: IServerMemberRepository,
    @inject(TYPES.ConfigService) private configService: IConfigService,
    @inject(TYPES.ReportCandidateService) private candidateService: IReportCandidateService,
    @inject(TYPES.ThreadManager) private threadManager: IThreadManager,
    @inject(TYPES.ModerationQueueService)
    @optional()
    private moderationQueueService?: IModerationQueueService,
    @inject(TYPES.ReportIntakePresentationService)
    @optional()
    private reporterPresentation?: IReportIntakePresentationService
  ) {}

  private get dependencies(): ReportIntakeDependencies {
    return {
      reportIntakeRepository: this.reportIntakeRepository,
      serverRepository: this.serverRepository,
      userRepository: this.userRepository,
      serverMemberRepository: this.serverMemberRepository,
      configService: this.configService,
      candidateService: this.candidateService,
      threadManager: this.threadManager,
      moderationQueueService: this.moderationQueueService,
      reporterPresentation: this.reporterPresentation,
      actions: this,
    };
  }

  refreshPresentation(intakeId: string): Promise<void> {
    return refreshPresentation(this.dependencies, intakeId);
  }

  publishSavedConfirmation(
    intakeId: string,
    message: Message,
    claim?: ReportPresentationClaim
  ): Promise<boolean> {
    return publishSavedConfirmation(this.dependencies, intakeId, message, claim);
  }

  openIntakeFromThread(input: OpenReportIntakeInput): Promise<ReportIntake> {
    return openIntakeFromThread(this.dependencies, input);
  }

  findOpenIntakeForReporter(input: {
    serverId: string;
    reporterId: string;
  }): Promise<ReportIntake | null> {
    return findOpenIntakeForReporter(this.dependencies, input);
  }

  findIntakeById(intakeId: string): Promise<ReportIntake | null> {
    return findIntakeById(this.dependencies, intakeId);
  }

  handleThreadMessage(message: Message): Promise<boolean> {
    return handleThreadMessage(this.dependencies, message);
  }

  handleThreadMessageUpdate(message: Message | PartialMessage): Promise<boolean> {
    return handleThreadMessageUpdate(this.dependencies, message);
  }

  handleThreadMessageDelete(input: {
    guildId: string;
    threadId: string;
    messageId: string;
  }): Promise<boolean> {
    return handleThreadMessageDelete(this.dependencies, input);
  }

  confirmCandidate(input: ConfirmCandidateInput): Promise<ConfirmationResult> {
    return confirmCandidate(this.dependencies, input);
  }

  rejectCandidates(input: RejectCandidatesInput): Promise<RejectionResult> {
    return rejectCandidates(this.dependencies, input);
  }

  recordAgentAnalysis(input: AgentAnalysis): Promise<boolean> {
    return recordAgentAnalysis(this.dependencies, input);
  }

  beginConfirmedSubmission(intakeId: string, token: string): Promise<boolean> {
    return beginConfirmedSubmission(this.dependencies, intakeId, token);
  }

  settleConfirmedSubmission(
    intakeId: string,
    token: string,
    state: 'accepted' | 'unknown' | 'not_dispatched'
  ): Promise<boolean> {
    return settleConfirmedSubmission(this.dependencies, intakeId, token, state);
  }

  markSubmitted(input: {
    intakeId: string;
    targetUserId: string;
    submittedById: string;
  }): Promise<boolean> {
    return markSubmitted(this.dependencies, input);
  }

  markOpenFailed(input: { intakeId: string; reason: string }): Promise<void> {
    return markOpenFailed(this.dependencies, input);
  }

  restoreFailedThreadClose(
    before: ReportIntake,
    closed: ReportIntake,
    closeVersion?: string
  ): Promise<boolean> {
    return restoreFailedThreadClose(this.dependencies, before, closed, closeVersion);
  }

  closeIntakeForThread(input: CloseIntakeInput): Promise<ReportIntakeCloseResult> {
    return closeIntakeForThread(this.dependencies, input);
  }
}

export { REPORT_INTAKE_SUBMITTED_CLOSEOUT_MESSAGE } from './reportIntake/closeout';

export {
  REPORT_INTAKE_CONFIRM_CUSTOM_ID_PREFIX,
  REPORT_INTAKE_REJECT_CUSTOM_ID_PREFIX,
  getReportConfirmationUnavailableMessage,
} from './reportIntake/prompts';

export {
  type ReportIntakeCloseResult,
  type OpenReportIntakeInput,
  type IReportIntakeService,
} from './reportIntake/contracts';

export { getReportConfirmationMessageIds } from './reportIntake/presentation';
