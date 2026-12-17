import type { HumanCommand } from '../delegation/commands';
import { IntentError } from '../delegation/intentPreconditions';
import type { IntentResolution } from '../delegation/types';

const display = (value: string | null | readonly string[]): string => JSON.stringify(value);

function detectionSummary(command: HumanCommand): string {
  const detection =
    'detectionEventId' in command && 'targetUserId' in command
      ? `detection ${display(command.detectionEventId)}; target ${display(command.targetUserId)}`
      : '';
  switch (command.kind) {
    case 'dismiss_observed_detection':
      return `Dismiss observed detection: ${detection}.`;
    case 'mark_observed_detection_false_positive':
      return `Mark observed detection false positive: ${detection}.`;
    case 'undo_observed_detection_action':
      return `Undo observed detection action: ${detection}.`;
    case 'kick_observed_detection':
      return `Kick observed detection target: ${detection}; reason ${display(command.reason)}.`;
    case 'ban_observed_detection':
      return `Ban observed detection target: ${detection}; ${command.subject.kind === 'report' ? `report ${display(command.subject.reportId)}` : 'subject observed detection'}; reason ${display(command.reason)}.`;
    case 'ignore_detection_accounting':
      return `Ignore detection accounting: ${detection}; reason ${display(command.reason)}.`;
    case 'restore_detection_accounting':
      return `Restore detection accounting: ${detection}; reason ${display(command.reason)}.`;

    default:
      throw new IntentError('unsupported_report_workflow');
  }
}

function intakeSummary(command: HumanCommand, candidateIds: readonly string[]): string {
  switch (command.kind) {
    case 'submit_user_report':
      return `Submit user report: target ${display(command.targetUserId)}; label ${display(command.targetLabel)}; reason ${command.passUndefinedReason ? 'not supplied' : display(command.reason)}.`;
    case 'submit_message_report':
      return `Submit message report: target ${display(command.targetUserId)}; channel ${display(command.channelId)}; message ${display(command.messageId)}; reason ${display(command.reason)}.`;
    case 'start_report_intake':
      return `Start report intake: channel ${display(command.channelId)}.`;
    case 'close_report_intake':
      return command.closeMode?.kind === 'resolve_review'
        ? `Resolve report identity review: intake ${display(command.intakeId)}; reason ${display(command.closeMode.reason)}. Saved evidence remains recorded.`
        : `Close report thread: intake ${display(command.intakeId)}.`;
    case 'confirm_intake_candidate':
      return `Confirm intake candidate: intake ${display(command.intakeId)}; target ${display(command.targetUserId)}.`;
    case 'reject_intake_candidates':
      return `Reject intake candidates: intake ${display(command.intakeId)}; candidates ${display(candidateIds)}.`;

    default:
      return detectionSummary(command);
  }
}

export function reportSummary(
  command: HumanCommand,
  delivery: IntentResolution['delivery'],
  candidateIds: readonly string[]
): string {
  switch (command.kind) {
    case 'prepare_report_ban_review':
      return `Prepare report ban review: operation ${display(command.operationId)}.`;
    case 'review_uncertain_report_ban':
      return `Review uncertain report ban: operation ${display(command.operationId)}; target ${display(command.targetUserId)}; reason ${display(command.reason)}.`;
    case 'close_submitted_report':
      return `Close submitted report: report ${display(command.reportId)}; action ${display(command.action)}.`;
    case 'open_submitted_report_case':
      if (
        delivery.kind === 'queued' &&
        delivery.command.kind === 'open_case_from_observed_detection'
      )
        return `Open submitted report case: report ${display(delivery.command.reportId)}; target ${display(delivery.command.targetUserId)}; detection ${display(delivery.command.detectionEventId)}.`;
      if (delivery.kind === 'report_case_terminal')
        return `Open submitted report case: report ${display(command.reportId)}; status ${display(delivery.outcome.status)}.`;
      throw new IntentError('delivery_mismatch');

    default:
      return intakeSummary(command, candidateIds);
  }
}
