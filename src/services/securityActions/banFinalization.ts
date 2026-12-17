import { metadataToRecord } from '../../utils/metadataRecord';
import { parseReportBanState } from '../../utils/reportBanState';
import { readAutomaticModerationResponse } from '@drasil/application';
import { getReportBanAttemptToken } from '../../repositories/ModerationActionRequestRepository';
import { getReportConfirmationMessageIds } from '../ReportIntakeService';
import { Guild, User } from 'discord.js';
import {
  type DetectionEvent,
  AdminActionType,
  ModerationActionRequest,
  ReportIntake,
  ReportIntakeStatus,
} from '../../repositories/types';
import type { SecurityActionDependencies } from './dependencies';
import { readString, runModerationQueueTask } from './detectionRecords';
import { completeObservedResponse } from './observedAlerts';
import { saveBanPhase } from './banLifecycle';
import { buildReportIntakeReviewCloseoutMessage } from './reportCloseout';

type BoundBan = ModerationActionRequest & { target_user_id: string; detection_event_id: string };
type BanRequests = NonNullable<SecurityActionDependencies['actionRequests']>;

async function adoptBan(
  actionRequests: BanRequests,
  request: ModerationActionRequest
): Promise<BoundBan> {
  const adopted = await actionRequests.adoptConfirmedReportBanCases(
    request.id,
    getReportBanAttemptToken(request) ?? ''
  );
  if (!adopted) throw new Error('Confirmed ban cleanup ownership changed.');
  request = adopted;
  assertCleanupBindings(request);
  return request;
}

function assertCleanupBindings(request: ModerationActionRequest): asserts request is BoundBan {
  if (!request.target_user_id || !request.detection_event_id)
    throw new Error('Confirmed ban cleanup bindings changed.');
}

async function finalizeMemberBan(
  deps: SecurityActionDependencies,
  guild: Guild,
  moderator: User,
  request: BoundBan,
  metadata: ReturnType<typeof parseReportBanState>
): Promise<void> {
  const cases = metadata.report_ban_cases ?? [];
  await deps.userModerationService.finalizeObservedBan(guild, request.target_user_id, moderator, {
    operationId: request.id,
    reportId: request.report_intake_id,
    reason: String(metadata.report_ban_reason),
    detectionEventId: request.detection_event_id,
    caseIds: metadata.report_ban_case_ids ?? cases.map((event) => event.id),
    attemptId: String(metadata.report_ban_attempt_id),
    confirmedAt: new Date(String(metadata.report_ban_confirmed_at)),
    joinedAt:
      typeof metadata.report_ban_membership_joined_at === 'string' &&
      Number.isFinite(Date.parse(metadata.report_ban_membership_joined_at))
        ? new Date(metadata.report_ban_membership_joined_at)
        : null,
    targetSnapshot: metadata.report_ban_target_snapshot ?? { id: request.target_user_id },
  });
}

async function updateObservedNotification(
  deps: SecurityActionDependencies,
  moderator: User,
  request: BoundBan
): Promise<DetectionEvent | null> {
  const detection = await deps.detectionEventsRepository.findById(request.detection_event_id);
  if (readString(metadataToRecord(detection?.metadata).observed_notification_message_id)) {
    const updated = await deps.notificationManager.markObservedDetectionActionTaken(
      request.detection_event_id,
      'banned this user',
      moderator,
      AdminActionType.BAN
    );
    if (!updated) throw new Error('Existing observed notification update is incomplete.');
  }
  if (!detection || !readAutomaticModerationResponse(detection.metadata))
    await deps.moderationQueueService?.deleteObservedAlertMirror(request.detection_event_id);
  return detection;
}

async function finalizeLinkedReport(
  deps: SecurityActionDependencies,
  moderator: User,
  request: BoundBan,
  metadata: ReturnType<typeof parseReportBanState>
): Promise<void> {
  if (request.report_intake_id) {
    const report = await deps.reportIntakeRepository?.updateBan(
      request.report_intake_id,
      request.id,
      {
        complete: true,
        metadata: {
          observed_action_closed_by: moderator.id,
          observed_action_closed_at: metadata.report_ban_confirmed_at,
          observed_action_close_reason: 'observed_ban',
        },
      }
    );
    if (!report) throw new Error('Could not finish linked report ban.');
    await deps.moderationQueueService?.deleteReportThreadAttention(report.id);
    const prompts = getReportConfirmationMessageIds(report);
    if (prompts.length) await deps.threadManager.retireReportConfirmationPrompts(report, prompts);
    await closeReportBanThread(deps, report, request);
  }
}

export async function finishObservedBan(
  deps: SecurityActionDependencies,
  guild: Guild,
  moderator: User,
  operation: ModerationActionRequest
): Promise<void> {
  if (!operation.target_user_id || !operation.detection_event_id || !deps.actionRequests)
    throw new Error('Report ban operation is missing required bindings.');
  const request = await adoptBan(deps.actionRequests, operation);
  const metadata = parseReportBanState(request.metadata);
  await finalizeMemberBan(deps, guild, moderator, request, metadata);
  const detection = await updateObservedNotification(deps, moderator, request);
  await finalizeLinkedReport(deps, moderator, request, metadata);
  const completed = await deps.actionRequests.complete(
    request.id,
    {
      action_type: request.action_type,
      observed_ban_result: { status: 'banned' },
      report_intake_id: request.report_intake_id,
      detection_event_id: request.detection_event_id,
      target_user_id: request.target_user_id,
    },
    getReportBanAttemptToken(request)
  );
  if (!completed) throw new Error('Could not persist completed ban receipt.');
  if (detection) {
    await completeObservedResponse(deps, detection, moderator);
    if (readAutomaticModerationResponse(detection.metadata))
      await runModerationQueueTask(deps, `refresh completed response ${detection.id}`, (queue) =>
        queue.upsertObservedAlertMirrorById(detection.id)
      );
  }
  await saveBanPhase(deps, request, { kind: 'finish' });
  await captureBanCompletion(deps, deps.actionRequests, guild, moderator, request, metadata);
}

async function captureBanCompletion(
  deps: SecurityActionDependencies,
  actionRequests: BanRequests,
  guild: Guild,
  moderator: User,
  request: BoundBan,
  metadata: ReturnType<typeof parseReportBanState>
): Promise<void> {
  // Claim before capture: best effort, at most one logical emission per operation.
  // A process crash between claim and capture can lose analytics, never moderation.
  try {
    const token = getReportBanAttemptToken(request);
    if (token && (await actionRequests.claimReportBanCompletionAnalytics(request.id, token)))
      await deps.productAnalyticsService.captureUserEvent(
        guild.id,
        request.target_user_id,
        'observed detection action completed',
        {
          action_type: AdminActionType.BAN,
          ...(metadata.report_ban_source_detail === 'ban_by_id'
            ? { source_detail: 'ban_by_id' }
            : {}),
        },
        { moderatorId: moderator.id, detectionEventId: request.detection_event_id }
      );
  } catch (error) {
    console.warn('Could not capture completed report-ban analytics:', error);
  }
}

async function closeReportBanThread(
  deps: SecurityActionDependencies,
  report: ReportIntake,
  request: ModerationActionRequest
): Promise<void> {
  if (!report.thread_id) return;
  try {
    const channel = await deps.client.channels.fetch(report.thread_id);
    if (!channel) return;
    if (!channel.isThread()) throw new Error('Linked report channel is not a thread.');
    if (channel.archived) return;
    const metadata = parseReportBanState(request.metadata);
    if (!metadata.report_ban_closeout_message_id) {
      const message = await channel.send({
        content: buildReportIntakeReviewCloseoutMessage(ReportIntakeStatus.ACTIONED),
        allowedMentions: { parse: [] },
      });
      await saveBanPhase(deps, request, {
        kind: 'record_closeout',
        report_ban_closeout_message_id: message.id,
      });
    }
    await channel.setArchived(true, 'Report intake reviewed');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10003)
      return;
    throw error;
  }
}
