import { metadataToRecord } from '../../utils/metadataRecord';
import { getReportConfirmationMessageIds } from '../ReportIntakeService';
import { Client, User, ThreadChannel } from 'discord.js';
import {
  AdminActionType,
  DetectionEvent,
  ReportIntake,
  ReportIntakeStatus,
  type ReportIntakeUpdate,
} from '../../repositories/types';
import type { SecurityActionDependencies } from './dependencies';
import { readString } from './detectionRecords';

const REPORT_INTAKE_STATE_WRITE_ATTEMPTS = 2;

async function updateLinkedReport(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent,
  change: (intake: ReportIntake) => ReportIntakeUpdate | null,
  after: (updated: ReportIntake, previous: ReportIntake) => Promise<void>,
  failure: (id: string) => string
): Promise<void> {
  if (!deps.reportIntakeRepository) {
    return;
  }

  const metadata = metadataToRecord(detectionEvent.metadata);
  const reportIntakeId = readString(metadata.reportIntakeId);
  if (!reportIntakeId) {
    return;
  }

  try {
    for (let attempt = 0; attempt < REPORT_INTAKE_STATE_WRITE_ATTEMPTS; attempt++) {
      const intake = await deps.reportIntakeRepository.findById(reportIntakeId);
      if (!intake) {
        return;
      }

      const changes = change(intake);
      if (!changes) return;
      const updated = await deps.reportIntakeRepository.updateIfCurrent(intake, changes);
      if (!updated) continue;
      await after(updated, intake);
      return;
    }
    console.warn(
      `[ReportIntake] Linked report ${reportIntakeId} changed before its metadata could be updated.`
    );
  } catch (error) {
    console.warn(failure(reportIntakeId), error);
  }
}

export async function closeLinkedReportIntakeForObservedAction(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent,
  moderator: User,
  status:
    ReportIntakeStatus.ACTIONED | ReportIntakeStatus.DISMISSED | ReportIntakeStatus.FALSE_POSITIVE,
  reason: string
): Promise<void> {
  return updateLinkedReport(
    deps,
    detectionEvent,
    (intake) => {
      const now = new Date();
      const nextStatus = shouldPreserveReportIntakeStatus(intake.status) ? intake.status : status;
      return {
        status: nextStatus,
        closedAt: intake.closed_at ?? now,
        metadata: {
          ...metadataToRecord(intake.metadata),
          observed_action_closed_by: moderator.id,
          observed_action_closed_at: now.toISOString(),
          observed_action_close_reason: reason,
        },
      };
    },
    async (updated, intake) => {
      await deps.moderationQueueService?.deleteReportThreadAttention(intake.id).catch((error) => {
        console.warn(
          `[ReportIntake] Failed to clear report-thread attention for intake ${intake.id}`,
          error
        );
      });
      const promptIds = getReportConfirmationMessageIds(updated);
      if (promptIds.length)
        await deps.threadManager
          .retireReportConfirmationPrompts(updated, promptIds)
          .catch((error: unknown) =>
            console.warn(`Failed to retire reviewed report ${updated.id}:`, error)
          );
      await closeReportIntakeThreadAfterReview(deps, updated, updated.status);
    },
    (reportIntakeId) =>
      `[ReportIntake] Failed to close linked report intake ${reportIntakeId} after observed action ${detectionEvent.id}:`
  );
}

function shouldPreserveReportIntakeStatus(status: ReportIntakeStatus): boolean {
  return status === ReportIntakeStatus.CLOSED_BY_REPORTER || status === ReportIntakeStatus.EXPIRED;
}

export async function restoreLinkedReportIntakeForObservedUndo(
  deps: SecurityActionDependencies,
  detectionEvent: DetectionEvent,
  moderator: User,
  observedAction: AdminActionType.DISMISS | AdminActionType.FALSE_POSITIVE
): Promise<void> {
  return updateLinkedReport(
    deps,
    detectionEvent,
    (intake) => {
      if (!isObservedCloseoutReportIntakeStatus(intake.status)) return null;
      const now = new Date();
      const intakeMetadata = metadataToRecord(intake.metadata);
      delete intakeMetadata.observed_action_closed_by;
      delete intakeMetadata.observed_action_closed_at;
      delete intakeMetadata.observed_action_close_reason;
      return {
        status: ReportIntakeStatus.SUBMITTED,
        closedAt: null,
        metadata: {
          ...intakeMetadata,
          observed_action_reopened_by: moderator.id,
          observed_action_reopened_at: now.toISOString(),
          observed_action_reopen_reason:
            observedAction === AdminActionType.FALSE_POSITIVE
              ? 'observed_false_positive_undo'
              : 'observed_dismiss_undo',
        },
      };
    },
    (updated) => reopenReportIntakeThreadAfterObservedUndo(deps, updated),
    (reportIntakeId) =>
      `[ReportIntake] Failed to restore linked report intake ${reportIntakeId} after observed undo ${detectionEvent.id}:`
  );
}

function isObservedCloseoutReportIntakeStatus(status: ReportIntakeStatus): boolean {
  return status === ReportIntakeStatus.DISMISSED || status === ReportIntakeStatus.FALSE_POSITIVE;
}

function asReportThread(
  channel: Awaited<ReturnType<Client['channels']['fetch']>>
): ThreadChannel | null {
  if (
    !channel ||
    !('isThread' in channel) ||
    typeof channel.isThread !== 'function' ||
    !channel.isThread()
  ) {
    return null;
  }
  return channel as ThreadChannel;
}

async function reopenReportIntakeThreadAfterObservedUndo(
  deps: SecurityActionDependencies,
  intake: ReportIntake
): Promise<void> {
  const channels = deps.client.channels as { fetch?: Client['channels']['fetch'] } | undefined;
  if (!intake.thread_id || typeof channels?.fetch !== 'function') {
    return;
  }

  const thread = asReportThread(await channels.fetch(intake.thread_id).catch(() => null));
  if (!thread) return;
  if (thread.archived && typeof thread.setArchived === 'function') {
    await thread.setArchived(false, 'Report intake reopened');
  }

  await thread
    .send({
      content: 'Report reopened for moderator review.',
      allowedMentions: { parse: [] },
    })
    .catch((error) => {
      console.warn(
        `[ReportIntake] Failed to post report reopen message for thread ${intake.thread_id}:`,
        error
      );
    });
}

async function closeReportIntakeThreadAfterReview(
  deps: SecurityActionDependencies,
  intake: ReportIntake,
  status: ReportIntakeStatus
): Promise<void> {
  if (!intake.thread_id) {
    return;
  }

  const thread = asReportThread(
    await deps.client.channels.fetch(intake.thread_id).catch(() => null)
  );
  if (!thread) return;
  if (thread.archived) {
    return;
  }

  await thread
    .send({
      content: buildReportIntakeReviewCloseoutMessage(status),
      allowedMentions: { parse: [] },
    })
    .catch((error) => {
      console.warn(`Failed to post report intake closeout in thread ${thread.id}:`, error);
    });

  await thread.setArchived(true, 'Report intake reviewed').catch((error) => {
    console.warn(`Failed to archive report intake thread ${thread.id}:`, error);
  });
}

export function buildReportIntakeReviewCloseoutMessage(status: ReportIntakeStatus): string {
  if (status === ReportIntakeStatus.DISMISSED) {
    return 'Moderators reviewed this report and closed it without further action.';
  }

  return 'Moderators have reviewed this report.';
}
