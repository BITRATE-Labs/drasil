import { metadataToRecord } from '../../utils/metadataRecord';
import { randomUUID } from 'node:crypto';
import { Guild, GuildMember, User } from 'discord.js';
import {
  AdminActionType,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { ModerationOutcomeSource } from '../ModerationOutcomeService';
import {
  CASE_ROLE_RELEASE_ATTEMPT_PREFIX,
  CASE_ROLE_RELEASE_LEASE_MS,
} from '../../utils/caseRoleRelease';
import { getResolutionModerationOutcomeType } from '../../utils/verificationResolution';
import type { UserModerationDependencies } from './dependencies';
import {
  getPendingVerificationEvents,
  assertNoQuarantineInProgress,
  finalizeResolvedVerificationEvent,
} from './terminalActions';
import { withUserSnapshot, buildUserSnapshot } from './operationMetadata';
import { tryRestoreRoleQuarantine, tryAbandonRoleQuarantine } from './quarantine';
import {
  getModerationTarget,
  tryRecordModerationOutcomes,
  buildOutcomeMetadata,
  captureModerationAction,
} from './outcomes';

interface ResolvedEvent {
  event: VerificationEvent;
  previousStatus: VerificationStatus;
}

interface RoleRelease {
  releaseAttemptId: string;
  releaseClaimedEventIds: Set<string>;
  eventsToRollback: Map<string, VerificationEvent>;
  configuredRoleRemoved: boolean;
  removedPersistedRoleIds: Set<string>;
}

function recordRestoredEvent(
  resolvedEvents: ResolvedEvent[],
  event: VerificationEvent | null
): void {
  if (!event) return;
  const index = resolvedEvents.findIndex((resolved) => resolved.event.id === event.id);
  if (index >= 0) resolvedEvents[index] = { ...resolvedEvents[index], event };
}

async function claimRelease(
  deps: UserModerationDependencies,
  member: GuildMember,
  pendingVerificationEvents: VerificationEvent[],
  release: RoleRelease
): Promise<void> {
  const { releaseAttemptId, releaseClaimedEventIds, eventsToRollback } = release;
  const releaseStaleBefore = new Date(Date.now() - CASE_ROLE_RELEASE_LEASE_MS);
  for (const pendingEvent of pendingVerificationEvents) {
    if (pendingEvent.case_kind !== CaseKind.COMPROMISED_ACCOUNT) {
      continue;
    }

    const claimedEvent = await deps.verificationEventRepository.claimCaseRoleRelease(
      pendingEvent.id,
      member.guild.id,
      member.id,
      releaseAttemptId,
      releaseStaleBefore
    );
    if (!claimedEvent) {
      throw new Error(`Failed to claim case ${pendingEvent.id} for verification release.`);
    }
    releaseClaimedEventIds.add(pendingEvent.id);
    eventsToRollback.set(pendingEvent.id, pendingEvent);
  }
}

async function removeReleasedRoles(
  deps: UserModerationDependencies,
  member: GuildMember,
  pendingVerificationEvents: VerificationEvent[],
  release: RoleRelease
): Promise<void> {
  const persistedCaseRoleIds = new Set(
    pendingVerificationEvents
      .map((pendingEvent) => pendingEvent.quarantine_case_role_id)
      .filter((roleId): roleId is string => typeof roleId === 'string' && roleId.length > 0)
  );
  const requiresConfiguredCaseRoleRemoval = pendingVerificationEvents.some(
    (pendingEvent) =>
      pendingEvent.case_kind !== CaseKind.COMPROMISED_ACCOUNT ||
      !pendingEvent.quarantine_case_role_id
  );
  if (requiresConfiguredCaseRoleRemoval) {
    release.configuredRoleRemoved = await deps.roleManager.removeCaseRole(member);
    if (!release.configuredRoleRemoved) {
      throw new Error(`Failed to remove case role from ${member.user.tag}`);
    }
  }
  for (const roleId of persistedCaseRoleIds) {
    const wasPresent = member.roles.cache.has(roleId);
    const removed = await deps.roleManager.removeCaseRole(member, roleId);
    if (!removed) {
      throw new Error(`Failed to remove assigned quarantine role ${roleId}.`);
    }
    if (wasPresent) {
      release.removedPersistedRoleIds.add(roleId);
    }
  }
}

async function rollbackRelease(
  deps: UserModerationDependencies,
  member: GuildMember,
  release: RoleRelease
): Promise<void> {
  const {
    releaseAttemptId,
    releaseClaimedEventIds,
    eventsToRollback,
    configuredRoleRemoved,
    removedPersistedRoleIds,
  } = release;
  let releaseClaimRolledBack = releaseClaimedEventIds.size === 0;
  for (const pendingEvent of eventsToRollback.values()) {
    try {
      if (releaseClaimedEventIds.has(pendingEvent.id)) {
        const rolledBack = await deps.verificationEventRepository.rollbackCaseRoleRelease(
          pendingEvent.id,
          releaseAttemptId
        );
        releaseClaimRolledBack ||= rolledBack !== null;
      } else {
        await deps.verificationEventRepository.update(pendingEvent.id, pendingEvent, {
          touchUpdatedAt: false,
          preservePendingCaseState: true,
        });
      }
    } catch (rollbackError) {
      console.warn(
        `Failed to roll back case ${pendingEvent.id} after verification failed:`,
        rollbackError
      );
    }
  }
  if (releaseClaimRolledBack && (configuredRoleRemoved || removedPersistedRoleIds.size > 0)) {
    try {
      const configuredRoleRestored = configuredRoleRemoved
        ? await deps.roleManager.assignCaseRole(member)
        : true;
      const persistedRoleResults = await Promise.all(
        [...removedPersistedRoleIds].map((roleId) =>
          deps.roleManager.assignCaseRole(member, roleId)
        )
      );
      if (!configuredRoleRestored || persistedRoleResults.some((restored) => !restored)) {
        console.warn(
          `Failed to restore one or more case roles for ${member.user.tag} after verification failed.`
        );
      }
    } catch (restoreError) {
      console.warn(
        `Failed to restore case role for ${member.user.tag} after verification failed:`,
        restoreError
      );
    }
  }
}

/**
 * Removes the case role from a guild member and updates their verification status
 * @param member The guild member to verify (unrestrict)
 * @param moderator The user who performed the verification
 * @returns Promise resolving to true if successful, false if the role couldn't be removed
 */
export async function verifyUser(
  deps: UserModerationDependencies,
  member: GuildMember,
  moderator: User
): Promise<boolean> {
  const release: RoleRelease = {
    releaseAttemptId: `${CASE_ROLE_RELEASE_ATTEMPT_PREFIX}${randomUUID()}`,
    releaseClaimedEventIds: new Set(),
    eventsToRollback: new Map(),
    configuredRoleRemoved: false,
    removedPersistedRoleIds: new Set(),
  };
  const { releaseAttemptId, releaseClaimedEventIds } = release;
  let releaseCommitted = false;
  try {
    const pendingVerificationEvents = await getPendingVerificationEvents(deps, member);
    assertNoQuarantineInProgress(pendingVerificationEvents, true);
    const verificationEvent =
      pendingVerificationEvents.length > 0 ? pendingVerificationEvents[0] : null;

    if (!verificationEvent) {
      throw new Error('No active verification event found to verify');
    }

    await claimRelease(deps, member, pendingVerificationEvents, release);
    await removeReleasedRoles(deps, member, pendingVerificationEvents, release);
    const resolvedAt = new Date();
    const completedEvents = await deps.verificationEventRepository.completeVerificationRelease(
      pendingVerificationEvents.map((pendingEvent) => ({
        id: pendingEvent.id,
        metadata: withUserSnapshot(null, member.user, member),
        requiresCaseRoleReleaseClaim: releaseClaimedEventIds.has(pendingEvent.id),
      })),
      releaseAttemptId,
      moderator.id,
      resolvedAt
    );
    if (!completedEvents) {
      throw new Error('Failed to atomically update verification events to VERIFIED.');
    }
    const completedEventsById = new Map(completedEvents.map((event) => [event.id, event]));
    const resolvedEvents = pendingVerificationEvents.map((pendingEvent) => ({
      event: completedEventsById.get(pendingEvent.id) as VerificationEvent,
      previousStatus: pendingEvent.status,
    }));
    releaseCommitted = true;

    const restoreResult = await tryRestoreRoleQuarantine(
      deps,
      member,
      resolvedEvents[0]?.event ?? verificationEvent,
      moderator
    );
    recordRestoredEvent(resolvedEvents, restoreResult.verificationEvent);
    await deps.serverMemberRepository.upsertMember(member.guild.id, member.id, {
      case_role_active: false,
      verification_status: VerificationStatus.VERIFIED,
      last_status_change: new Date(),
      last_verified_at: new Date().toISOString(),
    });

    for (const resolvedEvent of resolvedEvents) {
      await finalizeResolvedVerificationEvent(
        deps,
        getModerationTarget(member),
        resolvedEvent.event,
        resolvedEvent.previousStatus,
        VerificationStatus.VERIFIED,
        moderator,
        resolvedEvent.event.id === verificationEvent.id,
        {
          metadata: restoreResult.metadata
            ? { role_quarantine: restoreResult.metadata }
            : undefined,
        }
      );
    }

    await tryRecordModerationOutcomes(
      deps,
      getModerationTarget(member),
      getResolutionModerationOutcomeType(VerificationStatus.VERIFIED),
      ModerationOutcomeSource.DRASIL,
      resolvedEvents.map((resolvedEvent) => resolvedEvent.event),
      {
        actorId: moderator.id,
        metadata: buildOutcomeMetadata(
          restoreResult.metadata ? { role_quarantine: restoreResult.metadata } : {},
          member.user,
          member
        ),
      }
    );

    console.log(`User ${member.user.tag} verification process completed successfully.`);
    captureModerationAction(
      deps,
      member,
      AdminActionType.VERIFY,
      moderator,
      verificationEvent.id,
      verificationEvent.detection_event_id
    );
    return true; // Verification process completed successfully
  } catch (error) {
    if (!releaseCommitted) await rollbackRelease(deps, member, release);
    console.error(`Failed to verify user ${member.user.tag}:`, error);
    throw error;
  }
}

async function clearOrphanedRestriction(
  deps: UserModerationDependencies,
  member: GuildMember | null,
  roleActive: boolean,
  guild: Guild,
  userId: string,
  moderator: User
): Promise<void> {
  if (member && roleActive) {
    const roleRemoved = await deps.roleManager.removeCaseRole(member);
    if (!roleRemoved) {
      throw new Error(`Failed to remove case role from ${member.user.tag}`);
    }

    await tryRestoreRoleQuarantine(deps, member, null, moderator);

    await deps.serverMemberRepository.upsertMember(guild.id, userId, {
      case_role_active: false,
      verification_status: VerificationStatus.CLOSED_NO_ACTION,
      last_status_change: new Date(),
      updated_by: moderator.id,
    });
  } else if (!member) {
    await tryAbandonRoleQuarantine(
      deps,
      guild.id,
      userId,
      'close_no_action_member_absent',
      moderator.id
    );
  }
}

async function closePendingCases(
  deps: UserModerationDependencies,
  pendingVerificationEvents: VerificationEvent[],
  member: GuildMember | null,
  moderator: User,
  resolvedAt: Date,
  resolutionNotes: string
): Promise<ResolvedEvent[]> {
  const resolvedEvents: ResolvedEvent[] = [];
  for (const pendingEvent of pendingVerificationEvents) {
    const previousStatus = pendingEvent.status;
    const eventToUpdate = {
      ...pendingEvent,
      status: VerificationStatus.CLOSED_NO_ACTION,
      resolved_by: moderator.id,
      resolved_at: resolvedAt,
      notes: resolutionNotes,
      metadata: {
        ...metadataToRecord(pendingEvent.metadata),
        ...(member ? { user_snapshot: buildUserSnapshot(member.user, member) } : {}),
        ...(!member ? { membership_state: 'left_or_removed' } : {}),
        closed_no_action_at: resolvedAt.toISOString(),
      } as VerificationEvent['metadata'],
    };
    const updatedEvent = await deps.verificationEventRepository.update(
      pendingEvent.id,
      eventToUpdate
    );
    if (!updatedEvent) {
      throw new Error(
        `Account quarantine started before case ${pendingEvent.id} could close with no action.`
      );
    }
    resolvedEvents.push({ event: updatedEvent, previousStatus });
  }
  return resolvedEvents;
}

interface CloseContext {
  member: GuildMember | null;
  guild: Guild;
  userId: string;
  moderator: User;
  resolvedEvents: ResolvedEvent[];
  resolvedAt: Date;
  resolutionNotes: string;
  /** Extra admin-action metadata, such as the automated actor's reason. */
  actionMetadata?: Record<string, unknown>;
}

async function finalizeClosure(
  deps: UserModerationDependencies,
  context: CloseContext,
  roleQuarantine: Record<string, unknown> | null
): Promise<void> {
  const { member, guild, userId, moderator, resolvedEvents, resolvedAt, resolutionNotes } = context;
  const actionMetadata = {
    ...context.actionMetadata,
    ...(roleQuarantine ? { role_quarantine: roleQuarantine } : {}),
  };
  await deps.serverMemberRepository.upsertMember(guild.id, userId, {
    case_role_active: false,
    verification_status: VerificationStatus.CLOSED_NO_ACTION,
    last_status_change: resolvedAt,
    updated_by: moderator.id,
  });

  const target = member
    ? getModerationTarget(member)
    : {
        guildId: guild.id,
        userId,
        userTag: userId,
        username: null,
        accountCreatedAt: null,
      };

  for (const resolvedEvent of resolvedEvents) {
    await finalizeResolvedVerificationEvent(
      deps,
      target,
      resolvedEvent.event,
      resolvedEvent.previousStatus,
      VerificationStatus.CLOSED_NO_ACTION,
      moderator,
      Boolean(resolvedEvent.event.notification_message_id) &&
        resolvedEvent.event.id === resolvedEvents[0].event.id,
      {
        notes: resolutionNotes,
        detectionEventId: resolvedEvent.event.detection_event_id,
        metadata: Object.keys(actionMetadata).length ? actionMetadata : undefined,
      }
    );
  }

  await tryRecordModerationOutcomes(
    deps,
    target,
    getResolutionModerationOutcomeType(VerificationStatus.CLOSED_NO_ACTION),
    ModerationOutcomeSource.DRASIL,
    resolvedEvents.map((resolvedEvent) => resolvedEvent.event),
    {
      actorId: moderator.id,
      reason: resolutionNotes,
      metadata: member
        ? buildOutcomeMetadata(
            roleQuarantine ? { role_quarantine: roleQuarantine } : {},
            member.user,
            member
          )
        : {},
    }
  );

  void deps.productAnalyticsService.captureUserEvent(
    guild.id,
    userId,
    'moderation action completed',
    { action_type: AdminActionType.CLOSE_NO_ACTION },
    {
      moderatorId: moderator.id,
      verificationEventId: resolvedEvents[0].event.id,
      detectionEventId: resolvedEvents[0].event.detection_event_id ?? undefined,
    }
  );
}

export async function closeCaseNoAction(
  deps: UserModerationDependencies,
  guild: Guild,
  userId: string,
  moderator: User,
  notes?: string | null,
  actionMetadata?: Record<string, unknown>
): Promise<number> {
  try {
    const verificationEvents = await deps.verificationEventRepository.findByUserAndServer(
      userId,
      guild.id
    );
    const pendingVerificationEvents = verificationEvents.filter(
      (event) => event.status === VerificationStatus.PENDING
    );
    assertNoQuarantineInProgress(pendingVerificationEvents);
    if (
      pendingVerificationEvents.some((event) => event.case_kind === CaseKind.COMPROMISED_ACCOUNT)
    ) {
      throw new Error(
        'An account quarantine can only be released with Verify User, Kick User, or Ban User.'
      );
    }

    const member = await guild.members.fetch(userId).catch(() => null);
    const serverMember = await deps.serverMemberRepository.findByServerAndUser(guild.id, userId);
    const shouldRemoveCaseRole = member && serverMember?.case_role_active === true;

    if (pendingVerificationEvents.length === 0) {
      await clearOrphanedRestriction(
        deps,
        member,
        Boolean(shouldRemoveCaseRole),
        guild,
        userId,
        moderator
      );
      return 0;
    }

    const resolvedAt = new Date();
    const resolutionNotes = notes?.trim() || 'Closed with no action.';
    const resolvedEvents = await closePendingCases(
      deps,
      pendingVerificationEvents,
      member,
      moderator,
      resolvedAt,
      resolutionNotes
    );
    if (shouldRemoveCaseRole) {
      const roleRemoved = await deps.roleManager.removeCaseRole(member);
      if (!roleRemoved) {
        throw new Error(`Failed to remove case role from ${member.user.tag}`);
      }
    }

    const restoreResult = member
      ? await tryRestoreRoleQuarantine(deps, member, resolvedEvents[0]?.event ?? null, moderator)
      : { verificationEvent: null, metadata: null };
    if (!member) {
      await tryAbandonRoleQuarantine(
        deps,
        guild.id,
        userId,
        'close_no_action_member_absent',
        moderator.id
      );
    }
    recordRestoredEvent(resolvedEvents, restoreResult.verificationEvent);
    await finalizeClosure(
      deps,
      {
        member,
        guild,
        userId,
        moderator,
        resolvedEvents,
        resolvedAt,
        resolutionNotes,
        actionMetadata,
      },
      restoreResult.metadata
    );
    return resolvedEvents.length;
  } catch (error) {
    console.error(`Failed to close case with no action for user ${userId}:`, error);
    throw error;
  }
}
