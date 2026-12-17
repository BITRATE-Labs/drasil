import { GuildMember, Message, User } from 'discord.js';
import { NotificationPreparationError } from '../NotificationManager';
import { DetectionResult } from '../DetectionOrchestrator';
import { VerificationEvent } from '../../repositories/types';
import { getVerificationActionFailures } from '../../utils/verificationActionFailures';
import type { ICaptchaChallengeService } from '../CaptchaChallengeService';
import type { SecurityActionDependencies } from './dependencies';
import {
  recordVerificationActionFailure,
  clearResolvedVerificationActionFailures,
} from './actionFailures';
import { ensurePrivateEvidenceThread } from './evidence';
import { mergeVerificationMetadata } from './caseMetadata';
import type { CaseNotificationRefreshResult } from './contracts';

export async function upsertNotification(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  verificationEvent: VerificationEvent,
  sourceMessage?: Message,
  knownNotification?: Message
): Promise<{ message: Message; event: VerificationEvent }> {
  let updatedEvent = verificationEvent;
  let captchaChallenge: Awaited<ReturnType<ICaptchaChallengeService['findByCaseId']>> = null;
  try {
    captchaChallenge = deps.captchaChallengeService
      ? await deps.captchaChallengeService.findByCaseId(verificationEvent.id)
      : null;
  } catch {
    throw new NotificationPreparationError('captcha_read');
  }
  const notificationMessage = await deps.notificationManager.upsertSuspiciousUserNotification(
    member,
    detectionResult,
    knownNotification
      ? {
          ...updatedEvent,
          notification_message_id: knownNotification.id,
          notification_channel_id: knownNotification.channelId,
        }
      : updatedEvent,
    sourceMessage,
    captchaChallenge
  );
  if (!notificationMessage) {
    throw new Error('Failed to send or update suspicious user notification');
  }
  if (
    updatedEvent.notification_message_id !== notificationMessage.id ||
    updatedEvent.notification_channel_id !== notificationMessage.channelId
  ) {
    try {
      await deps.verificationEventRepository.update(updatedEvent.id, {
        notification_channel_id: notificationMessage.channelId,
        notification_message_id: notificationMessage.id,
      });
    } catch (error) {
      updatedEvent = await recordVerificationActionFailure(
        deps,
        updatedEvent,
        'persistence',
        error,
        'notification_link'
      );
    }
  }
  // Keep the acknowledged receipt even when its linkage write failed.
  updatedEvent = {
    ...updatedEvent,
    notification_channel_id: notificationMessage.channelId,
    notification_message_id: notificationMessage.id,
  };
  updatedEvent = await clearResolvedVerificationActionFailures(deps, updatedEvent, [
    'notification',
  ]);
  return { message: notificationMessage, event: updatedEvent };
}

export async function upsertNotificationAndEnsurePrivateEvidenceThread(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  verificationEvent: VerificationEvent,
  sourceMessage?: Message
): Promise<VerificationEvent> {
  let notificationMessage: Message;
  let accumulatedEvent = verificationEvent;
  try {
    const delivered = await upsertNotification(
      deps,
      member,
      detectionResult,
      accumulatedEvent,
      sourceMessage
    );
    notificationMessage = delivered.message;
    accumulatedEvent = delivered.event;
  } catch (error) {
    return recordVerificationActionFailure(
      deps,
      accumulatedEvent,
      error instanceof NotificationPreparationError ? 'persistence' : 'notification',
      error,
      error instanceof NotificationPreparationError ? error.operation : 'notification'
    );
  }
  accumulatedEvent = await ensurePrivateEvidenceThread(
    deps,
    member,
    accumulatedEvent,
    detectionResult,
    notificationMessage,
    sourceMessage
  );
  let updatedEvent = accumulatedEvent;
  try {
    updatedEvent =
      (await deps.verificationEventRepository.findById(verificationEvent.id)) ?? accumulatedEvent;
  } catch (error) {
    updatedEvent = await recordVerificationActionFailure(
      deps,
      accumulatedEvent,
      'persistence',
      error,
      'case_reload'
    );
  }
  // Retain in-memory failure evidence if an earlier write failed while independent delivery continued.
  const failures = [
    ...new Map(
      [
        ...getVerificationActionFailures(verificationEvent.metadata),
        ...getVerificationActionFailures(accumulatedEvent.metadata),
      ].map((failure) => [failure.action, failure])
    ).values(),
  ];
  if (failures.length) {
    const current = getVerificationActionFailures(updatedEvent.metadata);
    updatedEvent = {
      ...updatedEvent,
      metadata: mergeVerificationMetadata(updatedEvent.metadata, {
        action_failures: [
          ...current,
          ...failures.filter(
            (failure) =>
              !current.some(
                (existing) => existing.action === failure.action && existing.at === failure.at
              )
          ),
        ].map((failure) => ({ ...failure })),
      }),
    };
  }
  try {
    // Reuse the receipt for delivery while retaining reloaded linkage state for persistence.
    return (
      await upsertNotification(
        deps,
        member,
        detectionResult,
        updatedEvent,
        sourceMessage,
        notificationMessage
      )
    ).event;
  } catch (error) {
    const failedEvent = await recordVerificationActionFailure(
      deps,
      updatedEvent,
      error instanceof NotificationPreparationError ? 'persistence' : 'notification',
      error,
      error instanceof NotificationPreparationError ? error.operation : 'notification'
    );
    return {
      ...failedEvent,
      notification_message_id: notificationMessage.id,
      notification_channel_id: notificationMessage.channelId,
    };
  }
}

export async function refreshCaseNotification(
  deps: SecurityActionDependencies,
  guildId: string,
  user: User,
  verificationEventId?: string
): Promise<CaseNotificationRefreshResult> {
  const verificationEvent = verificationEventId
    ? await deps.verificationEventRepository.findById(verificationEventId)
    : ((await deps.verificationEventRepository.findByUserAndServer(user.id, guildId))[0] ?? null);

  if (
    !verificationEvent ||
    verificationEvent.server_id !== guildId ||
    verificationEvent.user_id !== user.id
  ) {
    return {
      refreshed: false,
      message: verificationEventId
        ? `No matching case ${verificationEventId} found for ${user.tag}.`
        : `No verification case found for ${user.tag}.`,
    };
  }

  if (!verificationEvent.notification_message_id) {
    return {
      refreshed: false,
      message: `Case ${verificationEvent.id} has no stored notification message to refresh.`,
      verificationEventId: verificationEvent.id,
      status: verificationEvent.status,
      notificationMessageId: null,
      notificationChannelId: verificationEvent.notification_channel_id,
    };
  }

  try {
    await deps.notificationManager.updateNotificationButtons(
      verificationEvent,
      verificationEvent.status
    );
    return {
      refreshed: true,
      message: `Refreshed ${verificationEvent.status} case notification for ${user.tag}.`,
      verificationEventId: verificationEvent.id,
      status: verificationEvent.status,
      notificationMessageId: verificationEvent.notification_message_id,
      notificationChannelId: verificationEvent.notification_channel_id,
    };
  } catch (error) {
    console.error(`Failed to refresh case notification ${verificationEvent.id}:`, error);
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      refreshed: false,
      message: `Failed to refresh case ${verificationEvent.id} notification: ${message}`,
      verificationEventId: verificationEvent.id,
      status: verificationEvent.status,
      notificationMessageId: verificationEvent.notification_message_id,
      notificationChannelId: verificationEvent.notification_channel_id,
    };
  }
}
