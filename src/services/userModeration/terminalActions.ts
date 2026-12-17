import { ActionDeniedError, type ExpectedCaseRevision } from '@drasil/application';
import { randomUUID } from 'node:crypto';
import { GuildMember, PartialGuildMember, User } from 'discord.js';
import { Prisma } from '../../db/prisma';
import {
  CaseContainmentStatus,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { ModerationOutcomeSource } from '../ModerationOutcomeService';
import {
  CASE_ROLE_RELEASE_ATTEMPT_PREFIX,
  CASE_TERMINAL_ACTION_ATTEMPT_PREFIX,
  isCaseRoleReleaseLeaseActive,
  isCaseTerminalActionAttempt,
} from '../../utils/caseRoleRelease';
import {
  getResolutionAdminActionType,
  ResolvedVerificationStatus,
} from '../../utils/verificationResolution';
import type { UserModerationDependencies } from './dependencies';
import {
  cancelPendingCaptchaChallenge,
  deleteLiveQueueCaseMirror,
  deleteCaseAttention,
} from './caseUpdates';
import { buildExternalResolutionActorLabel } from './outcomes';
import type { ModerationTarget } from './contracts';

export async function getPendingVerificationEvents(
  deps: UserModerationDependencies,
  member: GuildMember | PartialGuildMember
): Promise<VerificationEvent[]> {
  const verificationEvents = await deps.verificationEventRepository.findByUserAndServer(
    member.id,
    member.guild.id
  );
  return verificationEvents.filter((event) => event.status === VerificationStatus.PENDING);
}

export async function claimPendingTerminalActions(
  deps: UserModerationDependencies,
  events: readonly VerificationEvent[],
  ownedAttemptId?: string,
  reportBanAttempt?: { operationId: string; attemptToken: string },
  expectedCase?: ExpectedCaseRevision
): Promise<{
  events: VerificationEvent[];
  originalEvents: VerificationEvent[];
  attemptId: string | null;
}> {
  // A resolved case must never fall through to a standalone action with no claim.
  if (
    expectedCase &&
    !events.some(
      (event) => event.id === expectedCase.caseId && event.case_revision === expectedCase.revision
    )
  )
    throw new ActionDeniedError('stale_state');
  assertNoQuarantineInProgress(events);
  if (events.length === 0) {
    return { events: [], originalEvents: [], attemptId: null };
  }

  const firstEvent = events[0];
  const attemptId = ownedAttemptId ?? `${CASE_TERMINAL_ACTION_ATTEMPT_PREFIX}${randomUUID()}`;
  const claimedEvents = await deps.verificationEventRepository.claimTerminalActions(
    events.map((event) => event.id),
    firstEvent.server_id,
    firstEvent.user_id,
    attemptId,
    reportBanAttempt,
    expectedCase
  );
  if (!claimedEvents) {
    if (expectedCase) throw new ActionDeniedError('stale_state');
    throw new Error(
      'Account quarantine attention or release started before the terminal action could claim the case.'
    );
  }

  return {
    events: claimedEvents,
    originalEvents: [...events],
    attemptId,
  };
}

export async function rollbackPendingTerminalActions(
  deps: UserModerationDependencies,
  events: readonly VerificationEvent[],
  attemptId: string | null
): Promise<void> {
  if (!attemptId) {
    return;
  }
  await Promise.allSettled(
    events.map((event) =>
      deps.verificationEventRepository.updateQuarantineAttempt(event.id, attemptId, {
        case_kind: event.case_kind,
        attention_state: event.attention_state,
        containment_status: event.containment_status,
        parked_at: event.parked_at,
        parked_by: event.parked_by,
      })
    )
  );
}

export async function completeTerminalVerificationEvents(
  deps: UserModerationDependencies,
  events: readonly VerificationEvent[],
  status: VerificationStatus.BANNED | VerificationStatus.KICKED,
  moderator: User,
  resolvedAt: Date,
  notes: string,
  metadataPatch: VerificationEvent['metadata'],
  clearActiveModerationOperation = false
): Promise<Array<{ event: VerificationEvent; previousStatus: VerificationStatus }>> {
  const terminalAttemptIds = [
    ...new Set(
      events
        .map((event) => event.quarantine_attempt_id)
        .filter(
          (attemptId): attemptId is string =>
            typeof attemptId === 'string' && isCaseTerminalActionAttempt(attemptId)
        )
    ),
  ];
  if (terminalAttemptIds.length > 1) {
    throw new Error('Pending cases have conflicting terminal-action ownership.');
  }
  const completedEvents = await deps.verificationEventRepository.completeTerminalActions(
    events.map((event) => ({
      id: event.id,
      metadata: metadataPatch,
      clearActiveModerationOperation,
      requiresTerminalActionClaim: isCaseTerminalActionAttempt(event.quarantine_attempt_id),
    })),
    terminalAttemptIds[0] ?? null,
    status,
    moderator.id,
    resolvedAt,
    notes
  );
  if (!completedEvents) {
    throw new Error(`Failed to atomically update verification events to ${status}.`);
  }
  const completedById = new Map(completedEvents.map((event) => [event.id, event]));
  return events.map((event) => ({
    event: completedById.get(event.id) as VerificationEvent,
    previousStatus: event.status,
  }));
}

export function assertNoQuarantineInProgress(
  events: readonly VerificationEvent[],
  allowExpiredCaseRoleRelease = false
): void {
  if (
    events.some(
      (event) =>
        event.containment_status === CaseContainmentStatus.IN_PROGRESS &&
        !(
          allowExpiredCaseRoleRelease &&
          event.quarantine_attempt_id?.startsWith(CASE_ROLE_RELEASE_ATTEMPT_PREFIX) === true &&
          !isCaseRoleReleaseLeaseActive(
            event.quarantine_attempt_id,
            event.quarantine_lease_renewed_at
          )
        )
    )
  ) {
    throw new Error(
      'Account quarantine is currently in progress. Wait for containment to finish before resolving this case.'
    );
  }
}

export async function finalizeExternallyResolvedVerificationEvent(
  deps: UserModerationDependencies,
  verificationEvent: VerificationEvent,
  newStatus: VerificationStatus.BANNED | VerificationStatus.KICKED,
  source: ModerationOutcomeSource,
  actorId?: string | null
): Promise<void> {
  await cancelPendingCaptchaChallenge(deps, verificationEvent);
  await deps.threadManager.resolveVerificationThread(
    verificationEvent,
    newStatus,
    buildExternalResolutionActorLabel(source, actorId)
  );

  if (verificationEvent.notification_message_id) {
    try {
      await deps.notificationManager.updateNotificationButtons(verificationEvent, newStatus);
    } catch (error) {
      console.warn(
        `Failed to update notification buttons for externally resolved case ${verificationEvent.id}:`,
        error
      );
    }
  }

  await deleteLiveQueueCaseMirror(deps, verificationEvent.id);
  await deleteCaseAttention(deps, verificationEvent.id);
}

export async function finalizeResolvedVerificationEvent(
  deps: UserModerationDependencies,
  target: ModerationTarget,
  verificationEvent: VerificationEvent,
  previousStatus: VerificationStatus,
  newStatus: ResolvedVerificationStatus,
  moderator: User,
  strictNotification: boolean,
  options: {
    notes?: string | null;
    detectionEventId?: string | null;
    metadata?: Record<string, unknown>;
  } = {}
): Promise<void> {
  const actionType = getResolutionAdminActionType(newStatus);

  await cancelPendingCaptchaChallenge(deps, verificationEvent);
  await deps.threadManager.resolveVerificationThread(verificationEvent, newStatus, moderator.id);

  const logged = await deps.notificationManager.logActionToMessage(
    verificationEvent,
    actionType,
    moderator
  );
  if (!logged && strictNotification) {
    throw new Error(`Failed to log ${actionType} action for ${target.userTag}`);
  }

  if (verificationEvent.notification_message_id || strictNotification) {
    try {
      await deps.notificationManager.updateNotificationButtons(verificationEvent, newStatus);
    } catch (error) {
      if (strictNotification) {
        throw error;
      }
      console.warn(
        `Failed to update notification buttons for duplicate resolved case ${verificationEvent.id}:`,
        error
      );
    }
  }

  await deps.adminActionService.recordAction({
    server_id: target.guildId,
    user_id: target.userId,
    admin_id: moderator.id,
    verification_event_id: verificationEvent.id,
    detection_event_id: options.detectionEventId,
    action_type: actionType,
    previous_status: previousStatus,
    new_status: newStatus,
    notes: options.notes ?? null,
    metadata: options.metadata as unknown as Prisma.JsonValue | undefined,
  });

  await deleteLiveQueueCaseMirror(deps, verificationEvent.id);
  await deleteCaseAttention(deps, verificationEvent.id);
}
