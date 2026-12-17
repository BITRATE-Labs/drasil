import { ModerationQueueItem, ModerationQueueItemType } from '../../repositories/types';
import { readAutomaticModerationResponse } from '@drasil/application';
import type { QueueDependencies } from './dependencies';

export async function syncAllActiveServerQueues(deps: QueueDependencies): Promise<void> {
  const servers = await deps.serverRepository.findAllActive();
  for (const server of servers) {
    await deps.actions.syncServerQueue(server.guild_id).catch((error) => {
      console.warn(`Failed to sync moderation queue for guild ${server.guild_id}:`, error);
    });
  }
}

export async function syncServerQueue(deps: QueueDependencies, serverId: string): Promise<void> {
  const pendingCases =
    await deps.verificationEventRepository.findReviewablePendingByServer(serverId);
  const observedAlerts =
    await deps.detectionEventsRepository.findUnresolvedObservedNotificationsByServer(serverId);

  for (const verificationEvent of pendingCases) {
    await deps.actions.upsertCaseMirror(verificationEvent);
  }
  for (const detectionEvent of observedAlerts) {
    await deps.actions.upsertObservedAlertMirror(detectionEvent);
  }

  await deleteStaleMirrorItems(
    deps,
    serverId,
    new Set(pendingCases.map((event) => event.id)),
    new Set(observedAlerts.map((event) => event.id))
  );
}

export async function clearServerQueue(deps: QueueDependencies, serverId: string): Promise<number> {
  const items = await deps.moderationQueueRepository.listByServer(serverId);
  const deletedCount = await deleteQueueItems(deps, items);
  if (deletedCount !== items.length) {
    throw new Error(
      `Failed to delete ${items.length - deletedCount} live moderation queue message(s); queue configuration was preserved for retry.`
    );
  }
  return deletedCount;
}

async function deleteStaleMirrorItems(
  deps: QueueDependencies,
  serverId: string,
  activeCaseIds: Set<string>,
  activeObservedIds: Set<string>
): Promise<void> {
  const mirrorItems = await deps.moderationQueueRepository.listByServerAndTypes(serverId, [
    ModerationQueueItemType.CASE_MIRROR,
    ModerationQueueItemType.OBSERVED_ALERT_MIRROR,
  ]);
  for (const item of mirrorItems) {
    const staleCase =
      item.item_type === ModerationQueueItemType.CASE_MIRROR &&
      (!item.verification_event_id || !activeCaseIds.has(item.verification_event_id));
    const staleObserved =
      item.item_type === ModerationQueueItemType.OBSERVED_ALERT_MIRROR &&
      (!item.detection_event_id || !activeObservedIds.has(item.detection_event_id));
    try {
      if (
        staleObserved &&
        item.detection_event_id &&
        readAutomaticModerationResponse(item.metadata)
      ) {
        // Revalidate under the detection lock; source enumeration predates concurrent responses.
        await deps.actions.upsertObservedAlertMirrorById(item.detection_event_id);
      } else if (staleCase && item.verification_event_id) {
        await deps.moderationQueueRepository.deleteStaleCaseMirror(item, (current) =>
          deps.actions.deleteQueueMessage(current)
        );
      } else if (staleCase || staleObserved) {
        await deleteQueueItems(deps, [item]);
      }
    } catch (error) {
      console.warn('Stale moderation queue cleanup incomplete', {
        queue_item_id: item.id,
        item_type: item.item_type,
        error_kind: error instanceof Error ? 'error' : 'non_error',
      });
    }
  }
}

export async function deleteQueueItems(
  deps: QueueDependencies,
  items: ModerationQueueItem[]
): Promise<number> {
  const results = await Promise.all(
    items.map(async (item) => {
      if (!(await deps.actions.deleteQueueMessage(item))) {
        return false;
      }

      await deps.moderationQueueRepository.deleteById(item.id);
      return true;
    })
  );
  return results.filter(Boolean).length;
}
