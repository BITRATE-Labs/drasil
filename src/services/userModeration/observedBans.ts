import { metadataToRecord } from '../../utils/metadataRecord';
import { readAutomaticModerationResponse } from '@drasil/application';
import { Guild, User } from 'discord.js';
import { Prisma } from '../../db/prisma';
import {
  type AdminAction,
  type DetectionEvent,
  AdminActionType,
  DetectionType,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { ModerationOutcomeSource, ModerationOutcomeType } from '../ModerationOutcomeService';
import type { UserModerationDependencies } from './dependencies';
import type { ObservedBanFinalization, ModerationTarget } from './contracts';

import { completeTerminalVerificationEvents } from './terminalActions';
import { cancelPendingCaptchaChallenge } from './caseUpdates';
import { recordModerationOutcomes } from './outcomes';

interface ObservedBanContext {
  guild: Guild;
  userId: string;
  moderator: User;
  input: ObservedBanFinalization;
  outcomeMetadata: Record<string, unknown>;
  target: ModerationTarget;
}

function isBanAudited(actions: AdminAction[], operationId: string, caseId: string | null): boolean {
  return actions.some(
    (action) =>
      metadataToRecord(action.metadata).report_ban_operation_id === operationId &&
      action.verification_event_id === caseId
  );
}

async function completeLinkedCases(
  deps: UserModerationDependencies,
  context: ObservedBanContext
): Promise<VerificationEvent[]> {
  const { guild, userId, moderator, input, outcomeMetadata } = context;
  const events: VerificationEvent[] = [];
  for (const id of input.caseIds) {
    const event = await deps.verificationEventRepository.findById(id);
    if (!event || event.server_id !== guild.id || event.user_id !== userId)
      throw new Error('Linked ban case is missing or changed.');
    const owned = metadataToRecord(event.metadata).report_ban_operation_id === input.operationId;
    if (event.status === VerificationStatus.BANNED && owned) {
      events.push(event);
      continue;
    }
    if (
      event.status !== VerificationStatus.PENDING ||
      event.quarantine_attempt_id !== input.attemptId
    )
      throw new Error('Linked ban case ownership changed.');
    const completed = await completeTerminalVerificationEvents(
      deps,
      [event],
      VerificationStatus.BANNED,
      moderator,
      input.confirmedAt,
      input.reason,
      outcomeMetadata as VerificationEvent['metadata'],
      true
    );
    events.push(completed[0].event);
  }
  return events;
}

async function closeLinkedCases(
  deps: UserModerationDependencies,
  context: ObservedBanContext,
  events: VerificationEvent[],
  actions: AdminAction[]
): Promise<void> {
  const { input, moderator } = context;
  for (const event of events) {
    await cancelPendingCaptchaChallenge(deps, event, true);
    await deps.threadManager.resolveVerificationThread(
      event,
      VerificationStatus.BANNED,
      moderator.id
    );
    const closure = await deps.threadManager.closeResolvedVerificationThreads(event, {
      execute: true,
    });
    if (closure.results.some((result) => result.error)) {
      throw new Error('Linked ban case thread closure is incomplete.');
    }
    const alreadyAudited = isBanAudited(actions, input.operationId, event.id);
    if (event.notification_message_id && !alreadyAudited) {
      const logged = await deps.notificationManager.logActionToMessage(
        event,
        AdminActionType.BAN,
        moderator
      );
      if (!logged) throw new Error('Linked ban case notification update is incomplete.');
    }
    if (event.notification_message_id)
      await deps.notificationManager.updateNotificationButtons(event, VerificationStatus.BANNED);
    await deps.moderationQueueService?.deleteCaseMirror(event.id);
    await deps.moderationQueueService?.deleteCaseAttention(event.id);
  }
}

async function recordLinkedOutcomes(
  deps: UserModerationDependencies,
  context: ObservedBanContext,
  events: VerificationEvent[],
  actions: AdminAction[]
): Promise<void> {
  const { guild, userId, moderator, input, outcomeMetadata, target } = context;
  for (const event of events.length ? events : [null]) {
    if (!isBanAudited(actions, input.operationId, event?.id ?? null)) {
      await deps.adminActionService.recordAction({
        server_id: guild.id,
        user_id: userId,
        admin_id: moderator.id,
        action_type: AdminActionType.BAN,
        verification_event_id: event?.id ?? null,
        detection_event_id: input.detectionEventId,
        previous_status: event ? VerificationStatus.PENDING : null,
        new_status: VerificationStatus.BANNED,
        notes: input.reason,
        metadata: outcomeMetadata as Prisma.JsonObject,
      });
    }
    if (!deps.moderationOutcomeService)
      throw new Error('Moderation outcome persistence is unavailable.');
    const outcomes = await deps.moderationOutcomeService.findOutcomesForOperation(
      guild.id,
      userId,
      input.operationId
    );
    if (!outcomes.some((outcome) => outcome.verification_event_id === (event?.id ?? null))) {
      await recordModerationOutcomes(
        deps,
        target,
        ModerationOutcomeType.BANNED,
        ModerationOutcomeSource.DRASIL,
        event ? [event] : [],
        {
          actorId: moderator.id,
          reason: input.reason,
          detectionEventId: input.detectionEventId,
          occurredAt: input.confirmedAt,
          recordWithoutVerificationEvent: true,
          metadata: outcomeMetadata,
        }
      );
    }
  }
}

export async function finalizeObservedBan(
  deps: UserModerationDependencies,
  guild: Guild,
  userId: string,
  moderator: User,
  input: ObservedBanFinalization
): Promise<void> {
  const snapshot = input.targetSnapshot;
  const outcomeMetadata = {
    report_ban_operation_id: input.operationId,
    report_intake_id: input.reportId,
    discord_confirmed_at: input.confirmedAt.toISOString(),
    user_snapshot: snapshot,
  };
  const target: ModerationTarget = {
    guildId: guild.id,
    userId,
    userTag: snapshot.tag ?? userId,
    username: snapshot.username ?? null,
    accountCreatedAt: snapshot.account_created_at ? new Date(snapshot.account_created_at) : null,
  };
  const context = { guild, userId, moderator, input, outcomeMetadata, target };
  const events = await completeLinkedCases(deps, context);
  const currentMembership = await deps.serverMemberRepository.markBannedIfNotNewer(
    guild.id,
    userId,
    input.confirmedAt,
    input.joinedAt
  );
  if (currentMembership && deps.roleQuarantineService)
    await deps.roleQuarantineService.abandonActiveSnapshot(
      guild.id,
      userId,
      'drasil_ban',
      moderator.id
    );
  const actions = await deps.adminActionService.getActionsForUser(guild.id, userId);
  await closeLinkedCases(deps, context, events, actions);
  await recordLinkedOutcomes(deps, context, events, actions);
}

function ownedNotificationIds(detections: DetectionEvent[]): Set<unknown> {
  return new Set(
    detections
      .filter((detection) => {
        const metadata = detection.metadata ?? {};
        const response = readAutomaticModerationResponse(metadata);
        return Boolean(
          metadata.report_ban_operation_id ||
          (metadata.observed_action &&
            (metadata.observed_action !== AdminActionType.BAN ||
              metadata.observed_ban_reconciliation_pending !== true)) ||
          response?.caseId ||
          (response?.attention === 'resolved' && metadata.observed_action !== AdminActionType.BAN)
        );
      })
      .map((detection) => detection.metadata?.observed_notification_message_id)
  );
}

function reconciliationMessage(detection: DetectionEvent): string | null {
  const metadata = detection.metadata ?? {};
  const messageId = metadata.observed_notification_message_id;
  // Report and case notifications keep their own reconciliation owner.
  if (
    detection.detection_type === DetectionType.USER_REPORT ||
    detection.latest_verification_event_id ||
    typeof messageId !== 'string' ||
    metadata.report_ban_operation_id ||
    (metadata.observed_action === AdminActionType.BAN &&
      metadata.observed_ban_reconciliation_pending !== true)
  )
    return null;
  return messageId;
}

interface ReconciliationContext {
  repository: NonNullable<UserModerationDependencies['detectionEventsRepository']>;
  ownedMessages: Set<unknown>;
  editedMessages: Set<string>;
  guildId: string;
  userId: string;
  moderator: User;
  actionDescription: string;
}

async function reconcileAlert(
  deps: UserModerationDependencies,
  context: ReconciliationContext,
  detection: DetectionEvent,
  messageId: string
): Promise<void> {
  const {
    repository,
    ownedMessages,
    editedMessages,
    guildId,
    userId,
    moderator,
    actionDescription,
  } = context;
  const metadata = detection.metadata ?? {};
  const resuming = metadata.observed_action === AdminActionType.BAN;
  const claimed = resuming
    ? detection
    : await repository.claimObservedAction(detection.id, {
        observed_action: AdminActionType.BAN,
        observed_action_by: moderator.id,
        observed_action_at: new Date().toISOString(),
        observed_ban_reconciliation_pending: true,
      });
  if (!claimed) return;
  let presentationUpdated = ownedMessages.has(messageId) || editedMessages.has(messageId);
  try {
    if (!presentationUpdated) {
      const updated = await deps.notificationManager.markObservedDetectionActionTaken(
        detection.id,
        resuming ? 'confirmed this user is banned' : actionDescription,
        moderator,
        AdminActionType.BAN
      );
      if (!updated) throw new Error('Observed ban notification update is incomplete.');
      editedMessages.add(messageId);
      presentationUpdated = true;
    }
    const response = readAutomaticModerationResponse(claimed.metadata);
    if (response && response.attention !== 'resolved') {
      const completed = await repository.completeAutomaticResponseAttention({
        detectionEventId: detection.id,
        serverId: guildId,
        userId,
        expectedResponse: response,
        actorId: moderator.id,
        completedAt: new Date(),
      });
      if (!completed) throw new Error('Observed ban attention changed during reconciliation.');
    }
    await deps.moderationQueueService?.deleteObservedAlertMirror(detection.id);
    await repository.patchMetadata(detection.id, {
      observed_ban_reconciliation_pending: false,
    });
  } catch (error) {
    // A successful Discord edit is committed evidence, even if later bookkeeping fails.
    if (!presentationUpdated && !resuming)
      await repository.releaseObservedAction(detection.id, AdminActionType.BAN, moderator.id);
    console.warn(`Ban succeeded but observed alert ${detection.id} reconciliation failed:`, error);
  }
}

export async function reconcileBannedObservedAlerts(
  deps: UserModerationDependencies,
  guildId: string,
  userId: string,
  moderator: User,
  actionDescription = 'banned this user'
): Promise<void> {
  if (!deps.detectionEventsRepository) {
    console.warn('Observed ban reconciliation skipped: detection repository is unavailable.');
    return;
  }
  try {
    const detections = await deps.detectionEventsRepository.findByServerAndUser(guildId, userId);
    const context: ReconciliationContext = {
      repository: deps.detectionEventsRepository,
      ownedMessages: ownedNotificationIds(detections),
      editedMessages: new Set(),
      guildId,
      userId,
      moderator,
      actionDescription,
    };
    for (const detection of detections) {
      const messageId = reconciliationMessage(detection);
      if (messageId !== null) await reconcileAlert(deps, context, detection, messageId);
    }
  } catch (error) {
    console.warn('Ban succeeded but observed alert reconciliation failed:', error);
  }
}
