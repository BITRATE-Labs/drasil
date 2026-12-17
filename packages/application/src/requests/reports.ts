import type { ActionContext } from '../context';
import {
  queuedReportCommandSchema,
  isQueuedReportKind,
  type QueuedReportCommand,
} from '../reports/commands';
import type { QueuedRow } from './decode';
import { requestTarget, type EnqueueInput } from './receipt';

function submittedReason(source: string, reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  return source === 'mcp' ? reason : reason.trim() || null;
}

export function decodeReportCommand(row: QueuedRow): QueuedReportCommand | null {
  if (!isQueuedReportKind(row.action_type)) return null;
  const metadata = row.metadata ?? {};
  switch (row.action_type) {
    case 'submit_message_report':
    case 'confirm_intake_candidate':
    case 'reject_intake_candidates':
      return queuedReportCommandSchema.parse({
        ...(typeof metadata.report_command === 'object' ? metadata.report_command : {}),
        kind: row.action_type,
      });
    case 'submit_user_report':
      return queuedReportCommandSchema.parse({
        kind: row.action_type,
        targetUserId: row.target_user_id,
        targetLabel:
          typeof metadata.target_label === 'string' ? metadata.target_label : row.target_user_id,

        reason: submittedReason(row.actor_surface, metadata.reason),

        ...(row.actor_surface === 'mcp' && typeof metadata.pass_undefined_reason === 'boolean'
          ? { passUndefinedReason: metadata.pass_undefined_reason }
          : {}),
      });
    case 'start_report_intake':
      return queuedReportCommandSchema.parse({
        kind: row.action_type,
        channelId: metadata.channel_id,
      });
    case 'close_report_intake':
      return queuedReportCommandSchema.parse({
        ...(metadata.report_command && typeof metadata.report_command === 'object'
          ? metadata.report_command
          : {}),
        kind: row.action_type,
        intakeId: row.report_intake_id,
      });
  }
}

type IntakeCommand = Extract<
  QueuedReportCommand,
  { kind: 'close_report_intake' | 'submit_user_report' | 'start_report_intake' }
>;
function reportMetadata(context: ActionContext, command: IntakeCommand): EnqueueInput['metadata'] {
  if (command.kind === 'submit_user_report')
    return {
      reason: command.reason,
      target_label: command.targetLabel,
      ...(context.source === 'mcp' && command.passUndefinedReason !== undefined
        ? { pass_undefined_reason: command.passUndefinedReason }
        : {}),
    };
  if (command.kind === 'start_report_intake') return { channel_id: command.channelId };
  return command.closeMode ||
    command.expectedEvidenceRevision !== undefined ||
    command.promptMessageId
    ? {
        report_command: {
          ...(command.closeMode ? { closeMode: command.closeMode } : {}),
          ...(command.expectedEvidenceRevision !== undefined
            ? { expectedEvidenceRevision: command.expectedEvidenceRevision }
            : {}),
          ...(command.promptMessageId ? { promptMessageId: command.promptMessageId } : {}),
        },
      }
    : {};
}

export function encodeReportAction(
  context: ActionContext,
  command: QueuedReportCommand
): EnqueueInput {
  if (context.actor.kind !== 'user') throw new Error('Report requires a user actor.');
  if (
    command.kind === 'submit_message_report' ||
    command.kind === 'confirm_intake_candidate' ||
    command.kind === 'reject_intake_candidates'
  ) {
    const { kind, ...fields } = command;
    return {
      ...requestTarget(
        context,
        context.actor.userId,
        kind,
        'targetUserId' in command ? command.targetUserId : null
      ),

      ...('intakeId' in command ? { reportIntakeId: command.intakeId } : {}),
      idempotencyKey: `${context.source}:report:${kind}:${context.guildId}:${context.requestId}`,
      metadata: { requested_surface: context.source, report_command: fields },
    };
  }
  const binding =
    command.kind === 'submit_user_report'
      ? command.targetUserId
      : command.kind === 'start_report_intake'
        ? context.actor.userId
        : command.intakeId;
  return {
    ...requestTarget(
      context,
      context.actor.userId,
      command.kind,
      command.kind === 'submit_user_report' ? command.targetUserId : null
    ),

    ...(command.kind === 'close_report_intake' ? { reportIntakeId: command.intakeId } : {}),
    idempotencyKey: `web:report:${command.kind}:${context.guildId}:${binding}:${context.requestId}`,
    metadata: {
      report_action: command.kind,
      requested_surface: context.source,

      ...reportMetadata(context, command),
    },
  };
}
