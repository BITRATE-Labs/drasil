import { metadataToRecord } from '../../utils/metadataRecord';
import { Message } from 'discord.js';
import {
  CaseKind,
  ModerationQueueItemType,
  ReportIntake,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import type { QueueDependencies } from './dependencies';
import type { ModerationQueueAttentionResult } from './contracts';
import { deleteQueueItems } from './synchronization';
import { getQueueChannel, sendOrEditQueueMessage } from './delivery';
import { toJson, formatAttentionPing, buildAttentionPayload } from './queueMessages';

export async function recordSupportThreadAttention(
  deps: QueueDependencies,
  verificationEvent: VerificationEvent,
  message: Message
): Promise<ModerationQueueAttentionResult> {
  if (verificationEvent.status !== VerificationStatus.PENDING) {
    return { delivered: false, created: false };
  }

  let result: ModerationQueueAttentionResult = { delivered: false, created: false };
  await runAttentionSerialized(deps, `support-thread:${verificationEvent.id}`, async () => {
    result = await upsertAttentionItem(deps, {
      itemType: ModerationQueueItemType.SUPPORT_THREAD_ATTENTION,
      serverId: verificationEvent.server_id,
      userId: verificationEvent.user_id,
      verificationEventId: verificationEvent.id,
      sourceThreadId: message.channelId,
      message,
      title:
        verificationEvent.case_kind === CaseKind.COMPROMISED_ACCOUNT
          ? 'Quarantined User Reports Account Recovery'
          : 'Support Check Reply Needs Review',
      description:
        verificationEvent.case_kind === CaseKind.COMPROMISED_ACCOUNT
          ? `<@${verificationEvent.user_id}> reports that the account has been recovered. Verify ownership before releasing quarantine.`
          : `<@${verificationEvent.user_id}> replied in a pending support-check thread.`,
      subjectFieldName: 'Case',
      subjectFieldValue: `\`${verificationEvent.id}\``,
    });
  });
  return result;
}

export async function recordQuarantineBreachAttention(
  deps: QueueDependencies,
  verificationEvent: VerificationEvent,
  message: Message
): Promise<ModerationQueueAttentionResult> {
  if (
    verificationEvent.status !== VerificationStatus.PENDING ||
    verificationEvent.case_kind !== CaseKind.COMPROMISED_ACCOUNT
  ) {
    return { delivered: false, created: false };
  }

  let result: ModerationQueueAttentionResult = { delivered: false, created: false };
  await runAttentionSerialized(deps, `quarantine-breach:${verificationEvent.id}`, async () => {
    result = await upsertAttentionItem(deps, {
      itemType: ModerationQueueItemType.QUARANTINE_BREACH_ATTENTION,
      serverId: verificationEvent.server_id,
      userId: verificationEvent.user_id,
      verificationEventId: verificationEvent.id,
      sourceThreadId: message.channelId,
      message,
      title: 'Quarantine Containment Breach',
      description: `<@${verificationEvent.user_id}> posted outside the permitted recovery thread while quarantined.`,
      subjectFieldName: 'Case',
      subjectFieldValue: `\`${verificationEvent.id}\``,
    });
  });
  return result;
}

export async function recordReportThreadAttention(
  deps: QueueDependencies,
  reportIntake: ReportIntake,
  message: Message
): Promise<void> {
  await upsertAttentionItem(deps, {
    itemType: ModerationQueueItemType.REPORT_THREAD_ATTENTION,
    serverId: reportIntake.server_id,
    userId: reportIntake.reporter_id,
    reportIntakeId: reportIntake.id,
    sourceThreadId: message.channelId,
    message,
    title: 'Reporter Follow-Up Needs Review',
    description: `<@${reportIntake.reporter_id}> added evidence to a report intake thread.`,
    subjectFieldName: 'Report Intake',
    subjectFieldValue: `\`${reportIntake.id}\``,
  });
}

export async function deleteReportThreadAttention(
  deps: QueueDependencies,
  reportIntakeId: string
): Promise<void> {
  const items = await deps.moderationQueueRepository.listByReportIntake(reportIntakeId);
  await deleteQueueItems(deps, items);
}

async function runAttentionSerialized(
  deps: QueueDependencies,
  key: string,
  work: () => Promise<void>
): Promise<void> {
  const previous = deps.attentionChains.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(work);
  deps.attentionChains.set(key, current);
  try {
    await current;
  } finally {
    if (deps.attentionChains.get(key) === current) {
      deps.attentionChains.delete(key);
    }
  }
}

async function upsertAttentionItem(
  deps: QueueDependencies,
  input: {
    itemType:
      | ModerationQueueItemType.SUPPORT_THREAD_ATTENTION
      | ModerationQueueItemType.QUARANTINE_BREACH_ATTENTION
      | ModerationQueueItemType.REPORT_THREAD_ATTENTION;
    serverId: string;
    userId: string;
    verificationEventId?: string;
    reportIntakeId?: string;
    sourceThreadId: string;
    message: Message;
    title: string;
    description: string;
    subjectFieldName: string;
    subjectFieldValue: string;
  }
): Promise<ModerationQueueAttentionResult> {
  const serverConfig = await deps.configService.getServerConfig(input.serverId);
  const queueChannel = await getQueueChannel(deps, serverConfig.settings);
  if (!queueChannel) {
    return { delivered: false, created: false };
  }

  const existing =
    input.itemType === ModerationQueueItemType.QUARANTINE_BREACH_ATTENTION &&
    input.verificationEventId
      ? await deps.moderationQueueRepository.findAttentionByVerificationEvent(
          input.itemType,
          input.verificationEventId
        )
      : await deps.moderationQueueRepository.findAttentionByThread(
          input.itemType,
          input.sourceThreadId
        );
  if (
    metadataToRecord(existing?.metadata).identity_review ||
    existing?.last_source_message_id === input.message.id
  ) {
    return {
      delivered: Boolean(existing?.queue_channel_id && existing.queue_message_id),
      created: false,
    };
  }

  const item = await deps.moderationQueueRepository.upsert({
    serverId: input.serverId,
    userId: input.userId,
    itemType: input.itemType,
    verificationEventId: input.verificationEventId,
    reportIntakeId: input.reportIntakeId,
    sourceThreadId: input.sourceThreadId,
    lastSourceMessageId: input.message.id,
    lastNotifiedAt: existing?.last_notified_at ?? new Date(),
    metadata: toJson({
      latest_message_url: input.message.url,
      latest_message_author_id: input.message.author.id,
      latest_message_at: new Date(input.message.createdTimestamp).toISOString(),
    }),
  });

  const content = existing
    ? undefined
    : formatAttentionPing(serverConfig.admin_notification_role_id);
  const message = await sendOrEditQueueMessage(
    deps,
    item,
    queueChannel,
    buildAttentionPayload({
      item,
      content,
      title: input.title,
      description: input.description,
      subjectFieldName: input.subjectFieldName,
      subjectFieldValue: input.subjectFieldValue,
      sourceThreadId: input.sourceThreadId,
      message: input.message,
    })
  );
  if (message) {
    await deps.moderationQueueRepository.updateDiscordMessage(
      item.id,
      message.channelId,
      message.id
    );
  }
  return { delivered: message !== null, created: existing === null };
}
