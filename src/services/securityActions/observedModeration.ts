import { metadataToRecord } from '../../utils/metadataRecord';
import { readAutomaticModerationResponse } from '@drasil/application';
import { GuildMember, User } from 'discord.js';
import { type DetectionEvent, AdminActionType, ReportIntakeStatus } from '../../repositories/types';
import { KickExecutionError } from '../UserModerationService';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import type { SecurityActionDependencies } from './dependencies';
import {
  getObservedDetectionForMember,
  hasObservedAction,
  updateDetectionMetadataForObservedAction,
  ensureObservedCase,
  recordObservedAction,
  releaseDetectionMetadataForObservedAction,
  ensureObservedEntitiesExist,
  hasRecordedObservedAction,
  getObservedDetectionForUser,
  getObservedAction,
  restoreDetectionMetadataForObservedAction,
} from './observedActions';
import { readString, runModerationQueueTask, captureMemberAnalytics } from './detectionRecords';
import { isObservedNotificationAdopted } from './caseMetadata';
import { completeObservedResponse } from './observedAlerts';
import {
  closeLinkedReportIntakeForObservedAction,
  restoreLinkedReportIntakeForObservedUndo,
} from './reportCloseout';
import { requireModerationSuccess } from './actionFailures';

export async function openObservedDetectionCase(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionEventId: string,
  moderator: User
): Promise<boolean> {
  const detectionEvent = await getObservedDetectionForMember(deps, member, detectionEventId);
  const linkedReportId = readString(metadataToRecord(detectionEvent.metadata).reportIntakeId);
  if (linkedReportId) {
    const report = await deps.reportIntakeRepository?.findById(linkedReportId);
    if (report && metadataToRecord(report.metadata).report_ban_operation_id)
      throw new Error('Report ban is busy.');
  }
  if (hasObservedAction(detectionEvent)) {
    return false;
  }
  const claimedDetectionEvent = await updateDetectionMetadataForObservedAction(
    deps,
    detectionEvent,
    moderator,
    AdminActionType.OPEN_CASE
  );
  if (!claimedDetectionEvent) {
    return false;
  }
  let actionRecorded = false;
  try {
    const verificationEvent = await ensureObservedCase(deps, member, detectionEvent);
    await recordObservedAction(deps, {
      serverId: member.guild.id,
      userId: member.id,
      moderator,
      detectionEvent: claimedDetectionEvent,
      verificationEvent,
      actionType: AdminActionType.OPEN_CASE,
    });
    actionRecorded = true;
    if (isObservedNotificationAdopted(verificationEvent, detectionEvent)) {
      await deps.notificationManager.logActionToMessage(
        verificationEvent,
        AdminActionType.OPEN_CASE,
        moderator
      );
    } else {
      await deps.notificationManager.markObservedDetectionActionTaken(
        detectionEvent.id,
        'opened a verification case',
        moderator,
        AdminActionType.OPEN_CASE
      );
    }
    const responseTransferred = await completeObservedResponse(
      deps,
      detectionEvent,
      moderator,
      verificationEvent.id
    );
    if (responseTransferred) {
      const source = await deps.detectionEventsRepository.findById(detectionEvent.id);
      const transferred = readAutomaticModerationResponse(source?.metadata);
      if (transferred && !readAutomaticModerationResponse(verificationEvent.metadata)) {
        await deps.verificationEventRepository.patchMetadata(verificationEvent.id, {
          automatic_moderation_response: transferred,
        });
      }
    }
    await syncObservedQueue(deps, detectionEvent);
    await closeLinkedReportIntakeForObservedAction(
      deps,
      claimedDetectionEvent,
      moderator,
      ReportIntakeStatus.ACTIONED,
      'observed_open_case'
    );
    captureMemberAnalytics(
      deps,
      member,
      'observed detection action completed',
      { action_type: AdminActionType.OPEN_CASE },
      {
        moderatorId: moderator.id,
        detectionEventId: detectionEvent.id,
        verificationEventId: verificationEvent.id,
      }
    );
    return true;
  } catch (error) {
    if (!actionRecorded) {
      await releaseDetectionMetadataForObservedAction(
        deps,
        detectionEvent,
        moderator,
        AdminActionType.OPEN_CASE
      );
    }
    throw error;
  }
}

export async function restrictObservedDetection(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionEventId: string,
  moderator: User
): Promise<boolean> {
  return deps.actions.openObservedDetectionCase(member, detectionEventId, moderator);
}

export async function kickObservedDetection(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionEventId: string,
  moderator: User,
  reason: string
): Promise<boolean> {
  const server = await deps.serverRepository.findByGuildId(member.guild.id);
  const settings = getDetectionResponseSettings(server?.settings ?? {});
  if (!settings.observedActionKickEnabled) {
    throw new Error('Observed alert kick actions are disabled by server policy.');
  }

  const detectionEvent = await getObservedDetectionForMember(deps, member, detectionEventId);
  if (hasObservedAction(detectionEvent)) {
    return false;
  }
  const claimedDetectionEvent = await updateDetectionMetadataForObservedAction(
    deps,
    detectionEvent,
    moderator,
    AdminActionType.KICK
  );
  if (!claimedDetectionEvent) {
    return false;
  }
  let actionApplied = false;
  try {
    await ensureObservedEntitiesExist(deps, member.guild.id, member.id);
    const activeVerificationEvent =
      await deps.verificationEventRepository.findActiveByUserAndServer(member.id, member.guild.id);
    const kicked = await deps.userModerationService.kickUser(
      member,
      reason,
      moderator,
      detectionEvent.id
    );
    requireModerationSuccess(kicked, 'kick', member);
    actionApplied = true;
    const actionAlreadyRecorded = await hasRecordedObservedAction(
      deps,
      member.guild.id,
      member.id,
      claimedDetectionEvent.id,
      AdminActionType.KICK
    );
    if (!actionAlreadyRecorded) {
      const currentVerificationEvent = activeVerificationEvent
        ? await deps.verificationEventRepository.findById(activeVerificationEvent.id)
        : null;
      await recordObservedAction(deps, {
        serverId: member.guild.id,
        userId: member.id,
        moderator,
        detectionEvent: claimedDetectionEvent,
        verificationEvent: currentVerificationEvent ?? activeVerificationEvent ?? undefined,
        actionType: AdminActionType.KICK,
        notes: reason,
      });
    }
    await deps.notificationManager.markObservedDetectionActionTaken(
      detectionEvent.id,
      'kicked this user',
      moderator,
      AdminActionType.KICK
    );
    await completeObservedResponse(deps, detectionEvent, moderator);
    await syncObservedQueue(deps, detectionEvent);
    await closeLinkedReportIntakeForObservedAction(
      deps,
      claimedDetectionEvent,
      moderator,
      ReportIntakeStatus.ACTIONED,
      'observed_kick'
    );
    captureMemberAnalytics(
      deps,
      member,
      'observed detection action completed',
      { action_type: AdminActionType.KICK },
      {
        moderatorId: moderator.id,
        detectionEventId: detectionEvent.id,
      }
    );
    return true;
  } catch (error) {
    if (!actionApplied && !(error instanceof KickExecutionError && error.outcome !== 'failed')) {
      await releaseDetectionMetadataForObservedAction(
        deps,
        detectionEvent,
        moderator,
        AdminActionType.KICK
      );
    }
    throw error;
  }
}

async function dismissAutomaticResponse(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent,
  moderator: User
): Promise<boolean> {
  const completed = await completeObservedResponse(deps, detectionEvent, moderator);
  if (completed) {
    try {
      await deps.moderationQueueService?.upsertObservedAlertMirrorById(detectionEvent.id);
    } catch (error) {
      console.error('Automatic response queue cleanup incomplete', {
        detection_event_id: detectionEvent.id,
        error_kind: error instanceof Error ? 'error' : 'non_error',
      });
    }
  }
  return completed;
}

export async function dismissObservedDetection(
  deps: SecurityActionDependencies,
  guildId: string,
  userId: string,
  detectionEventId: string,
  moderator: User,
  actionType: AdminActionType.DISMISS | AdminActionType.FALSE_POSITIVE
): Promise<boolean> {
  const detectionEvent = await getObservedDetectionForUser(deps, guildId, userId, detectionEventId);
  const response = readAutomaticModerationResponse(detectionEvent.metadata);
  if (actionType === AdminActionType.DISMISS && response) {
    return dismissAutomaticResponse(deps, detectionEvent, moderator);
  }
  if (hasObservedAction(detectionEvent)) {
    return false;
  }
  const claimedDetectionEvent = await updateDetectionMetadataForObservedAction(
    deps,
    detectionEvent,
    moderator,
    actionType
  );
  if (!claimedDetectionEvent) {
    return false;
  }
  let actionRecorded = false;
  try {
    await ensureObservedEntitiesExist(deps, guildId, userId);
    await recordObservedAction(deps, {
      serverId: guildId,
      userId,
      moderator,
      detectionEvent: claimedDetectionEvent,
      actionType,
    });
    actionRecorded = true;
    await deps.notificationManager.markObservedDetectionActionTaken(
      detectionEvent.id,
      actionType === AdminActionType.FALSE_POSITIVE
        ? 'marked this detection as a false positive'
        : 'dismissed this alert',
      moderator,
      actionType
    );
    await completeObservedResponse(deps, detectionEvent, moderator);
    await syncObservedQueue(deps, detectionEvent);
    await closeLinkedReportIntakeForObservedAction(
      deps,
      claimedDetectionEvent,
      moderator,
      actionType === AdminActionType.FALSE_POSITIVE
        ? ReportIntakeStatus.FALSE_POSITIVE
        : ReportIntakeStatus.DISMISSED,
      actionType === AdminActionType.FALSE_POSITIVE ? 'observed_false_positive' : 'observed_dismiss'
    );
    void deps.productAnalyticsService.captureUserEvent(
      guildId,
      userId,
      'observed detection action completed',
      { action_type: actionType },
      {
        moderatorId: moderator.id,
        detectionEventId: detectionEvent.id,
      }
    );
    return true;
  } catch (error) {
    if (!actionRecorded) {
      await releaseDetectionMetadataForObservedAction(deps, detectionEvent, moderator, actionType);
    }
    throw error;
  }
}

export async function undoObservedDetectionAction(
  deps: SecurityActionDependencies,
  guildId: string,
  userId: string,
  detectionEventId: string,
  moderator: User
): Promise<AdminActionType.DISMISS | AdminActionType.FALSE_POSITIVE | null> {
  const detectionEvent = await getObservedDetectionForUser(deps, guildId, userId, detectionEventId);
  const observedAction = getObservedAction(detectionEvent);
  if (
    observedAction !== AdminActionType.DISMISS &&
    observedAction !== AdminActionType.FALSE_POSITIVE
  ) {
    return null;
  }

  await ensureObservedEntitiesExist(deps, guildId, userId);
  const restoredDetectionEvent = await deps.detectionEventsRepository.clearObservedAction(
    detectionEvent.id,
    [AdminActionType.DISMISS, AdminActionType.FALSE_POSITIVE]
  );
  if (!restoredDetectionEvent) {
    return null;
  }

  let actionRecorded = false;
  try {
    await recordObservedAction(deps, {
      serverId: guildId,
      userId,
      moderator,
      detectionEvent: restoredDetectionEvent,
      actionType: AdminActionType.UNDO_OBSERVED_ACTION,
      notes:
        observedAction === AdminActionType.FALSE_POSITIVE
          ? 'Undid dismissal and reverted false positive indication.'
          : 'Undid dismissal.',
    });
    actionRecorded = true;
    await deps.notificationManager.restoreObservedDetectionActions(
      detectionEvent.id,
      observedAction === AdminActionType.FALSE_POSITIVE
        ? 'undid the dismissal and reverted the false positive indication'
        : 'undid the dismissal',
      moderator
    );
    await runModerationQueueTask(
      deps,
      `restore observed alert ${restoredDetectionEvent.id} to the live moderation queue`,
      (moderationQueueService) =>
        moderationQueueService.upsertObservedAlertMirror(restoredDetectionEvent)
    );
    await restoreLinkedReportIntakeForObservedUndo(
      deps,
      restoredDetectionEvent,
      moderator,
      observedAction
    );
    void deps.productAnalyticsService.captureUserEvent(
      guildId,
      userId,
      'observed detection action completed',
      {
        action_type: AdminActionType.UNDO_OBSERVED_ACTION,
        previous_action_type: observedAction,
      },
      {
        moderatorId: moderator.id,
        detectionEventId: detectionEvent.id,
      }
    );
    return observedAction;
  } catch (error) {
    if (!actionRecorded) {
      await restoreDetectionMetadataForObservedAction(
        deps,
        detectionEvent,
        moderator,
        observedAction
      );
    }
    throw error;
  }
}

async function syncObservedQueue(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent
): Promise<void> {
  await runModerationQueueTask(
    deps,
    `delete observed alert ${detectionEvent.id} from the live moderation queue`,
    (moderationQueueService) =>
      readAutomaticModerationResponse(detectionEvent.metadata)
        ? moderationQueueService.upsertObservedAlertMirrorById(detectionEvent.id)
        : moderationQueueService.deleteObservedAlertMirror(detectionEvent.id)
  );
}
