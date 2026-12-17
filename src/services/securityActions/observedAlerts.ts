import { notificationDeliveryFailure } from '../../utils/automaticResponseFailures';
import { metadataToRecord } from '../../utils/metadataRecord';
import { readAutomaticModerationResponse } from '@drasil/application';
import { withObservation, recordWorkflowOutcome } from '../../observability/langfuse';
import { GuildMember, Message, User } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import { DetectionEvent } from '../../repositories/types';
import type { SecurityActionDependencies } from './dependencies';
import type { MessageReportContext } from './contracts';
import {
  runModerationQueueTask,
  ensureEntitiesExist,
  ensureDetectionEventId,
} from './detectionRecords';
import { CASE_ROUTING_RETRY_LIMIT } from './caseRouting';
import { upsertNotification } from './caseNotifications';
import { tryCreatePrivateEvidenceThread } from './evidence';

export async function upsertReportObservedAlertOrActiveCase(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  detectionEventId: string,
  sourceMessage?: Message,
  caseRoutingAttempt = 0,
  reportedMessage?: MessageReportContext
): Promise<void> {
  return withObservation('apply-outcome', 'tool', async (): Promise<void> => {
    let activeVerificationEvent = await deps.verificationEventRepository.findActiveByUserAndServer(
      member.id,
      member.guild.id
    );

    if (!activeVerificationEvent) {
      const notificationMessage =
        await deps.notificationManager.upsertObservedDetectionNotification(member, detectionResult);
      if (!notificationMessage) {
        throw new Error('Failed to send or update report observed alert');
      }
      await ensureObservedEvidenceThread(
        deps,
        member,
        detectionResult,
        notificationMessage,
        sourceMessage,
        reportedMessage
      );
      await runModerationQueueTask(
        deps,
        `mirror observed alert ${detectionEventId} to the live moderation queue`,
        (moderationQueueService) =>
          moderationQueueService.upsertObservedAlertMirrorById(detectionEventId)
      );
      recordWorkflowOutcome({
        output: {
          verdict: detectionResult.label,
          actual_outcome: 'observed_alert',
          detection_event_id: detectionEventId,
        },
      });
      return;
    }

    const linkedDetectionEvent = await deps.detectionEventsRepository.linkToVerificationEvent(
      detectionEventId,
      activeVerificationEvent.id
    );
    if (!linkedDetectionEvent) {
      if (caseRoutingAttempt >= CASE_ROUTING_RETRY_LIMIT) {
        throw new Error(
          `Failed to route report detection event ${detectionEventId} after repeated case changes.`
        );
      }
      await upsertReportObservedAlertOrActiveCase(
        deps,
        member,
        detectionResult,
        detectionEventId,
        sourceMessage,
        caseRoutingAttempt + 1,
        reportedMessage
      );
      return;
    }

    const updatedCase = await upsertNotification(
      deps,
      member,
      detectionResult,
      activeVerificationEvent
    );
    activeVerificationEvent = updatedCase.event;
    if (reportedMessage) {
      activeVerificationEvent = await tryCreatePrivateEvidenceThread(
        deps,
        member,
        activeVerificationEvent,
        detectionResult,
        updatedCase.message,
        undefined,
        reportedMessage
      );
    }
    await runModerationQueueTask(
      deps,
      `mirror case ${activeVerificationEvent.id} to the live moderation queue`,
      (moderationQueueService) => moderationQueueService.upsertCaseMirror(activeVerificationEvent)
    );

    recordWorkflowOutcome({
      output: {
        verdict: detectionResult.label,
        actual_outcome: 'case_updated',
        detection_event_id: detectionEventId,
        case_id: activeVerificationEvent.id,
      },
      metadata: { case_id: activeVerificationEvent.id },
    });
  });
}

export async function observeSuspiciousMessage(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): Promise<boolean> {
  return withObservation('apply-outcome', 'tool', async (): Promise<boolean> => {
    await ensureEntitiesExist(
      deps,
      member.guild.id,
      member.id,
      member.user.username,
      member.joinedAt?.toISOString()
    );
    const detectionEventId = await ensureDetectionEventId(
      deps,
      member,
      detectionResult,
      sourceMessage
    );
    let notificationMessage: Message | null;
    try {
      notificationMessage = await deps.notificationManager.upsertObservedDetectionNotification(
        member,
        detectionResult,
        sourceMessage
      );
    } catch {
      notificationMessage = null;
    }
    if (!notificationMessage) {
      await deps.actions.recordAutomaticResponseFailure(
        member,
        detectionResult,
        notificationDeliveryFailure(),
        sourceMessage
      );
      return false;
    }
    await ensureObservedEvidenceThread(
      deps,
      member,
      detectionResult,
      notificationMessage,
      sourceMessage
    );
    await runModerationQueueTask(
      deps,
      `mirror observed alert ${detectionEventId} to the live moderation queue`,
      (moderationQueueService) =>
        moderationQueueService.upsertObservedAlertMirrorById(detectionEventId)
    );
    recordWorkflowOutcome({
      output: {
        verdict: detectionResult.label,
        actual_outcome: 'observed_alert',
        detection_event_id: detectionEventId,
      },
    });
    return true;
  });
}

export async function recordSuspiciousMessage(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): Promise<string> {
  await ensureEntitiesExist(
    deps,
    member.guild.id,
    member.id,
    member.user.username,
    member.joinedAt?.toISOString()
  );
  return ensureDetectionEventId(deps, member, detectionResult, sourceMessage);
}

async function ensureObservedEvidenceThread(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  notificationMessage: Message,
  sourceMessage?: Message,
  reportedMessage?: MessageReportContext
): Promise<void> {
  if (!detectionResult.detectionEventId) {
    return;
  }

  try {
    const detectionEvent = await deps.detectionEventsRepository.findById(
      detectionResult.detectionEventId
    );
    const metadata = metadataToRecord(detectionEvent?.metadata);
    if (typeof metadata.observed_evidence_thread_id === 'string') {
      return;
    }

    const thread = await deps.threadManager.createObservedEvidenceThread(
      member,
      detectionResult,
      notificationMessage,
      sourceMessage,
      ...(reportedMessage ? [reportedMessage] : [])
    );
    if (!thread) {
      return;
    }

    await deps.detectionEventsRepository.updateMetadata(detectionResult.detectionEventId, {
      ...metadata,
      observed_evidence_thread_id: thread.id,
    });
  } catch (error) {
    console.error(
      `Failed to create observed evidence thread for ${member.user.tag}; continuing observed alert flow:`,
      error
    );
  }
}

export async function completeObservedResponse(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent,
  moderator: User,
  caseId?: string
): Promise<boolean> {
  const response = readAutomaticModerationResponse(detectionEvent.metadata);
  if (!response || response.caseId || response.attention === 'resolved') return false;
  if (!detectionEvent.server_id) return false;
  return Boolean(
    await deps.detectionEventsRepository.completeAutomaticResponseAttention({
      detectionEventId: detectionEvent.id,
      serverId: detectionEvent.server_id,
      userId: detectionEvent.user_id,
      expectedResponse: response,
      actorId: moderator.id,
      completedAt: new Date(),
      ...(caseId ? { caseId } : {}),
    })
  );
}
