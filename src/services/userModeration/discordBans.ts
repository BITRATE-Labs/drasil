import { currentBotUser } from '../../utils/discordUserIdentity';
import { metadataToRecord } from '../../utils/metadataRecord';
import { type ExpectedCaseRevision } from '@drasil/application';
import { isDiscordUnknownBanError } from '../../utils/discordErrors';
import { Guild, GuildMember, User } from 'discord.js';
import { Prisma } from '../../db/prisma';
import {
  type ServerMember,
  AdminActionType,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { ModerationOutcomeSource } from '../ModerationOutcomeService';
import { REPORT_BAN_TERMINAL_ATTEMPT_PREFIX } from '../../utils/caseRoleRelease';
import { getResolutionModerationOutcomeType } from '../../utils/verificationResolution';
import type { UserModerationDependencies } from './dependencies';
import {
  type NativeEnforcementLifecycle,
  type ObservedBanLifecycle,
  BanTargetError,
  type ModerationTarget,
} from './contracts';
import {
  getActiveModerationOperation,
  ACTIVE_MODERATION_OPERATION_METADATA_KEY,
  COMBINED_BAN_CLEANUP_OPERATION_KIND,
  buildUserSnapshot,
} from './operationMetadata';
import {
  getPendingVerificationEvents,
  claimPendingTerminalActions,
  rollbackPendingTerminalActions,
  completeTerminalVerificationEvents,
  finalizeResolvedVerificationEvent,
} from './terminalActions';
import { tryAbandonRoleQuarantine } from './quarantine';
import {
  getUserAccountCreatedAt,
  tryRecordModerationOutcomes,
  buildOutcomeMetadata,
} from './outcomes';
import { reconcileBannedObservedAlerts } from './observedBans';

const DISCORD_AUDIT_LOG_REASON_MAX_LENGTH = 512;

/**
 * Bans a user from the guild
 * @param member The guild member to ban
 * @param reason The reason for the ban
 * @param moderator The user who performed the ban
 * @returns Promise resolving to true if successful, false if the user couldn't be banned
 */
export async function banUser(
  deps: UserModerationDependencies,
  member: GuildMember,
  reason: string,
  moderator: User,
  detectionEventId?: string,
  nativeLifecycle?: NativeEnforcementLifecycle,
  expectedCase?: ExpectedCaseRevision
): Promise<boolean> {
  try {
    await deps.actions.performDiscordMemberBan(
      member,
      reason,
      undefined,
      nativeLifecycle,
      expectedCase
    );
    return await deps.actions.finalizeSuccessfulMemberBan(
      member,
      reason,
      moderator,
      detectionEventId
    );
  } catch (error) {
    console.error(`Failed to ban user ${member.user.tag}:`, error);
    throw error;
  }
}

export async function markCombinedBanCleanupPending(
  deps: UserModerationDependencies,
  verificationEventId: string,
  cleanupJobId: string
): Promise<VerificationEvent> {
  const verificationEvent = await deps.verificationEventRepository.findById(verificationEventId);
  if (!verificationEvent) {
    throw new Error(`Verification event ${verificationEventId} was not found.`);
  }
  const metadata = metadataToRecord(verificationEvent.metadata);
  const existingOperation = getActiveModerationOperation(metadata);
  if (
    existingOperation?.operationId === cleanupJobId &&
    [VerificationStatus.PENDING, VerificationStatus.BANNED].includes(verificationEvent.status)
  ) {
    return verificationEvent;
  }
  if (verificationEvent.status !== VerificationStatus.PENDING) {
    throw new Error(`Verification event ${verificationEventId} is no longer pending.`);
  }
  if (existingOperation && existingOperation.operationId !== cleanupJobId) {
    throw new Error(`Verification event ${verificationEventId} already has an active operation.`);
  }

  const updatedEvent = await deps.verificationEventRepository.update(verificationEvent.id, {
    metadata: {
      ...metadata,
      [ACTIVE_MODERATION_OPERATION_METADATA_KEY]: {
        kind: COMBINED_BAN_CLEANUP_OPERATION_KIND,
        operation_id: cleanupJobId,
        started_at: new Date().toISOString(),
      },
    } as VerificationEvent['metadata'],
  });
  if (!updatedEvent) {
    throw new Error(`Failed to mark verification event ${verificationEventId} for cleanup.`);
  }

  return updatedEvent;
}

export async function performDiscordMemberBan(
  deps: UserModerationDependencies,
  member: GuildMember,
  reason: string,
  lifecycle?: ObservedBanLifecycle,
  nativeLifecycle?: NativeEnforcementLifecycle,
  expectedCase?: ExpectedCaseRevision
): Promise<void> {
  const pendingVerificationEvents = await getPendingVerificationEvents(deps, member);
  const attemptId = lifecycle
    ? `${REPORT_BAN_TERMINAL_ATTEMPT_PREFIX}${lifecycle.operationId}:${lifecycle.attemptToken}`
    : undefined;
  if (lifecycle && attemptId) await lifecycle.prepare(pendingVerificationEvents, attemptId);
  const terminalClaim = await claimPendingTerminalActions(
    deps,
    pendingVerificationEvents,
    attemptId,
    lifecycle
      ? { operationId: lifecycle.operationId, attemptToken: lifecycle.attemptToken }
      : undefined,
    expectedCase
  );
  const auditReason = reason.trim().slice(0, DISCORD_AUDIT_LOG_REASON_MAX_LENGTH);
  try {
    await lifecycle?.beforeEnforcement(terminalClaim.events, terminalClaim.attemptId);
    await nativeLifecycle?.beforeSend();
    await member.ban({ reason: auditReason || 'Moderator-requested ban' });
    await nativeLifecycle?.acknowledged();
  } catch (error) {
    if (!lifecycle)
      await rollbackPendingTerminalActions(
        deps,
        terminalClaim.originalEvents,
        terminalClaim.attemptId
      );
    throw error;
  }
  console.log(`Banned user ${member.user.tag}.`);
}

export async function performDiscordBanById(
  deps: UserModerationDependencies,
  guild: Guild,
  userId: string,
  reason: string,
  lifecycle?: ObservedBanLifecycle
): Promise<void> {
  const verificationEvents = await deps.verificationEventRepository.findByUserAndServer(
    userId,
    guild.id
  );
  const pendingEvents = verificationEvents.filter(
    (event) => event.status === VerificationStatus.PENDING
  );
  const attemptId = lifecycle
    ? `${REPORT_BAN_TERMINAL_ATTEMPT_PREFIX}${lifecycle.operationId}:${lifecycle.attemptToken}`
    : undefined;
  if (lifecycle && attemptId) await lifecycle.prepare(pendingEvents, attemptId);
  const terminalClaim = await claimPendingTerminalActions(
    deps,
    pendingEvents,
    attemptId,
    lifecycle
      ? { operationId: lifecycle.operationId, attemptToken: lifecycle.attemptToken }
      : undefined
  );
  const auditReason = reason.trim().slice(0, DISCORD_AUDIT_LOG_REASON_MAX_LENGTH);
  try {
    await lifecycle?.beforeEnforcement(terminalClaim.events, terminalClaim.attemptId);
    await guild.bans.create(userId, { reason: auditReason || 'Moderator-requested ban' });
  } catch (error) {
    if (!lifecycle)
      await rollbackPendingTerminalActions(
        deps,
        terminalClaim.originalEvents,
        terminalClaim.attemptId
      );
    throw error;
  }
  console.log(`Banned user ${userId} for combined message cleanup.`);
}

async function fetchBanTarget(guild: Guild, userId: string, moderator: User): Promise<User> {
  if (
    userId === moderator.id ||
    userId === guild.ownerId ||
    userId === currentBotUser(guild.client)?.id
  )
    throw new BanTargetError('You cannot ban yourself, the server owner or Drasil.');
  const targetUser = await guild.client.users.fetch(userId, { force: true });
  const existingBan = await guild.bans
    .fetch({ user: userId, force: true })
    .catch((error: unknown) => {
      if (!isDiscordUnknownBanError(error)) throw error;
      return null;
    });
  if (existingBan)
    throw new BanTargetError('This user is already banned. No new ban was performed.');
  return targetUser;
}

interface BanByIdContext {
  guild: Guild;
  userId: string;
  targetUser: User;
  moderator: User;
  membership: ServerMember | null;
  reason: string;
  detectionEventId?: string;
  resolvedAt: Date;
  resolvedEvents: Awaited<ReturnType<typeof completeTerminalVerificationEvents>>;
}

async function finalizeBanById(
  deps: UserModerationDependencies,
  context: BanByIdContext
): Promise<void> {
  const {
    membership,
    guild,
    userId,
    resolvedAt,
    moderator,
    reason,
    detectionEventId,
    resolvedEvents,
    targetUser,
  } = context;
  if (membership)
    await deps.serverMemberRepository.markBannedIfNotNewer(
      guild.id,
      userId,
      resolvedAt,
      membership.join_date ?? null
    );

  const target: ModerationTarget = {
    guildId: guild.id,
    userId,
    userTag: targetUser.tag,
    username: targetUser.username,
    accountCreatedAt: getUserAccountCreatedAt(targetUser),
  };

  for (const resolvedEvent of resolvedEvents) {
    await finalizeResolvedVerificationEvent(
      deps,
      target,
      resolvedEvent.event,
      resolvedEvent.previousStatus,
      VerificationStatus.BANNED,
      moderator,
      Boolean(resolvedEvent.event.notification_message_id) &&
        resolvedEvent.event.id === resolvedEvents[0]?.event.id,
      {
        notes: reason,
        detectionEventId: detectionEventId ?? resolvedEvent.event.detection_event_id,
        metadata: { source_detail: 'ban_by_id' },
      }
    );
  }

  await tryRecordModerationOutcomes(
    deps,
    target,
    getResolutionModerationOutcomeType(VerificationStatus.BANNED),
    ModerationOutcomeSource.DRASIL,
    resolvedEvents.map((resolvedEvent) => resolvedEvent.event),
    {
      actorId: moderator.id,
      reason,
      detectionEventId: detectionEventId ?? resolvedEvents[0]?.event.detection_event_id ?? null,
      metadata: buildOutcomeMetadata({ source_detail: 'ban_by_id' }, targetUser),
      recordWithoutVerificationEvent: true,
    }
  );

  await recordBanByIdReceipt(deps, context);
}

async function recordBanByIdReceipt(
  deps: UserModerationDependencies,
  context: BanByIdContext
): Promise<void> {
  const {
    membership,
    guild,
    userId,
    moderator,
    reason,
    detectionEventId,
    resolvedEvents,
    targetUser,
  } = context;
  if (resolvedEvents.length === 0) {
    await deps.adminActionService.recordAction({
      server_id: guild.id,
      user_id: userId,
      admin_id: moderator.id,
      verification_event_id: null,
      detection_event_id: detectionEventId ?? null,
      action_type: AdminActionType.BAN,
      previous_status: membership?.verification_status ?? null,
      new_status: VerificationStatus.BANNED,
      notes: reason,
      metadata: buildOutcomeMetadata(
        { source_detail: 'ban_by_id' },
        targetUser
      ) as Prisma.JsonObject,
    });
  }

  void deps.productAnalyticsService.captureUserEvent(
    guild.id,
    userId,
    'moderation action completed',
    { action_type: AdminActionType.BAN, source_detail: 'ban_by_id' },
    {
      moderatorId: moderator.id,
      verificationEventId: resolvedEvents[0]?.event.id,
      detectionEventId:
        detectionEventId ?? resolvedEvents[0]?.event.detection_event_id ?? undefined,
    }
  );
}

export async function banUserById(
  deps: UserModerationDependencies,
  guild: Guild,
  userId: string,
  reason: string,
  moderator: User,
  detectionEventId?: string,
  nativeLifecycle?: NativeEnforcementLifecycle,
  expectedCase?: ExpectedCaseRevision
): Promise<boolean> {
  try {
    const targetUser = await fetchBanTarget(guild, userId, moderator);
    const membership = await deps.serverMemberRepository.findByServerAndUser(guild.id, userId);
    const verificationEvents = await deps.verificationEventRepository.findByUserAndServer(
      userId,
      guild.id
    );
    const pendingVerificationEvents = verificationEvents.filter(
      (event) => event.status === VerificationStatus.PENDING
    );
    const terminalClaim = await claimPendingTerminalActions(
      deps,
      pendingVerificationEvents,
      undefined,
      undefined,
      expectedCase
    );
    const claimedVerificationEvents = terminalClaim.events;
    const resolvedAt = new Date();
    try {
      await nativeLifecycle?.beforeSend();
      await guild.bans.create(targetUser, {
        reason:
          reason.trim().slice(0, DISCORD_AUDIT_LOG_REASON_MAX_LENGTH) || 'Moderator-requested ban',
      });
      await nativeLifecycle?.acknowledged();
    } catch (banError) {
      await rollbackPendingTerminalActions(
        deps,
        terminalClaim.originalEvents,
        terminalClaim.attemptId
      );
      throw banError;
    }

    console.log(`Banned user ${targetUser.tag} by ID.`);
    const resolvedEvents = await completeTerminalVerificationEvents(
      deps,
      claimedVerificationEvents,
      VerificationStatus.BANNED,
      moderator,
      resolvedAt,
      reason,
      {
        user_snapshot: buildUserSnapshot(targetUser),
        membership_state: 'left_or_removed',
        banned_by_id_at: resolvedAt.toISOString(),
      } as VerificationEvent['metadata']
    );
    await tryAbandonRoleQuarantine(deps, guild.id, userId, 'drasil_ban_by_id', moderator.id);

    try {
      await finalizeBanById(deps, {
        guild,
        userId,
        targetUser,
        moderator,
        membership,
        reason,
        detectionEventId,
        resolvedAt,
        resolvedEvents,
      });
    } catch (postBanError) {
      console.error(
        `Ban by ID succeeded for ${targetUser.tag}, but post-ban updates failed:`,
        postBanError
      );
    }

    await reconcileBannedObservedAlerts(deps, guild.id, userId, moderator);
    return true;
  } catch (error) {
    console.error(`Failed to ban user ${userId} by ID:`, error);
    throw error;
  }
}
