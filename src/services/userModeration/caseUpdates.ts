import { VerificationEvent } from '../../repositories/types';
import type { UserModerationDependencies } from './dependencies';

export async function cancelPendingCaptchaChallenge(
  deps: UserModerationDependencies,
  verificationEvent: VerificationEvent,
  strict = false
): Promise<void> {
  let cancelled = false;
  try {
    cancelled =
      (await deps.captchaChallengeRepository?.cancelPendingForCase(verificationEvent.id)) ?? false;
  } catch (error) {
    if (strict) throw error;
    console.warn(
      `Failed to cancel pending security check for case ${verificationEvent.id}:`,
      error
    );
    return;
  }
  if (!cancelled || !deps.notificationManager.updateCaptchaChallengePresentation) {
    return;
  }
  try {
    const challenge = await deps.captchaChallengeRepository?.findByCaseId(verificationEvent.id);
    if (challenge) {
      await deps.notificationManager.updateCaptchaChallengePresentation(
        verificationEvent,
        challenge
      );
    }
  } catch (error) {
    if (strict) throw error;
    console.warn(
      `Failed to refresh cancelled security-check presentation for case ${verificationEvent.id}:`,
      error
    );
  }
}

export async function deleteLiveQueueCaseMirror(
  deps: UserModerationDependencies,
  verificationEventId: string
): Promise<void> {
  if (!deps.moderationQueueService) {
    return;
  }

  try {
    await deps.moderationQueueService.deleteCaseMirror(verificationEventId);
  } catch (error) {
    console.warn(
      `Failed to delete case ${verificationEventId} from the live moderation queue:`,
      error
    );
  }
}

export async function deleteCaseAttention(
  deps: UserModerationDependencies,
  verificationEventId: string
): Promise<void> {
  if (!deps.moderationQueueService) {
    return;
  }
  try {
    await deps.moderationQueueService.deleteCaseAttention(verificationEventId);
  } catch (error) {
    console.warn(`Failed to delete case attention for ${verificationEventId}:`, error);
  }
}

export async function refreshLiveQueueCaseMirror(
  deps: UserModerationDependencies,
  verificationEvent: VerificationEvent
): Promise<void> {
  if (!deps.moderationQueueService) {
    return;
  }

  try {
    await deps.moderationQueueService.upsertCaseMirror(verificationEvent);
  } catch (error) {
    console.warn(
      `Failed to refresh case ${verificationEvent.id} in the live moderation queue:`,
      error
    );
  }
}

export async function clearDiscordPendingScreeningState(
  deps: UserModerationDependencies,
  serverId: string,
  userId: string,
  observedAt: Date
): Promise<void> {
  await deps.serverMemberRepository
    .updateDiscordMemberPendingState(serverId, userId, false, observedAt)
    .catch((error) => {
      console.warn(
        `Failed to clear Discord pending-screening state for ${userId} in guild ${serverId}:`,
        error
      );
    });

  await deps.moderationQueueService
    ?.deletePendingScreeningMember(serverId, userId)
    .catch((error) => {
      console.warn(
        `Failed to delete pending-screening queue item for ${userId} in guild ${serverId}:`,
        error
      );
    });
}

export async function refreshCaseNotification(
  deps: UserModerationDependencies,
  verificationEvent: VerificationEvent
): Promise<void> {
  if (!verificationEvent.notification_message_id) {
    return;
  }

  try {
    await deps.notificationManager.updateNotificationButtons(
      verificationEvent,
      verificationEvent.status
    );
  } catch (error) {
    console.warn(`Failed to refresh case notification ${verificationEvent.id}:`, error);
  }
}
