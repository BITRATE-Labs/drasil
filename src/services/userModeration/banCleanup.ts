import { Guild, GuildMember, User } from 'discord.js';
import { AdminActionType, VerificationEvent, VerificationStatus } from '../../repositories/types';
import { ModerationOutcomeSource } from '../ModerationOutcomeService';
import { getResolutionModerationOutcomeType } from '../../utils/verificationResolution';
import type { UserModerationDependencies } from './dependencies';
import {
  getPendingVerificationEvents,
  completeTerminalVerificationEvents,
  finalizeResolvedVerificationEvent,
  assertNoQuarantineInProgress,
} from './terminalActions';
import {
  withUserSnapshot,
  getActiveModerationOperation,
  COMBINED_BAN_CLEANUP_OPERATION_KIND,
  withCompletedCombinedBanCleanup,
  withoutActiveModerationOperation,
} from './operationMetadata';
import { tryAbandonRoleQuarantine } from './quarantine';
import {
  recordMemberRemoval,
  getModerationTarget,
  tryRecordModerationOutcomes,
  buildOutcomeMetadata,
  captureModerationAction,
  getUserAccountCreatedAt,
} from './outcomes';
import { reconcileBannedObservedAlerts } from './observedBans';
import type { ModerationTarget } from './contracts';

export async function finalizeSuccessfulMemberBan(
  deps: UserModerationDependencies,
  member: GuildMember,
  reason: string,
  moderator: User,
  detectionEventId?: string
): Promise<boolean> {
  const pendingVerificationEvents = await getPendingVerificationEvents(deps, member);
  const verificationEvent =
    pendingVerificationEvents.length > 0 ? pendingVerificationEvents[0] : null;
  const resolvedAt = new Date();
  let resolvedEvents: Array<{
    event: VerificationEvent;
    previousStatus: VerificationStatus;
  }> = [];

  try {
    resolvedEvents = await completeTerminalVerificationEvents(
      deps,
      pendingVerificationEvents,
      VerificationStatus.BANNED,
      moderator,
      resolvedAt,
      reason,
      withUserSnapshot(null, member.user, member),
      true
    );

    await tryAbandonRoleQuarantine(deps, member.guild.id, member.id, 'drasil_ban', moderator.id);

    await deps.serverMemberRepository.upsertMember(member.guild.id, member.id, {
      verification_status: VerificationStatus.BANNED,
      case_role_active: false,
      last_status_change: new Date(),
    });

    for (const resolvedEvent of resolvedEvents) {
      await finalizeResolvedVerificationEvent(
        deps,
        getModerationTarget(member),
        resolvedEvent.event,
        resolvedEvent.previousStatus,
        VerificationStatus.BANNED,
        moderator,
        resolvedEvent.event.id === verificationEvent?.id,
        {
          notes: reason,
          detectionEventId: detectionEventId ?? resolvedEvent.event.detection_event_id,
        }
      );
    }
  } catch (postBanError) {
    console.error(
      `Ban succeeded for ${member.user.tag}, but post-ban updates failed:`,
      postBanError
    );
  }

  await recordMemberRemoval(
    deps,
    member,
    moderator,
    VerificationStatus.BANNED,
    resolvedEvents,
    verificationEvent,
    reason,
    detectionEventId
  );

  await reconcileBannedObservedAlerts(deps, member.guild.id, member.id, moderator);

  captureModerationAction(
    deps,
    member,
    AdminActionType.BAN,
    moderator,
    verificationEvent?.id,
    detectionEventId ?? verificationEvent?.detection_event_id
  );
  return true;
}

function combinedBanCleanupState(
  targetEvent: VerificationEvent,
  cleanupJobId: string
): 'done' | 'pending' | 'resume' {
  const targetOperation = getActiveModerationOperation(targetEvent.metadata);
  if (
    targetEvent.status === VerificationStatus.BANNED &&
    targetOperation?.operationId === cleanupJobId &&
    targetOperation.caseFinalized
  ) {
    return 'done';
  }
  if (
    targetEvent.status !== VerificationStatus.PENDING &&
    !(
      targetEvent.status === VerificationStatus.BANNED &&
      targetOperation?.operationId === cleanupJobId
    )
  ) {
    if (targetEvent.status === VerificationStatus.BANNED && !targetOperation) {
      return 'done';
    }
    throw new Error(`Verification event ${targetEvent.id} cannot finalize cleanup.`);
  }
  return targetEvent.status === VerificationStatus.BANNED ? 'resume' : 'pending';
}

export async function finalizeSuccessfulCombinedBan(
  deps: UserModerationDependencies,
  guild: Guild,
  userId: string,
  verificationEventId: string,
  cleanupJobId: string,
  reason: string,
  moderator: User,
  detectionEventId?: string
): Promise<boolean> {
  const existingBan = await guild.bans.fetch(userId);
  const verificationEvents = await deps.verificationEventRepository.findByUserAndServer(
    userId,
    guild.id
  );
  const targetEvent = verificationEvents.find((event) => event.id === verificationEventId);
  if (!targetEvent) {
    throw new Error(`Verification event ${verificationEventId} was not found.`);
  }

  const state = combinedBanCleanupState(targetEvent, cleanupJobId);
  if (state === 'done') return true;
  const resolvedAt = new Date();
  const pendingEvents = verificationEvents.filter(
    (event) => event.status === VerificationStatus.PENDING
  );
  let resolvedEvents: Array<{
    event: VerificationEvent;
    previousStatus: VerificationStatus;
  }> = await completeTerminalVerificationEvents(
    deps,
    pendingEvents,
    VerificationStatus.BANNED,
    moderator,
    resolvedAt,
    reason,
    withUserSnapshot(null, existingBan.user)
  );

  if (state === 'resume') {
    resolvedEvents.push({ event: targetEvent, previousStatus: VerificationStatus.PENDING });
  }

  await deps.serverMemberRepository.upsertMember(guild.id, userId, {
    verification_status: VerificationStatus.BANNED,
    case_role_active: false,
    last_status_change: resolvedAt,
  });
  await tryAbandonRoleQuarantine(deps, guild.id, userId, 'drasil_ban', moderator.id);

  const target: ModerationTarget = {
    guildId: guild.id,
    userId,
    userTag: existingBan.user.tag,
    username: existingBan.user.username,
    accountCreatedAt: getUserAccountCreatedAt(existingBan.user),
  };
  for (const resolvedEvent of resolvedEvents) {
    await finalizeResolvedVerificationEvent(
      deps,
      target,
      resolvedEvent.event,
      resolvedEvent.previousStatus,
      VerificationStatus.BANNED,
      moderator,
      resolvedEvent.event.id === verificationEventId,
      {
        notes: reason,
        detectionEventId: detectionEventId ?? resolvedEvent.event.detection_event_id,
        metadata: { source_detail: COMBINED_BAN_CLEANUP_OPERATION_KIND },
      }
    );
  }

  await reconcileBannedObservedAlerts(deps, guild.id, userId, moderator);

  await tryRecordModerationOutcomes(
    deps,
    target,
    getResolutionModerationOutcomeType(VerificationStatus.BANNED),
    ModerationOutcomeSource.DRASIL,
    resolvedEvents.map((resolvedEvent) => resolvedEvent.event),
    {
      actorId: moderator.id,
      reason,
      detectionEventId: detectionEventId ?? targetEvent.detection_event_id ?? null,
      metadata: buildOutcomeMetadata(
        { source_detail: COMBINED_BAN_CLEANUP_OPERATION_KIND },
        existingBan.user
      ),
      recordWithoutVerificationEvent: true,
    }
  );

  const finalizedTargetEvent = await deps.verificationEventRepository.findById(verificationEventId);
  if (!finalizedTargetEvent) {
    throw new Error(`Verification event ${verificationEventId} was not found after finalization.`);
  }
  const markedFinalized = await deps.verificationEventRepository.update(verificationEventId, {
    metadata: withCompletedCombinedBanCleanup(
      finalizedTargetEvent.metadata,
      cleanupJobId,
      resolvedAt
    ),
  });
  if (!markedFinalized) {
    throw new Error(`Failed to mark verification event ${verificationEventId} as finalized.`);
  }

  void deps.productAnalyticsService.captureUserEvent(
    guild.id,
    userId,
    'moderation action completed',
    { action_type: AdminActionType.BAN, source_detail: COMBINED_BAN_CLEANUP_OPERATION_KIND },
    { moderatorId: moderator.id, verificationEventId, detectionEventId }
  );
  return true;
}

export async function clearCombinedBanCleanupMarker(
  deps: UserModerationDependencies,
  verificationEventId: string,
  cleanupJobId: string
): Promise<boolean> {
  const verificationEvent = await deps.verificationEventRepository.findById(verificationEventId);
  if (!verificationEvent) {
    return false;
  }

  const operation = getActiveModerationOperation(verificationEvent.metadata);
  if (!operation || operation.operationId !== cleanupJobId) {
    return false;
  }

  const updatedEvent = await deps.verificationEventRepository.update(verificationEvent.id, {
    metadata: withoutActiveModerationOperation(verificationEvent.metadata),
  });
  return updatedEvent !== null;
}

export async function syncAlreadyBannedUser(
  deps: UserModerationDependencies,
  guild: Guild,
  userId: string,
  moderator: User
): Promise<number> {
  try {
    const existingBan = await guild.bans.fetch(userId).catch(() => null);
    if (!existingBan) {
      throw new Error(`User ${userId} is not banned in guild ${guild.id}`);
    }

    const verificationEvents = await deps.verificationEventRepository.findByUserAndServer(
      userId,
      guild.id
    );
    const pendingVerificationEvents = verificationEvents.filter(
      (event) => event.status === VerificationStatus.PENDING
    );
    assertNoQuarantineInProgress(pendingVerificationEvents);
    await reconcileBannedObservedAlerts(
      deps,
      guild.id,
      userId,
      moderator,
      'confirmed this user is banned'
    );
    if (pendingVerificationEvents.length === 0) {
      await tryAbandonRoleQuarantine(
        deps,
        guild.id,
        userId,
        'sync_existing_discord_ban',
        moderator.id
      );
      return 0;
    }

    const existingBanReason = existingBan.reason?.trim() ?? '';
    const notes = existingBanReason
      ? `Synced existing Discord ban: ${existingBanReason}`
      : 'Synced existing Discord ban.';
    const resolvedAt = new Date();
    const resolvedEvents: Array<{
      event: VerificationEvent;
      previousStatus: VerificationStatus;
    }> = [];

    for (const pendingEvent of pendingVerificationEvents) {
      const previousStatus = pendingEvent.status;
      const eventToUpdate = {
        ...pendingEvent,
        status: VerificationStatus.BANNED,
        resolved_by: moderator.id,
        resolved_at: resolvedAt,
        notes,
        metadata: withUserSnapshot(pendingEvent.metadata, existingBan.user),
      };
      const updatedEvent = await deps.verificationEventRepository.update(
        pendingEvent.id,
        eventToUpdate
      );
      if (!updatedEvent) {
        throw new Error(
          `Account quarantine started before case ${pendingEvent.id} could sync the existing ban.`
        );
      }
      resolvedEvents.push({ event: updatedEvent, previousStatus });
    }

    await deps.serverMemberRepository.upsertMember(guild.id, userId, {
      verification_status: VerificationStatus.BANNED,
      case_role_active: false,
      last_status_change: new Date(),
    });
    await tryAbandonRoleQuarantine(
      deps,
      guild.id,
      userId,
      'sync_existing_discord_ban',
      moderator.id
    );

    const target = {
      guildId: guild.id,
      userId,
      userTag: existingBan.user.tag,
      username: existingBan.user.username,
      accountCreatedAt: getUserAccountCreatedAt(existingBan.user),
    };

    try {
      for (const resolvedEvent of resolvedEvents) {
        await finalizeResolvedVerificationEvent(
          deps,
          target,
          resolvedEvent.event,
          resolvedEvent.previousStatus,
          VerificationStatus.BANNED,
          moderator,
          resolvedEvent.event.id === resolvedEvents[0].event.id,
          {
            notes,
            detectionEventId: resolvedEvent.event.detection_event_id,
          }
        );
      }
    } catch (postSyncError) {
      console.error(
        `Existing ban sync succeeded for ${target.userTag}, but post-sync updates failed:`,
        postSyncError
      );
    }

    await tryRecordModerationOutcomes(
      deps,
      target,
      getResolutionModerationOutcomeType(VerificationStatus.BANNED),
      ModerationOutcomeSource.MIGRATION_OR_SYNC,
      resolvedEvents.map((resolvedEvent) => resolvedEvent.event),
      {
        actorId: moderator.id,
        reason: existingBanReason || null,
        metadata: buildOutcomeMetadata(
          {
            source_detail: 'syncAlreadyBannedUser',
            synced_already_banned: true,
          },
          existingBan.user
        ),
        occurredAt: resolvedAt,
      }
    );

    void deps.productAnalyticsService.captureUserEvent(
      guild.id,
      userId,
      'moderation action completed',
      { action_type: AdminActionType.BAN, synced_already_banned: true },
      {
        moderatorId: moderator.id,
        verificationEventId: resolvedEvents[0].event.id,
        detectionEventId: resolvedEvents[0].event.detection_event_id ?? undefined,
      }
    );

    return resolvedEvents.length;
  } catch (error) {
    console.error(`Failed to sync already-banned user ${userId}:`, error);
    throw error;
  }
}
