import { type ExpectedCaseRevision } from '@drasil/application';
import { Guild, GuildMember, PartialGuildMember, User } from 'discord.js';
import { type TrapCheckBinding } from '../../repositories/trapCheck';
import { type TrapReleaseHold } from '../captcha/trapRelease';
import { ModerationOutcome, VerificationEvent } from '../../repositories/types';
import { ModerationOutcomeSource } from '../ModerationOutcomeService';

/** Only these explicit target denials are safe to display directly to moderators. */
export class BanTargetError extends Error {}

export class KickExecutionError extends Error {
  readonly code:
    | 'kick_rejected'
    | 'kick_outcome_unknown'
    | 'persistence_failed'
    | 'notification_delivery_failed';
  readonly cause: unknown;

  constructor(
    readonly outcome: 'failed' | 'unknown' | 'kicked',
    readonly step: 'kick' | 'persistence' | 'notification',
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : 'Kick execution failed.');
    this.name = 'KickExecutionError';
    this.cause = cause;
    this.code =
      step === 'persistence'
        ? 'persistence_failed'
        : step === 'notification'
          ? 'notification_delivery_failed'
          : outcome === 'unknown'
            ? 'kick_outcome_unknown'
            : 'kick_rejected';
  }
}

/** Injected by trusted internal automatic moderation or delegated native execution callers. */
export interface NativeEnforcementLifecycle {
  beforeSend(): Promise<void>;
  acknowledged(): Promise<void>;
}

export interface IUserModerationService {
  /**
   * Applies the configured case role required for active user-facing cases.
   */
  applyCaseRole(member: GuildMember, moderator?: User): Promise<boolean>;

  /**
   * Removes the case role from a guild member and updates their verification status.
   * @param member The guild member to verify
   * @param moderator The user who performed the verification
   * @returns Promise resolving to true if successful, false if the role couldn't be removed
   */
  verifyUser(member: GuildMember, moderator: User): Promise<boolean>;

  resolveCaptchaCase(
    member: GuildMember,
    input: CaptchaCaseResolutionInput
  ): Promise<CaptchaCaseResolutionResult>;

  /**
   * Bans a user from the guild
   * @param member The guild member to ban
   * @param reason The reason for the ban
   * @param moderator The user who performed the ban
   * @returns Promise resolving to true if successful, false if the user couldn't be banned
   */
  banUser(
    member: GuildMember,
    reason: string,
    moderator: User,
    detectionEventId?: string,
    nativeLifecycle?: NativeEnforcementLifecycle,
    expectedCase?: ExpectedCaseRevision
  ): Promise<boolean>;

  banUserById(
    guild: Guild,
    userId: string,
    reason: string,
    moderator: User,
    detectionEventId?: string,
    nativeLifecycle?: NativeEnforcementLifecycle,
    expectedCase?: ExpectedCaseRevision
  ): Promise<boolean>;

  kickUser(
    member: GuildMember,
    reason: string,
    moderator: User,
    detectionEventId?: string,
    nativeLifecycle?: NativeEnforcementLifecycle,
    expectedCase?: ExpectedCaseRevision
  ): Promise<boolean>;

  /**
   * Synchronizes pending verification cases when Discord already has an existing ban.
   */
  syncAlreadyBannedUser(guild: Guild, userId: string, moderator: User): Promise<number>;

  /**
   * Closes pending verification cases without treating the user as verified or banned.
   */
  closeCaseNoAction(
    guild: Guild,
    userId: string,
    moderator: User,
    notes?: string | null,
    actionMetadata?: Record<string, unknown>
  ): Promise<number>;

  /**
   * Resolves pending verification cases after observing a Discord ban outside the Drasil action flow.
   */
  recordObservedDiscordBan(
    guild: Guild,
    user: User,
    options: ObservedDiscordBanOptions
  ): Promise<number>;

  recordObservedDiscordKick(
    member: GuildMember | PartialGuildMember,
    options: ObservedDiscordKickOptions
  ): Promise<number>;

  findLatestKickOutcome(serverId: string, userId: string): Promise<ModerationOutcome | null>;

  /**
   * Marks pending verification cases when the user leaves or is removed without closing the case.
   */
  recordMemberLeftGuild(member: GuildMember | PartialGuildMember): Promise<number>;
}

export interface ObservedBanLifecycle {
  prepare(cases: VerificationEvent[], attemptId: string): Promise<void>;
  beforeEnforcement(cases: VerificationEvent[], attemptId: string | null): Promise<void>;
  operationId: string;
  attemptToken: string;
}

export interface ObservedBanFinalization {
  operationId: string;
  reason: string;
  detectionEventId: string;
  caseIds: string[];
  attemptId: string;
  confirmedAt: Date;
  joinedAt: Date | null;
  targetSnapshot: Partial<Record<string, string>>;
  reportId: string | null;
}

export interface ICombinedBanLifecycleService {
  finalizeObservedBan(
    guild: Guild,
    userId: string,
    moderator: User,
    input: ObservedBanFinalization
  ): Promise<void>;

  markCombinedBanCleanupPending(
    verificationEventId: string,
    cleanupJobId: string
  ): Promise<VerificationEvent>;
  performDiscordMemberBan(
    member: GuildMember,
    reason: string,
    lifecycle?: ObservedBanLifecycle
  ): Promise<void>;
  performDiscordBanById(
    guild: Guild,
    userId: string,
    reason: string,
    lifecycle?: ObservedBanLifecycle
  ): Promise<void>;
  finalizeSuccessfulMemberBan(
    member: GuildMember,
    reason: string,
    moderator: User,
    detectionEventId?: string
  ): Promise<boolean>;
  finalizeSuccessfulCombinedBan(
    guild: Guild,
    userId: string,
    verificationEventId: string,
    cleanupJobId: string,
    reason: string,
    moderator: User,
    detectionEventId?: string
  ): Promise<boolean>;
  clearCombinedBanCleanupMarker(
    verificationEventId: string,
    cleanupJobId: string
  ): Promise<boolean>;
}

export interface ObservedDiscordBanOptions {
  source: ModerationOutcomeSource;
  actorId?: string | null;
  reason?: string | null;
  sourceDetail?: string | null;
  auditLogEntryId?: string | null;
  occurredAt?: Date;
}

export type ObservedDiscordKickOptions = ObservedDiscordBanOptions;

export interface CaptchaCaseResolutionInput {
  verificationEventId: string;
  challengeId: string;
  generation: number;
  expectedCaseRevision: number;
  trap?: TrapCheckBinding;
}

export interface CaptchaCaseResolutionResult {
  status: 'resolved' | 'held';
  reason?: 'case_changed' | 'other_pending_case' | TrapReleaseHold;
  /** Original case receipts are complete, while current access remains held. */
  caseFinalized?: true;
}

export interface ModerationTarget {
  guildId: string;
  userId: string;
  userTag: string;
  username?: string | null;
  accountCreatedAt?: Date | null;
}
