import { User } from 'discord.js';
import { AdminActionType, DetectionEvent } from '../../repositories/types';
import { createAccountingExclusionMetadata } from '../../utils/detectionEventAccounting';
import type { SecurityActionDependencies } from './dependencies';
import {
  getAuditDetectionForModerator,
  ensureAuditEntitiesExist,
  recordObservedAction,
  rollbackDetectionMetadata,
  getObservedAction,
} from './observedActions';
import { runModerationQueueTask } from './detectionRecords';

export async function changeDetectionAccounting(
  deps: SecurityActionDependencies,
  guildId: string,
  detectionEventId: string,
  moderator: User,
  change: 'restore' | 'exclude',
  reason?: string
): Promise<DetectionEvent | null> {
  const detectionEvent = await getAuditDetectionForModerator(
    deps,
    guildId,
    detectionEventId,
    moderator.id
  );
  if (!detectionEvent) {
    return null;
  }

  return change === 'exclude'
    ? excludeDetection(deps, detectionEvent, moderator, reason)
    : restoreDetection(deps, detectionEvent, moderator, reason);
}

async function excludeDetection(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent,
  moderator: User,
  reason?: string
): Promise<DetectionEvent | null> {
  const accountingReason = reason?.trim() || 'Marked false positive';
  const accountingScope = detectionEvent.server_id ? 'server' : 'global';
  await ensureAuditEntitiesExist(deps, detectionEvent);
  const updatedDetectionEvent = await deps.detectionEventsRepository.markExcludedFromAccounting(
    detectionEvent.id,
    createAccountingExclusionMetadata(moderator.id, accountingReason, accountingScope)
  );
  if (!updatedDetectionEvent) {
    return null;
  }

  try {
    await recordObservedAction(deps, {
      serverId: detectionEvent.server_id,
      userId: detectionEvent.user_id,
      moderator,
      detectionEvent: updatedDetectionEvent,
      actionType: AdminActionType.FALSE_POSITIVE,
      notes: accountingReason,
    });
  } catch (error) {
    await rollbackDetectionMetadata(deps, detectionEvent);
    throw error;
  }

  return updatedDetectionEvent;
}

async function restoreDetection(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent,
  moderator: User,
  reason?: string
): Promise<DetectionEvent | null> {
  await ensureAuditEntitiesExist(deps, detectionEvent);
  const observedAction = getObservedAction(detectionEvent);
  const updatedDetectionEvent = await deps.detectionEventsRepository.clearAccountingExclusion(
    detectionEvent.id
  );
  if (!updatedDetectionEvent) {
    return null;
  }

  let actionRecorded = false;
  try {
    await recordObservedAction(deps, {
      serverId: detectionEvent.server_id,
      userId: detectionEvent.user_id,
      moderator,
      detectionEvent: updatedDetectionEvent,
      actionType: AdminActionType.UNDO_OBSERVED_ACTION,
      notes: reason?.trim() || 'Restored detection to future accounting.',
    });
    actionRecorded = true;
    if (observedAction === AdminActionType.FALSE_POSITIVE) {
      await deps.notificationManager.restoreObservedDetectionActions(
        detectionEvent.id,
        'restored this detection to future accounting',
        moderator
      );
    }
    await runModerationQueueTask(
      deps,
      `restore observed alert ${updatedDetectionEvent.id} to the live moderation queue`,
      (moderationQueueService) =>
        moderationQueueService.upsertObservedAlertMirror(updatedDetectionEvent)
    );
  } catch (error) {
    if (!actionRecorded) {
      await rollbackDetectionMetadata(deps, detectionEvent);
    }
    throw error;
  }

  return updatedDetectionEvent;
}
