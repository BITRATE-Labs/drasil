import type { MessageReportContext } from '../SecurityActionService';
import type { ImageChallengeReference } from '../CaptchaImageService';
import type { ResolvedThreadClosureResult } from '@drasil/application';
import { GuildMember, Message, TextChannel, ThreadChannel } from 'discord.js';
import { VerificationStatus, VerificationEvent, ReportIntake } from '../../repositories/types';
import { DetectionResult } from '../DetectionOrchestrator';

export const VERIFICATION_THREAD_TYPE_METADATA_KEY = 'thread_type';

export const VERIFICATION_THREAD_TYPE = 'verification';

export const REPORT_REVIEW_THREAD_TYPE = 'report_review';

export const PRIVATE_EVIDENCE_THREAD_TYPE = 'private_evidence';

export const REPORT_INTAKE_THREAD_NAME_PREFIX = 'Report intake:';

export const CASE_STAFF_ROUTING_METADATA_KEY = 'case_staff_routing';

export interface VerificationThreadRepairResult {
  threadId: string | null;
  threadCreated: boolean;
  userAdded: boolean;
  promptSent: boolean;
  promptAlreadyPresent: boolean;
}

export class VerificationSetupSuperseded extends Error {}

export interface VerificationSetupResult {
  metadata: VerificationEvent['metadata'];
  thread: ThreadChannel | null;
  repair: VerificationThreadRepairResult;
}

export interface ResolvedCaseThreadClosureResult {
  closedAny: boolean;
  results: ResolvedThreadClosureResult[];
}

export interface UserSnapshotMetadata {
  id?: string;
  tag?: string;
  username?: string;
  display_name?: string;
  avatar_url?: string;
  account_created_at?: string;
  joined_at?: string;
}

/**
 * Interface for NotificationManager service
 */
export interface IThreadManager {
  retireReportConfirmationPrompts(
    intake: ReportIntake,
    messageIds: readonly string[]
  ): Promise<void>;

  /**
   * Creates a thread for a suspicious user in the verification channel
   * @param member The suspicious guild member
   * @returns Promise resolving to the created thread or null if creation failed
   */
  createVerificationThread(
    member: GuildMember,
    verificationEvent: VerificationEvent
  ): Promise<ThreadChannel | null>;

  sendCaptchaChallenge(
    verificationEvent: VerificationEvent,
    destination: string | ImageChallengeReference
  ): Promise<string | null>;

  retractCaptchaChallenge(
    verificationEvent: VerificationEvent,
    messageId: string
  ): Promise<boolean>;

  sendCaptchaStatus(verificationEvent: VerificationEvent, message: string): Promise<boolean>;

  repairVerificationThread(
    member: GuildMember,
    verificationEvent: VerificationEvent
  ): Promise<VerificationThreadRepairResult>;

  createReportReviewThread(
    member: GuildMember,
    verificationEvent: VerificationEvent,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<ThreadChannel | null>;

  createPrivateEvidenceThread(
    member: GuildMember,
    verificationEvent: VerificationEvent,
    detectionResult: DetectionResult,
    notificationMessage: Message,
    sourceMessage?: Message,
    reportedMessage?: MessageReportContext
  ): Promise<ThreadChannel | null>;

  createObservedEvidenceThread(
    member: GuildMember,
    detectionResult: DetectionResult,
    notificationMessage: Message,
    sourceMessage?: Message,
    reportedMessage?: MessageReportContext
  ): Promise<ThreadChannel | null>;

  createReportIntakeThread(
    channel: TextChannel,
    reporter: GuildMember
  ): Promise<ThreadChannel | null>;

  activateReportIntakeThread(
    thread: ThreadChannel,
    reporter: GuildMember,
    reportIntakeId?: string,
    mode?: 'resume' | 'resume_staged'
  ): Promise<boolean>;

  /**
   * Resolve a verification thread
   * @param verificationEvent The verification event
   * @param resolution The resolution of the thread (verified, banned, ignored)
   * @param resolvedBy The Discord ID of the user who resolved the thread
   * @returns Whether the thread was successfully resolved
   */
  resolveVerificationThread(
    verificationEvent: VerificationEvent,
    resolution: VerificationStatus,
    resolvedBy: string
  ): Promise<boolean>;

  closeResolvedVerificationThreads(
    verificationEvent: VerificationEvent,
    options?: { execute?: boolean }
  ): Promise<ResolvedCaseThreadClosureResult>;

  /**
   * Reopens a verification thread
   * @param verificationEvent The verification event
   * @returns Whether the thread was successfully reopened
   */
  reopenVerificationThread(verificationEvent: VerificationEvent): Promise<boolean>;
}
