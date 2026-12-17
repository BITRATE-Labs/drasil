import { ActionDeniedError, type ExpectedCaseRevision } from '@drasil/application';
import { GuildMember, PartialGuildMember, User } from 'discord.js';
import {
  AdminActionType,
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  ModerationOutcome,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { ModerationOutcomeSource, ModerationOutcomeType } from '../ModerationOutcomeService';
import { isCaseTerminalActionAttempt } from '../../utils/caseRoleRelease';
import { getResolutionModerationOutcomeType } from '../../utils/verificationResolution';
import type { UserModerationDependencies } from './dependencies';
import { type NativeEnforcementLifecycle, KickExecutionError } from './contracts';
import {
  getPendingVerificationEvents,
  claimPendingTerminalActions,
  rollbackPendingTerminalActions,
  completeTerminalVerificationEvents,
  finalizeResolvedVerificationEvent,
} from './terminalActions';
import { withUserSnapshot } from './operationMetadata';
import { tryAbandonRoleQuarantine } from './quarantine';
import {
  recordMemberRemoval,
  getModerationTarget,
  tryRecordModerationOutcomes,
  buildOutcomeMetadata,
  captureModerationAction,
} from './outcomes';
import {
  clearDiscordPendingScreeningState,
  refreshCaseNotification,
  refreshLiveQueueCaseMirror,
} from './caseUpdates';

interface KickProgress {
  acknowledged: boolean;
  dispatched: boolean;
  step: KickExecutionError['step'];
}

function isRejectedKick(error: unknown, dispatched: boolean): boolean {
  return (
    !dispatched ||
    (error !== null &&
      typeof error === 'object' &&
      'status' in error &&
      typeof error.status === 'number' &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 429)
  );
}

async function dispatchKick(
  deps: UserModerationDependencies,
  member: GuildMember,
  reason: string,
  terminalClaim: Awaited<ReturnType<typeof claimPendingTerminalActions>>,
  progress: KickProgress,
  nativeLifecycle?: NativeEnforcementLifecycle
): Promise<void> {
  try {
    await nativeLifecycle?.beforeSend();
    progress.step = 'kick';
    progress.dispatched = true;
    await member.kick(reason);
    progress.acknowledged = true;
    progress.step = 'persistence';
    await nativeLifecycle?.acknowledged();
  } catch (error) {
    const { acknowledged, dispatched, step } = progress;
    const rejected = isRejectedKick(error, dispatched);
    if (!acknowledged && rejected) {
      await rollbackPendingTerminalActions(
        deps,
        terminalClaim.originalEvents,
        terminalClaim.attemptId
      );
    }
    throw new KickExecutionError(
      acknowledged ? 'kicked' : rejected ? 'failed' : 'unknown',
      step,
      error
    );
  }
}

async function applyKickOutcome(
  deps: UserModerationDependencies,
  member: GuildMember,
  moderator: User,
  claimedVerificationEvents: VerificationEvent[],
  progress: KickProgress,
  resolvedAt: Date,
  reason: string,
  detectionEventId?: string
): Promise<Awaited<ReturnType<typeof completeTerminalVerificationEvents>>> {
  const verificationEvent =
    claimedVerificationEvents.length > 0 ? claimedVerificationEvents[0] : null;
  try {
    const resolvedEvents = await completeTerminalVerificationEvents(
      deps,
      claimedVerificationEvents,
      VerificationStatus.KICKED,
      moderator,
      resolvedAt,
      reason,
      withUserSnapshot(null, member.user, member)
    );

    await tryAbandonRoleQuarantine(deps, member.guild.id, member.id, 'drasil_kick', moderator.id);

    await deps.serverMemberRepository.upsertMember(member.guild.id, member.id, {
      verification_status: VerificationStatus.KICKED,
      case_role_active: false,
      last_status_change: new Date(),
    });

    progress.step = 'notification';
    for (const resolvedEvent of resolvedEvents) {
      await finalizeResolvedVerificationEvent(
        deps,
        getModerationTarget(member),
        resolvedEvent.event,
        resolvedEvent.previousStatus,
        VerificationStatus.KICKED,
        moderator,
        resolvedEvent.event.id === verificationEvent?.id,
        {
          notes: reason,
          detectionEventId: detectionEventId ?? resolvedEvent.event.detection_event_id,
        }
      );
    }
    return resolvedEvents;
  } catch (postKickError) {
    console.error(
      `Kick succeeded for ${member.user.tag}, but post-kick updates failed:`,
      postKickError
    );
    throw postKickError;
  }
}

export async function kickUser(
  deps: UserModerationDependencies,
  member: GuildMember,
  reason: string,
  moderator: User,
  detectionEventId?: string,
  nativeLifecycle?: NativeEnforcementLifecycle,
  expectedCase?: ExpectedCaseRevision
): Promise<boolean> {
  const progress: KickProgress = { acknowledged: false, dispatched: false, step: 'persistence' };
  try {
    const pendingVerificationEvents = await getPendingVerificationEvents(deps, member);
    const terminalClaim = await claimPendingTerminalActions(
      deps,
      pendingVerificationEvents,
      undefined,
      undefined,
      expectedCase
    );
    const claimedVerificationEvents = terminalClaim.events;
    const verificationEvent =
      claimedVerificationEvents.length > 0 ? claimedVerificationEvents[0] : null;
    const resolvedAt = new Date();

    await dispatchKick(deps, member, reason, terminalClaim, progress, nativeLifecycle);
    console.log(`Kicked user ${member.user.tag}.`);
    const resolvedEvents = await applyKickOutcome(
      deps,
      member,
      moderator,
      claimedVerificationEvents,
      progress,
      resolvedAt,
      reason,
      detectionEventId
    );
    await recordMemberRemoval(
      deps,
      member,
      moderator,
      VerificationStatus.KICKED,
      resolvedEvents,
      verificationEvent,
      reason,
      detectionEventId
    );

    captureModerationAction(
      deps,
      member,
      AdminActionType.KICK,
      moderator,
      verificationEvent?.id,
      detectionEventId ?? verificationEvent?.detection_event_id
    );
    return true;
  } catch (error) {
    console.error(`Failed to kick user ${member.user.tag}:`, error);
    const { acknowledged, dispatched, step } = progress;
    if (error instanceof KickExecutionError || (!dispatched && error instanceof ActionDeniedError))
      throw error;
    throw new KickExecutionError(
      acknowledged ? 'kicked' : dispatched ? 'unknown' : 'failed',
      step,
      error
    );
  }
}

export async function findLatestKickOutcome(
  deps: UserModerationDependencies,
  serverId: string,
  userId: string
): Promise<ModerationOutcome | null> {
  return (
    (await deps.moderationOutcomeService?.findLatestOutcomeByType(
      serverId,
      userId,
      getResolutionModerationOutcomeType(VerificationStatus.KICKED)
    )) ?? null
  );
}

export async function recordMemberLeftGuild(
  deps: UserModerationDependencies,
  member: GuildMember | PartialGuildMember
): Promise<number> {
  try {
    const verificationEvents = await deps.verificationEventRepository.findByUserAndServer(
      member.id,
      member.guild.id
    );
    const pendingVerificationEvents = verificationEvents.filter(
      (event) => event.status === VerificationStatus.PENDING
    );
    const occurredAt = new Date();
    await clearDiscordPendingScreeningState(deps, member.guild.id, member.id, occurredAt);
    const outcomeMetadata = buildOutcomeMetadata(
      {
        source_detail: 'guildMemberRemove',
        membership_state: 'left_or_removed',
        removal_type: 'left_or_unknown',
        member_left_at: occurredAt.toISOString(),
      },
      member.user,
      member
    );
    const markedEvents: VerificationEvent[] = [];
    await tryAbandonRoleQuarantine(deps, member.guild.id, member.id, 'member_left');

    for (const pendingEvent of pendingVerificationEvents) {
      const updateData: Partial<VerificationEvent> = {
        ...(pendingEvent.case_kind === CaseKind.COMPROMISED_ACCOUNT &&
        !isCaseTerminalActionAttempt(pendingEvent.quarantine_attempt_id)
          ? {
              attention_state: CaseAttentionState.REVIEW_REQUIRED,
              containment_status: CaseContainmentStatus.INCOMPLETE,
              quarantine_attempt_id: null,
              parked_at: null,
              parked_by: null,
            }
          : {}),
        metadata: outcomeMetadata as VerificationEvent['metadata'],
      };
      const updatedEvent = await deps.verificationEventRepository.updatePendingAfterMemberLeft(
        pendingEvent.id,
        pendingEvent.quarantine_attempt_id ?? null,
        updateData
      );
      if (!updatedEvent) {
        continue;
      }
      markedEvents.push(updatedEvent);
      await refreshCaseNotification(deps, updatedEvent);
      await refreshLiveQueueCaseMirror(deps, updatedEvent);
    }

    await tryRecordModerationOutcomes(
      deps,
      getModerationTarget(member),
      ModerationOutcomeType.MEMBER_LEFT,
      ModerationOutcomeSource.UNKNOWN_EXTERNAL,
      markedEvents,
      {
        metadata: outcomeMetadata,
        occurredAt,
        recordWithoutVerificationEvent: true,
      }
    );

    return markedEvents.length;
  } catch (error) {
    console.error(`Failed to record guild member removal for user ${member.id}:`, error);
    throw error;
  }
}
