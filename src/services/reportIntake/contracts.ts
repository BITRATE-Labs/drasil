import { type ReportCommand } from '@drasil/application';
import {
  ActionRowBuilder,
  ButtonBuilder,
  GuildMember,
  Message,
  type PartialMessage,
} from 'discord.js';
import { ReportIntake, ReportPresentationClaim } from '../../repositories/types';
import { ReportAttachmentMetadata } from '../../utils/reportAiSettings';
import type { ReportIntakeEvidenceExtraction } from '../GPTService';
import { ReportCandidate } from '../ReportCandidateService';
import type { ReportDirectoryMember } from '../ReportMemberDirectory';

export interface ReportIntakeCloseResult {
  closeVersion?: string;
  closed: boolean;
  message: string;
  shouldArchiveThread?: boolean;
}

export interface MessageSendChannel {
  send(options: {
    content: string;
    components: ActionRowBuilder<ButtonBuilder>[];
    allowedMentions: { parse: [] };
  }): Promise<unknown>;
}

export interface ConfirmationPrompt {
  message: Pick<Message, 'id' | 'edit'>;
  metadata: Record<string, unknown>;
  components: ActionRowBuilder<ButtonBuilder>[];
  channel: MessageSendChannel;
}

export interface ArchivableThreadChannel {
  id: string;
  archived: boolean;
  setArchived(archived: boolean, reason?: string): Promise<unknown>;
}

export interface OpenReportIntakeInput {
  serverId: string;
  reporter: GuildMember;
  threadId: string;
  channelId: string;
}

export interface ConfirmCandidateInput {
  intakeId: string;
  targetUserId: string;
  promptToken?: string;
  confirmedById: string;
  confirmedByStaff?: boolean;
  currentMember?: ReportDirectoryMember;
  promptMessageId?: string;
  expectedEvidenceRevision?: number;
}

export interface ConfirmationResult {
  confirmed: boolean;
  message: string;
  reporterId?: string;
  reason?: string;
  attachments?: ReportAttachmentMetadata[];
}

export interface RejectCandidatesInput {
  intakeId: string;
  rejectedById: string;
  promptToken: string;
  rejectedByStaff?: boolean;
  promptMessageId?: string;
  expectedEvidenceRevision?: number;
}

export type RejectionResult = { rejected: boolean; message: string };

export interface CloseIntakeInput {
  threadId: string;
  closedById: string;
  closedByStaff?: boolean;
  closeMode?: Extract<ReportCommand, { kind: 'close_report_intake' }>['closeMode'];
  acceptedSubmissionToken?: string;
  expectedEvidenceRevision?: number;
  promptMessageId?: string;
}

export interface AgentAnalysis {
  intakeId: string;
  message: Message;
  candidates: ReportCandidate[];
  extraction?: ReportIntakeEvidenceExtraction;
  evidenceCount: number;
  imageCount: number;
}

export interface IReportIntakeService {
  refreshPresentation?(intakeId: string): Promise<void>;
  restoreFailedThreadClose?(
    before: ReportIntake,
    closed: ReportIntake,
    closeVersion?: string
  ): Promise<boolean>;
  publishSavedConfirmation(
    intakeId: string,
    message: Message,
    claim?: ReportPresentationClaim
  ): Promise<boolean>;
  openIntakeFromThread(input: OpenReportIntakeInput): Promise<ReportIntake>;
  findOpenIntakeForReporter(input: {
    serverId: string;
    reporterId: string;
  }): Promise<ReportIntake | null>;
  findIntakeById(intakeId: string): Promise<ReportIntake | null>;
  handleThreadMessage(message: Message): Promise<boolean>;
  handleThreadMessageUpdate(message: Message | PartialMessage): Promise<boolean>;
  handleThreadMessageDelete(input: {
    guildId: string;
    threadId: string;
    messageId: string;
  }): Promise<boolean>;
  confirmCandidate(input: ConfirmCandidateInput): Promise<ConfirmationResult>;
  rejectCandidates(input: RejectCandidatesInput): Promise<RejectionResult>;
  closeIntakeForThread(input: CloseIntakeInput): Promise<ReportIntakeCloseResult>;
  recordAgentAnalysis(input: AgentAnalysis): Promise<boolean>;
  beginConfirmedSubmission(intakeId: string, token: string): Promise<boolean>;
  settleConfirmedSubmission(
    intakeId: string,
    token: string,
    state: 'accepted' | 'unknown' | 'not_dispatched'
  ): Promise<boolean>;
  markSubmitted(input: {
    intakeId: string;
    targetUserId: string;
    submittedById: string;
  }): Promise<boolean>;
  markOpenFailed(input: { intakeId: string; reason: string }): Promise<void>;
}
