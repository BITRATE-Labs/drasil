import { readAutomaticModerationResponse } from '@drasil/application';
import { GuildMember, User } from 'discord.js';
import { AdminActionType, DetectionEvent, VerificationEvent } from '../../repositories/types';
import { createAccountingExclusionMetadata } from '../../utils/detectionEventAccounting';
import type { SecurityActionDependencies } from './dependencies';
import { createDetectionResultFromEvent } from './detectionRecords';
import {
  shouldUseReportReviewThread,
  hasReportReviewThread,
  tryCreateCaseThread,
} from './caseThreads';
import { handleSuspiciousMember } from './caseRouting';
import { upsertNotification } from './caseNotifications';
import { scheduleDelayedThreadRepair } from './threadRepair';

export async function getObservedDetectionForMember(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionEventId: string
): Promise<DetectionEvent> {
  return getObservedDetectionForUser(deps, member.guild.id, member.id, detectionEventId);
}

export async function getObservedDetectionForUser(
  deps: SecurityActionDependencies,
  guildId: string,
  userId: string,
  detectionEventId: string
): Promise<DetectionEvent> {
  const detectionEvent = await deps.detectionEventsRepository.findById(detectionEventId);
  if (!detectionEvent) {
    throw new Error(`Detection event ${detectionEventId} not found`);
  }
  if (detectionEvent.server_id !== guildId || detectionEvent.user_id !== userId) {
    throw new Error(`Detection event ${detectionEventId} does not match selected member`);
  }
  return detectionEvent;
}

export async function getAuditDetectionForModerator(
  deps: SecurityActionDependencies,
  guildId: string,
  detectionEventId: string,
  moderatorId: string
): Promise<DetectionEvent | null> {
  const detectionEvent = await deps.detectionEventsRepository.findById(detectionEventId);
  if (!detectionEvent?.user_id) {
    return null;
  }

  if (detectionEvent.server_id === guildId) {
    return detectionEvent;
  }

  if (detectionEvent.server_id === null && isGlobalAuditAdmin(moderatorId)) {
    return detectionEvent;
  }

  return null;
}

function isGlobalAuditAdmin(userId: string): boolean {
  return (process.env.DRASIL_GLOBAL_ADMIN_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0)
    .includes(userId);
}

export async function ensureAuditEntitiesExist(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent
): Promise<void> {
  await deps.userRepository.getOrCreateUser(detectionEvent.user_id);
  if (detectionEvent.server_id) {
    await ensureObservedEntitiesExist(deps, detectionEvent.server_id, detectionEvent.user_id);
  }
}

export async function ensureObservedCase(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionEvent: DetectionEvent,
  useReportReviewThread?: boolean
): Promise<VerificationEvent> {
  const detectionResult = createDetectionResultFromEvent(deps, detectionEvent);
  const shouldUseReviewThread = useReportReviewThread ?? shouldUseReportReviewThread();
  await handleSuspiciousMember(deps, member, detectionResult, {
    notificationSourceDetectionEvent: detectionEvent,
    useReportReviewThread: shouldUseReviewThread,
  });

  const verificationEvent = await deps.verificationEventRepository.findActiveByUserAndServer(
    member.id,
    member.guild.id
  );
  if (!verificationEvent) {
    throw new Error(`Failed to create or find pending case for ${member.user.tag}`);
  }

  let notificationVerificationEvent = verificationEvent;
  if (
    !verificationEvent.thread_id ||
    (!shouldUseReviewThread && hasReportReviewThread(verificationEvent))
  ) {
    notificationVerificationEvent = await tryCreateCaseThread(
      deps,
      member,
      verificationEvent,
      detectionResult,
      shouldUseReviewThread
    );
    notificationVerificationEvent = (
      await upsertNotification(deps, member, detectionResult, notificationVerificationEvent)
    ).event;
    if (!shouldUseReviewThread) {
      scheduleDelayedThreadRepair(deps, member, notificationVerificationEvent, detectionResult);
    }
  }

  return notificationVerificationEvent;
}

export async function updateDetectionMetadataForObservedAction(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent,
  moderator: User,
  actionType: AdminActionType,
  operationId?: string,
  attemptToken?: string
): Promise<DetectionEvent | null> {
  const metadata: Record<string, unknown> = {
    ...(operationId
      ? { report_ban_operation_id: operationId, report_ban_attempt_token: attemptToken }
      : {}),
    observed_action: actionType,
    observed_action_by: moderator.id,
    observed_action_at: new Date().toISOString(),
  };

  if (actionType === AdminActionType.FALSE_POSITIVE) {
    Object.assign(
      metadata,
      createAccountingExclusionMetadata(moderator.id, 'Marked false positive')
    );
  }

  return deps.detectionEventsRepository.claimObservedAction(detectionEvent.id, metadata);
}

export async function releaseDetectionMetadataForObservedAction(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent,
  moderator: User,
  actionType: AdminActionType
): Promise<void> {
  await deps.detectionEventsRepository.releaseObservedAction(
    detectionEvent.id,
    actionType,
    moderator.id
  );
}

export async function restoreDetectionMetadataForObservedAction(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent,
  moderator: User,
  actionType: AdminActionType
): Promise<void> {
  const metadata = getDetectionMetadataSnapshot(detectionEvent);

  await deps.detectionEventsRepository.claimObservedAction(detectionEvent.id, {
    observed_action: actionType,
    observed_action_by:
      typeof metadata.observed_action_by === 'string' ? metadata.observed_action_by : moderator.id,
    observed_action_at:
      typeof metadata.observed_action_at === 'string'
        ? metadata.observed_action_at
        : new Date().toISOString(),
  });
}

function getDetectionMetadataSnapshot(detectionEvent: DetectionEvent): Record<string, unknown> {
  return detectionEvent.metadata &&
    typeof detectionEvent.metadata === 'object' &&
    !Array.isArray(detectionEvent.metadata)
    ? { ...detectionEvent.metadata }
    : {};
}

export async function rollbackDetectionMetadata(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent
): Promise<void> {
  await deps.detectionEventsRepository.updateMetadata(
    detectionEvent.id,
    getDetectionMetadataSnapshot(detectionEvent)
  );
}

export function hasObservedAction(detectionEvent: DetectionEvent): boolean {
  const response = readAutomaticModerationResponse(detectionEvent.metadata);
  return (
    getObservedAction(detectionEvent) !== null ||
    response?.attention === 'resolved' ||
    Boolean(response?.caseId)
  );
}

export function getObservedAction(detectionEvent: DetectionEvent): AdminActionType | null {
  const metadata = detectionEvent.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }
  const observedAction = metadata.observed_action;
  return typeof observedAction === 'string' &&
    Object.values(AdminActionType).includes(observedAction as AdminActionType)
    ? (observedAction as AdminActionType)
    : null;
}

export async function recordObservedAction(
  deps: SecurityActionDependencies,
  data: {
    serverId: string | null;
    userId: string;
    moderator: User;
    detectionEvent: DetectionEvent;
    verificationEvent?: VerificationEvent;
    actionType: AdminActionType;
    notes?: string | null;
  }
): Promise<void> {
  await deps.adminActionService.recordAction({
    server_id: data.serverId,
    user_id: data.userId,
    admin_id: data.moderator.id,
    verification_event_id: data.verificationEvent?.id ?? null,
    detection_event_id: data.detectionEvent.id,
    action_type: data.actionType,
    previous_status: data.verificationEvent?.status ?? null,
    new_status: data.verificationEvent?.status ?? null,
    notes: data.notes ?? null,
  });
}

export async function hasRecordedObservedAction(
  deps: SecurityActionDependencies,
  serverId: string,
  userId: string,
  detectionEventId: string,
  actionType: AdminActionType
): Promise<boolean> {
  const actions = await deps.adminActionService.getActionsForUser(serverId, userId);
  return actions.some(
    (action) => action.detection_event_id === detectionEventId && action.action_type === actionType
  );
}

export async function ensureObservedEntitiesExist(
  deps: SecurityActionDependencies,
  guildId: string,
  userId: string
): Promise<void> {
  await deps.serverRepository.getOrCreateServer(guildId);
  await deps.userRepository.getOrCreateUser(userId);
  await deps.serverMemberRepository.upsertMember(guildId, userId, {});
}
