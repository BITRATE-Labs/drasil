import type { MessageReportContext } from './SecurityActionService';
import { IReportIntakePresentationService } from './ReportIntakePresentationService';
import type { ImageChallengeReference } from './CaptchaImageService';
import { injectable, inject, optional } from 'inversify';
import { Client, Guild, GuildMember, Message, TextChannel, ThreadChannel } from 'discord.js';
import { IConfigService } from '../config/ConfigService';
import { TYPES } from '../di/symbols';
import { VerificationStatus, VerificationEvent, ReportIntake } from '../repositories/types';
import { IVerificationEventRepository } from '../repositories/VerificationEventRepository';
import { IUserRepository } from '../repositories/UserRepository';
import { IServerRepository } from '../repositories/ServerRepository';
import { IServerMemberRepository } from '../repositories/ServerMemberRepository';
import { DetectionResult } from './DetectionOrchestrator';
import { NotificationPresentationBuilder } from './NotificationPresentationBuilder';
import type {
  IThreadManager,
  VerificationSetupResult,
  VerificationThreadRepairResult,
  ResolvedCaseThreadClosureResult,
} from './threads/contracts';
import type { ThreadDependencies } from './threads/dependencies';
import {
  retireReportConfirmationPrompts,
  createReportReviewThread,
  createPrivateEvidenceThread,
  createObservedEvidenceThread,
  createReportIntakeThread,
  activateReportIntakeThread,
} from './threads/reportThreads';
import {
  sendCaptchaChallenge,
  retractCaptchaChallenge,
  sendCaptchaStatus,
} from './threads/captcha';
import { addCaseResponderMembers, wait } from './threads/access';
import { createVerificationThread, repairVerificationThread } from './threads/verificationThreads';
import {
  resolveVerificationThread,
  closeResolvedVerificationThreads,
  reopenVerificationThread,
} from './threads/resolution';

export type { ResolvedThreadClosureResult } from '@drasil/application';

/**
 * Service for managing threads
 * It is NOT intended to perform any action secondary actions
 * STRICTLY only for calling the discord client to manage threads
 */
@injectable()
export class ThreadManager implements IThreadManager {
  private client: Client;
  private configService: IConfigService;
  private verificationEventRepository: IVerificationEventRepository;
  private userRepository: IUserRepository;
  private serverRepository: IServerRepository;
  private serverMemberRepository: IServerMemberRepository;

  private readonly verificationSetups = new Map<string, Promise<VerificationSetupResult>>();

  private readonly presentationBuilder = new NotificationPresentationBuilder();

  private get dependencies(): ThreadDependencies {
    return {
      client: this.client,
      configService: this.configService,
      verificationEventRepository: this.verificationEventRepository,
      userRepository: this.userRepository,
      serverRepository: this.serverRepository,
      serverMemberRepository: this.serverMemberRepository,
      verificationSetups: this.verificationSetups,
      presentationBuilder: this.presentationBuilder,
      reporterPresentation: this.reporterPresentation,
      wait: this.wait.bind(this),
      addCaseResponderMembers: this.addCaseResponderMembers.bind(this),
    };
  }

  retireReportConfirmationPrompts(
    intake: ReportIntake,
    messageIds: readonly string[]
  ): Promise<void> {
    return retireReportConfirmationPrompts(this.dependencies, intake, messageIds);
  }

  constructor(
    @inject(TYPES.DiscordClient) client: Client,
    @inject(TYPES.ConfigService) configService: IConfigService,
    @inject(TYPES.VerificationEventRepository)
    verificationEventRepository: IVerificationEventRepository,
    @inject(TYPES.UserRepository) userRepository: IUserRepository,
    @inject(TYPES.ServerRepository) serverRepository: IServerRepository,
    @inject(TYPES.ServerMemberRepository) serverMemberRepository: IServerMemberRepository,
    @inject(TYPES.ReportIntakePresentationService)
    @optional()
    private reporterPresentation?: IReportIntakePresentationService
  ) {
    this.client = client;
    this.configService = configService;
    this.verificationEventRepository = verificationEventRepository;
    this.userRepository = userRepository;
    this.serverRepository = serverRepository;
    this.serverMemberRepository = serverMemberRepository;
  }

  public sendCaptchaChallenge(
    verificationEvent: VerificationEvent,
    destination: string | ImageChallengeReference
  ): Promise<string | null> {
    return sendCaptchaChallenge(this.dependencies, verificationEvent, destination);
  }

  public retractCaptchaChallenge(
    verificationEvent: VerificationEvent,
    messageId: string
  ): Promise<boolean> {
    return retractCaptchaChallenge(this.dependencies, verificationEvent, messageId);
  }

  public sendCaptchaStatus(
    verificationEvent: VerificationEvent,
    message: string
  ): Promise<boolean> {
    return sendCaptchaStatus(this.dependencies, verificationEvent, message);
  }

  private addCaseResponderMembers(
    guild: Guild,
    thread: ThreadChannel,
    excludedUserIds: readonly string[]
  ): Promise<{ addedUserIds: string[]; warnings: string[] }> {
    return addCaseResponderMembers(this.dependencies, guild, thread, excludedUserIds);
  }

  private wait(delayMs: number): Promise<void> {
    return wait(delayMs);
  }

  public createVerificationThread(
    member: GuildMember,
    verificationEvent: VerificationEvent
  ): Promise<ThreadChannel | null> {
    return createVerificationThread(this.dependencies, member, verificationEvent);
  }

  public repairVerificationThread(
    member: GuildMember,
    verificationEvent: VerificationEvent
  ): Promise<VerificationThreadRepairResult> {
    return repairVerificationThread(this.dependencies, member, verificationEvent);
  }

  public createReportReviewThread(
    member: GuildMember,
    verificationEvent: VerificationEvent,
    detectionResult: DetectionResult,
    sourceMessage?: Message
  ): Promise<ThreadChannel | null> {
    return createReportReviewThread(
      this.dependencies,
      member,
      verificationEvent,
      detectionResult,
      sourceMessage
    );
  }

  public createPrivateEvidenceThread(
    member: GuildMember,
    verificationEvent: VerificationEvent,
    detectionResult: DetectionResult,
    notificationMessage: Message,
    sourceMessage?: Message,
    reportedMessage?: MessageReportContext
  ): Promise<ThreadChannel | null> {
    return createPrivateEvidenceThread(
      this.dependencies,
      member,
      verificationEvent,
      detectionResult,
      notificationMessage,
      sourceMessage,
      reportedMessage
    );
  }

  public createObservedEvidenceThread(
    member: GuildMember,
    detectionResult: DetectionResult,
    notificationMessage: Message,
    sourceMessage?: Message,
    reportedMessage?: MessageReportContext
  ): Promise<ThreadChannel | null> {
    return createObservedEvidenceThread(
      this.dependencies,
      member,
      detectionResult,
      notificationMessage,
      sourceMessage,
      reportedMessage
    );
  }

  public createReportIntakeThread(
    channel: TextChannel,
    reporter: GuildMember
  ): Promise<ThreadChannel | null> {
    return createReportIntakeThread(channel, reporter);
  }

  public activateReportIntakeThread(
    thread: ThreadChannel,
    reporter: GuildMember,
    reportIntakeId?: string,
    mode?: 'resume' | 'resume_staged'
  ): Promise<boolean> {
    return activateReportIntakeThread(this.dependencies, thread, reporter, reportIntakeId, mode);
  }

  resolveVerificationThread(
    verificationEvent: VerificationEvent,
    resolution: VerificationStatus,
    resolvedBy: string
  ): Promise<boolean> {
    return resolveVerificationThread(this.dependencies, verificationEvent, resolution, resolvedBy);
  }

  public closeResolvedVerificationThreads(
    verificationEvent: VerificationEvent,
    options: { execute?: boolean } = {}
  ): Promise<ResolvedCaseThreadClosureResult> {
    return closeResolvedVerificationThreads(this.dependencies, verificationEvent, options);
  }

  reopenVerificationThread(verificationEvent: VerificationEvent): Promise<boolean> {
    return reopenVerificationThread(this.dependencies, verificationEvent);
  }
}

export {
  VERIFICATION_THREAD_TYPE_METADATA_KEY,
  VERIFICATION_THREAD_TYPE,
  REPORT_REVIEW_THREAD_TYPE,
  PRIVATE_EVIDENCE_THREAD_TYPE,
  REPORT_INTAKE_THREAD_NAME_PREFIX,
  CASE_STAFF_ROUTING_METADATA_KEY,
  type VerificationThreadRepairResult,
  type ResolvedCaseThreadClosureResult,
  type IThreadManager,
} from './threads/contracts';
