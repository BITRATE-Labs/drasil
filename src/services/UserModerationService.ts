import { type ExpectedCaseRevision } from '@drasil/application';
import { IDetectionEventsRepository } from '../repositories/DetectionEventsRepository';
import { Guild, GuildMember, PartialGuildMember, User } from 'discord.js';
import { injectable, inject, optional } from 'inversify';
import { TYPES } from '../di/symbols';
import { IServerMemberRepository } from '../repositories/ServerMemberRepository';
import { INotificationManager } from './NotificationManager';
import { IRoleManager } from './RoleManager';
import { IVerificationEventRepository } from '../repositories/VerificationEventRepository';

import type { IRoleGateService } from './RoleGateService';
import { ICaptchaChallengeRepository } from '../repositories/CaptchaChallengeRepository';
import { ModerationOutcome, VerificationEvent } from '../repositories/types';
import { IAdminActionService } from './AdminActionService';
import { IThreadManager } from './ThreadManager';
import {
  IProductAnalyticsService,
  NOOP_PRODUCT_ANALYTICS_SERVICE,
} from './ProductAnalyticsService';
import { IModerationOutcomeService } from './ModerationOutcomeService';
import { IModerationQueueService } from './ModerationQueueService';
import { IRoleQuarantineService } from './RoleQuarantineService';
import type {
  IUserModerationService,
  ICombinedBanLifecycleService,
  CaptchaCaseResolutionInput,
  CaptchaCaseResolutionResult,
  NativeEnforcementLifecycle,
  ObservedBanLifecycle,
  ObservedBanFinalization,
  ObservedDiscordBanOptions,
  ObservedDiscordKickOptions,
} from './userModeration/contracts';
import type { UserModerationDependencies } from './userModeration/dependencies';
import { applyCaseRole } from './userModeration/caseRoles';
import { verifyUser, closeCaseNoAction } from './userModeration/verification';
import { resolveCaptchaCase } from './userModeration/captchaResolution';
import {
  banUser,
  markCombinedBanCleanupPending,
  performDiscordMemberBan,
  performDiscordBanById,
  banUserById,
} from './userModeration/discordBans';
import { finalizeObservedBan } from './userModeration/observedBans';
import {
  finalizeSuccessfulMemberBan,
  finalizeSuccessfulCombinedBan,
  clearCombinedBanCleanupMarker,
  syncAlreadyBannedUser,
} from './userModeration/banCleanup';
import { kickUser, findLatestKickOutcome, recordMemberLeftGuild } from './userModeration/kicks';
import {
  recordObservedDiscordBan,
  recordObservedDiscordKick,
} from './userModeration/discordObservations';

/**
 * Service for managing user moderation actions like restricting, verifying, and banning users
 */
@injectable()
export class UserModerationService implements IUserModerationService, ICombinedBanLifecycleService {
  private serverMemberRepository: IServerMemberRepository;
  private notificationManager: INotificationManager;
  // Keep for now, might be replaced by events later
  private roleManager: IRoleManager;
  // Keep for now, might be replaced by events later
  private verificationEventRepository: IVerificationEventRepository;
  private adminActionService: IAdminActionService;
  // Keep for now, might be replaced by events later
  private threadManager: IThreadManager;
  private productAnalyticsService: IProductAnalyticsService;
  private moderationOutcomeService?: IModerationOutcomeService;
  private moderationQueueService?: IModerationQueueService;
  private roleQuarantineService?: IRoleQuarantineService;
  private captchaChallengeRepository?: ICaptchaChallengeRepository;

  constructor(
    @inject(TYPES.ServerMemberRepository) serverMemberRepository: IServerMemberRepository,
    @inject(TYPES.NotificationManager) notificationManager: INotificationManager,
    @inject(TYPES.RoleManager) roleManager: IRoleManager,
    @inject(TYPES.VerificationEventRepository)
    verificationEventRepository: IVerificationEventRepository,
    @inject(TYPES.AdminActionService) adminActionService: IAdminActionService,
    @inject(TYPES.ThreadManager) threadManager: IThreadManager,
    @inject(TYPES.ProductAnalyticsService)
    @optional()
    productAnalyticsService?: IProductAnalyticsService,
    @inject(TYPES.ModerationOutcomeService)
    @optional()
    moderationOutcomeService?: IModerationOutcomeService,
    @inject(TYPES.ModerationQueueService)
    @optional()
    moderationQueueService?: IModerationQueueService,
    @inject(TYPES.RoleQuarantineService)
    @optional()
    roleQuarantineService?: IRoleQuarantineService,
    @inject(TYPES.CaptchaChallengeRepository)
    @optional()
    captchaChallengeRepository?: ICaptchaChallengeRepository,
    @inject(TYPES.DetectionEventsRepository)
    @optional()
    private readonly detectionEventsRepository?: IDetectionEventsRepository,
    @inject(TYPES.RoleGateService) @optional() private readonly roleGateService?: IRoleGateService
  ) {
    this.serverMemberRepository = serverMemberRepository;
    this.notificationManager = notificationManager;
    this.roleManager = roleManager;
    this.verificationEventRepository = verificationEventRepository;
    this.adminActionService = adminActionService;
    this.threadManager = threadManager;
    this.productAnalyticsService = productAnalyticsService ?? NOOP_PRODUCT_ANALYTICS_SERVICE;
    this.moderationOutcomeService = moderationOutcomeService;
    this.moderationQueueService = moderationQueueService;
    this.roleQuarantineService = roleQuarantineService;
    this.captchaChallengeRepository = captchaChallengeRepository;
  }

  private get dependencies(): UserModerationDependencies {
    return {
      serverMemberRepository: this.serverMemberRepository,
      notificationManager: this.notificationManager,
      roleManager: this.roleManager,
      verificationEventRepository: this.verificationEventRepository,
      adminActionService: this.adminActionService,
      threadManager: this.threadManager,
      productAnalyticsService: this.productAnalyticsService,
      moderationOutcomeService: this.moderationOutcomeService,
      moderationQueueService: this.moderationQueueService,
      roleQuarantineService: this.roleQuarantineService,
      captchaChallengeRepository: this.captchaChallengeRepository,
      detectionEventsRepository: this.detectionEventsRepository,
      roleGateService: this.roleGateService,
      actions: this,
    };
  }

  public applyCaseRole(member: GuildMember, moderator?: User): Promise<boolean> {
    return applyCaseRole(this.dependencies, member, moderator);
  }

  public verifyUser(member: GuildMember, moderator: User): Promise<boolean> {
    return verifyUser(this.dependencies, member, moderator);
  }

  public resolveCaptchaCase(
    member: GuildMember,
    input: CaptchaCaseResolutionInput
  ): Promise<CaptchaCaseResolutionResult> {
    return resolveCaptchaCase(this.dependencies, member, input);
  }

  public banUser(
    member: GuildMember,
    reason: string,
    moderator: User,
    detectionEventId?: string,
    nativeLifecycle?: NativeEnforcementLifecycle,
    expectedCase?: ExpectedCaseRevision
  ): Promise<boolean> {
    return banUser(
      this.dependencies,
      member,
      reason,
      moderator,
      detectionEventId,
      nativeLifecycle,
      expectedCase
    );
  }

  public markCombinedBanCleanupPending(
    verificationEventId: string,
    cleanupJobId: string
  ): Promise<VerificationEvent> {
    return markCombinedBanCleanupPending(this.dependencies, verificationEventId, cleanupJobId);
  }

  public performDiscordMemberBan(
    member: GuildMember,
    reason: string,
    lifecycle?: ObservedBanLifecycle,
    nativeLifecycle?: NativeEnforcementLifecycle,
    expectedCase?: ExpectedCaseRevision
  ): Promise<void> {
    return performDiscordMemberBan(
      this.dependencies,
      member,
      reason,
      lifecycle,
      nativeLifecycle,
      expectedCase
    );
  }

  public performDiscordBanById(
    guild: Guild,
    userId: string,
    reason: string,
    lifecycle?: ObservedBanLifecycle
  ): Promise<void> {
    return performDiscordBanById(this.dependencies, guild, userId, reason, lifecycle);
  }

  public finalizeObservedBan(
    guild: Guild,
    userId: string,
    moderator: User,
    input: ObservedBanFinalization
  ): Promise<void> {
    return finalizeObservedBan(this.dependencies, guild, userId, moderator, input);
  }

  public finalizeSuccessfulMemberBan(
    member: GuildMember,
    reason: string,
    moderator: User,
    detectionEventId?: string
  ): Promise<boolean> {
    return finalizeSuccessfulMemberBan(
      this.dependencies,
      member,
      reason,
      moderator,
      detectionEventId
    );
  }

  public finalizeSuccessfulCombinedBan(
    guild: Guild,
    userId: string,
    verificationEventId: string,
    cleanupJobId: string,
    reason: string,
    moderator: User,
    detectionEventId?: string
  ): Promise<boolean> {
    return finalizeSuccessfulCombinedBan(
      this.dependencies,
      guild,
      userId,
      verificationEventId,
      cleanupJobId,
      reason,
      moderator,
      detectionEventId
    );
  }

  public clearCombinedBanCleanupMarker(
    verificationEventId: string,
    cleanupJobId: string
  ): Promise<boolean> {
    return clearCombinedBanCleanupMarker(this.dependencies, verificationEventId, cleanupJobId);
  }

  public kickUser(
    member: GuildMember,
    reason: string,
    moderator: User,
    detectionEventId?: string,
    nativeLifecycle?: NativeEnforcementLifecycle,
    expectedCase?: ExpectedCaseRevision
  ): Promise<boolean> {
    return kickUser(
      this.dependencies,
      member,
      reason,
      moderator,
      detectionEventId,
      nativeLifecycle,
      expectedCase
    );
  }

  public banUserById(
    guild: Guild,
    userId: string,
    reason: string,
    moderator: User,
    detectionEventId?: string,
    nativeLifecycle?: NativeEnforcementLifecycle,
    expectedCase?: ExpectedCaseRevision
  ): Promise<boolean> {
    return banUserById(
      this.dependencies,
      guild,
      userId,
      reason,
      moderator,
      detectionEventId,
      nativeLifecycle,
      expectedCase
    );
  }

  public syncAlreadyBannedUser(guild: Guild, userId: string, moderator: User): Promise<number> {
    return syncAlreadyBannedUser(this.dependencies, guild, userId, moderator);
  }

  public closeCaseNoAction(
    guild: Guild,
    userId: string,
    moderator: User,
    notes?: string | null,
    actionMetadata?: Record<string, unknown>
  ): Promise<number> {
    return closeCaseNoAction(this.dependencies, guild, userId, moderator, notes, actionMetadata);
  }

  public recordObservedDiscordBan(
    guild: Guild,
    user: User,
    options: ObservedDiscordBanOptions
  ): Promise<number> {
    return recordObservedDiscordBan(this.dependencies, guild, user, options);
  }

  public recordObservedDiscordKick(
    member: GuildMember | PartialGuildMember,
    options: ObservedDiscordKickOptions
  ): Promise<number> {
    return recordObservedDiscordKick(this.dependencies, member, options);
  }

  public findLatestKickOutcome(
    serverId: string,
    userId: string
  ): Promise<ModerationOutcome | null> {
    return findLatestKickOutcome(this.dependencies, serverId, userId);
  }

  public recordMemberLeftGuild(member: GuildMember | PartialGuildMember): Promise<number> {
    return recordMemberLeftGuild(this.dependencies, member);
  }
}

export {
  BanTargetError,
  KickExecutionError,
  type NativeEnforcementLifecycle,
  type IUserModerationService,
  type ObservedBanLifecycle,
  type ObservedBanFinalization,
  type ICombinedBanLifecycleService,
  type ObservedDiscordBanOptions,
  type ObservedDiscordKickOptions,
  type CaptchaCaseResolutionResult,
} from './userModeration/contracts';
