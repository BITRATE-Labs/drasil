import { metadataToRecord } from '../../utils/metadataRecord';
import {
  CaseAttentionState,
  DetectionEvent,
  ModerationQueueItemType,
  ServerMember,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import { readAutomaticModerationResponse } from '@drasil/application';
import type { QueueDependencies } from './dependencies';
import {
  toJson,
  buildCaseMirrorPayload,
  hasObservedAction,
  hasObservedNotification,
  buildObservedAlertPayload,
  buildPendingScreeningPayload,
} from './queueMessages';
import { getQueueChannel, sendOrEditQueueMessage } from './delivery';
import { deleteQueueItems } from './synchronization';
import type { ScreeningMirror, QueueTextChannel } from './contracts';
import { staffChannel } from './identityReview';

export async function upsertCaseMirror(
  deps: QueueDependencies,
  verificationEvent: VerificationEvent
): Promise<void> {
  if (
    verificationEvent.status !== VerificationStatus.PENDING ||
    verificationEvent.attention_state === CaseAttentionState.PARKED
  ) {
    await deps.actions.deleteCaseMirror(verificationEvent.id);
    return;
  }

  // The web inbox uses this durable mirror for case failure summaries without a Discord queue.
  const item = await deps.moderationQueueRepository.upsert({
    serverId: verificationEvent.server_id,
    userId: verificationEvent.user_id,
    itemType: ModerationQueueItemType.CASE_MIRROR,
    verificationEventId: verificationEvent.id,
    detectionEventId: verificationEvent.detection_event_id,
    metadata: toJson({ refreshed_at: new Date().toISOString() }),
  });

  const serverConfig = await deps.configService.getServerConfig(verificationEvent.server_id);
  const queueChannel = await getQueueChannel(deps, serverConfig.settings);
  if (!queueChannel) {
    return;
  }

  const responseSettings = getDetectionResponseSettings(serverConfig.settings);
  const message = await sendOrEditQueueMessage(
    deps,
    item,
    queueChannel,
    buildCaseMirrorPayload(deps, verificationEvent, responseSettings.moderatorBanActionEnabled)
  );
  if (message) {
    await deps.moderationQueueRepository.updateDiscordMessage(
      item.id,
      message.channelId,
      message.id
    );
  }
}

export async function deleteCaseMirror(
  deps: QueueDependencies,
  verificationEventId: string
): Promise<void> {
  const items = await deps.moderationQueueRepository.listByCase(verificationEventId);
  await deleteQueueItems(deps, items);
}

export async function deleteCaseAttention(
  deps: QueueDependencies,
  verificationEventId: string
): Promise<void> {
  const items = await deps.moderationQueueRepository.listByVerificationEvent(verificationEventId);
  await deleteQueueItems(
    deps,
    items.filter(
      (item) =>
        item.item_type === ModerationQueueItemType.SUPPORT_THREAD_ATTENTION ||
        item.item_type === ModerationQueueItemType.QUARANTINE_BREACH_ATTENTION
    )
  );
}

export async function upsertObservedAlertMirror(
  deps: QueueDependencies,
  detectionEvent: DetectionEvent
): Promise<void> {
  const response = readAutomaticModerationResponse(detectionEvent.metadata);
  if (
    !detectionEvent.server_id ||
    (response === null &&
      (hasObservedAction(detectionEvent) || !hasObservedNotification(detectionEvent)))
  ) {
    await deps.actions.deleteObservedAlertMirror(detectionEvent.id);
    return;
  }

  const serverId = detectionEvent.server_id;
  const data = {
    serverId,
    userId: detectionEvent.user_id,
    itemType: ModerationQueueItemType.OBSERVED_ALERT_MIRROR,
    detectionEventId: detectionEvent.id,
    metadata: toJson(
      response
        ? { automatic_moderation_response: response }
        : { refreshed_at: new Date().toISOString() }
    ),
  };
  const durableItem = response
    ? await deps.moderationQueueRepository.upsertAutomaticResponseAttention(data, (item) =>
        deps.actions.deleteQueueMessage(item)
      )
    : null;
  if (response && !durableItem) return;
  if (durableItem) {
    detectionEvent = {
      ...detectionEvent,
      metadata: { ...detectionEvent.metadata, ...metadataToRecord(durableItem.metadata) },
    };
  }
  const serverConfig = await deps.configService.getServerConfig(serverId);
  const queueChannel = await getQueueChannel(deps, serverConfig.settings);
  if (!queueChannel) return;
  const item = durableItem ?? (await deps.moderationQueueRepository.upsert(data));

  const responseSettings = getDetectionResponseSettings(serverConfig.settings);
  const message = await sendOrEditQueueMessage(
    deps,
    item,
    queueChannel,
    buildObservedAlertPayload(
      deps,
      detectionEvent,
      responseSettings.moderatorBanActionEnabled,
      item.id
    )
  );
  if (message) {
    await deps.moderationQueueRepository.updateDiscordMessage(
      item.id,
      message.channelId,
      message.id
    );
  }
}

export async function upsertObservedAlertMirrorById(
  deps: QueueDependencies,
  detectionEventId: string
): Promise<void> {
  const detectionEvent = await deps.detectionEventsRepository.findById(detectionEventId);
  if (detectionEvent) {
    await deps.actions.upsertObservedAlertMirror(detectionEvent);
  }
}

export async function deleteObservedAlertMirror(
  deps: QueueDependencies,
  detectionEventId: string
): Promise<void> {
  const items = await deps.moderationQueueRepository.listByObservedAlert(detectionEventId);
  await deleteQueueItems(deps, items);
}

export async function upsertPendingScreeningMember(
  deps: QueueDependencies,
  member: ServerMember,
  thresholdDays: number,
  now: Date = new Date()
): Promise<void> {
  if (!member.discord_member_pending || !member.discord_member_pending_since) {
    await deps.actions.deletePendingScreeningMember(member.server_id, member.user_id);
    return;
  }

  const serverConfig = await deps.configService.getServerConfig(member.server_id);
  const queueChannel = await getQueueChannel(deps, serverConfig.settings);
  if (!queueChannel) {
    return;
  }

  await upsertPendingScreeningMemberInQueue(deps, member, thresholdDays, now, queueChannel);
}

export async function upsertPendingScreeningMembers(
  deps: QueueDependencies,
  serverId: string,
  members: ServerMember[],
  thresholdDays: number,
  now: Date = new Date()
): Promise<ScreeningMirror | null> {
  if (!members.length) return null;
  const serverConfig = await deps.configService.getServerConfig(serverId, {
    forceRefresh: true,
    failOnReadError: true,
  });
  const queueChannel = await getQueueChannel(deps, serverConfig.settings);
  if (!queueChannel || queueChannel.guildId !== serverId) return null;

  const episodes = new Map<string, number>();
  for (const member of members) {
    if (member.server_id !== serverId) {
      continue;
    }

    if (!member.discord_member_pending || !member.discord_member_pending_since) {
      await deps.actions.deletePendingScreeningMember(member.server_id, member.user_id);
      continue;
    }

    const delivered = await upsertPendingScreeningMemberInQueue(
      deps,
      member,
      thresholdDays,
      now,
      queueChannel
    );
    if (delivered) episodes.set(member.user_id, member.discord_member_pending_since.getTime());
  }
  // Mirror delivery can succeed even when a responder cannot follow a channel link.
  const readable = await staffChannel(deps, queueChannel.id, serverConfig, 'screening');
  return readable ? { channelId: queueChannel.id, episodes } : null;
}

async function upsertPendingScreeningMemberInQueue(
  deps: QueueDependencies,
  member: ServerMember,
  thresholdDays: number,
  now: Date,
  queueChannel: QueueTextChannel
): Promise<boolean> {
  const pendingSince = member.discord_member_pending_since;
  if (!pendingSince) {
    await deps.actions.deletePendingScreeningMember(member.server_id, member.user_id);
    return false;
  }

  const item = await deps.moderationQueueRepository.upsert({
    serverId: member.server_id,
    userId: member.user_id,
    itemType: ModerationQueueItemType.PENDING_SCREENING_MEMBER,
    metadata: toJson({
      pending_since: pendingSince.toISOString(),
      threshold_days: thresholdDays,
      last_checked_at: now.toISOString(),
    }),
  });

  const message = await sendOrEditQueueMessage(
    deps,
    item,
    queueChannel,
    buildPendingScreeningPayload(member, thresholdDays, now)
  );
  if (!message) return false;
  const saved = await deps.moderationQueueRepository.updateDiscordMessage(
    item.id,
    message.channelId,
    message.id
  );
  return saved?.queue_channel_id === queueChannel.id && saved.queue_message_id === message.id;
}

export async function deletePendingScreeningMember(
  deps: QueueDependencies,
  serverId: string,
  userId: string
): Promise<void> {
  const item = await deps.moderationQueueRepository.findByPendingScreeningMember(serverId, userId);
  await deleteQueueItems(deps, item ? [item] : []);
}
