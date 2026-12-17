import type { ModerationActionRequestSummary } from './moderationActionRequestDataAdapter';

export function processingObservedBan(timestamp: string): ModerationActionRequestSummary {
  return {
    id: 'request-1',
    actionType: 'ban_observed_detection',
    actorSurface: 'web',
    completedAt: null,
    detectionEventId: 'detection-1',
    failedAt: null,
    lastError: null,
    messageDeletionJobId: null,
    requestedAt: timestamp,
    reportIntakeId: null,
    requestedAction: 'ban_user',
    resultSummary: null,
    status: 'processing',
    targetUserId: 'member-1',
    updatedAt: timestamp,
    verificationEventId: null,
  };
}
