import {
  queuedOperationCommandSchema,
  isQueuedOperationKind,
  type QueuedOperationCommand,
} from '../operations/commands';
import { ActionDeniedError } from '../results';
import type { ActionContext } from '../context';
import type { QueuedRow } from './decode';
import { requestTarget, type EnqueueInput } from './receipt';

function needsStoredOperation(context: ActionContext, command: QueuedOperationCommand): boolean {
  return (
    context.source === 'mcp' ||
    command.kind === 'audit_integrity' ||
    command.kind === 'apply_case_role_lockdown' ||
    command.kind === 'audit_case_role_lockdown' ||
    (command.kind === 'close_resolved_case_threads' && command.intent === 'guild_audit')
  );
}

export function encodeOperationAction(
  context: ActionContext,
  command: QueuedOperationCommand
): EnqueueInput {
  if (context.actor.kind !== 'user') throw new Error('Operations require a staff actor.');
  return {
    ...requestTarget(context, context.actor.userId, command.kind, null),

    idempotencyKey: `${context.source}:operation:${command.kind}:${context.guildId}:${context.requestId}`,
    metadata: {
      operation_action: command.kind,

      ...(needsStoredOperation(context, command) ? { operation_command: command } : {}),
      ...('scope' in command ? { scope: command.scope } : {}),
      requested_surface: context.source,
      ...('days' in command ? { days: command.days } : {}),
      ...('execute' in command ? { execute: command.execute } : {}),
      ...('limit' in command ? { limit: command.limit } : {}),
      ...('reason' in command && command.reason !== null ? { reason: command.reason } : {}),
      ...('roleId' in command ? { role_id: command.roleId } : {}),
      ...(command.kind === 'audit_case_role_lockdown' ? { restriction_schema_version: 1 } : {}),
      ...('userId' in command && command.userId ? { user_id: command.userId } : {}),
    },
  };
}

function decodeStoredOperation(value: unknown, kind: string): QueuedOperationCommand {
  const parsed = queuedOperationCommandSchema.safeParse(value);
  if (!parsed.success && kind === 'apply_case_role_lockdown')
    throw new ActionDeniedError('plan_required', 'Run a fresh audit and review selected repairs.');
  const command = parsed.success ? parsed.data : queuedOperationCommandSchema.parse(value);
  if (command.kind !== kind) throw new Error('Operation command binding mismatch.');
  return command;
}

export function decodeOperationCommand(row: QueuedRow): QueuedOperationCommand | null {
  if (!isQueuedOperationKind(row.action_type)) return null;
  const metadata = row.metadata ?? {};

  if (metadata.operation_command !== undefined)
    return decodeStoredOperation(metadata.operation_command, row.action_type);

  const base = { kind: row.action_type };
  switch (row.action_type) {
    case 'audit_integrity':
      return queuedOperationCommandSchema.parse({
        ...base,
        scope: metadata.scope,
        days: metadata.days,
        limit: metadata.limit,
        userId: metadata.user_id ?? null,
      });
    case 'close_resolved_case_threads':
      return queuedOperationCommandSchema.parse({
        ...base,
        intent: 'administrator_operation',
        days: metadata.days ?? 30,
        limit: metadata.limit ?? 100,
        execute: metadata.execute === true,
        userId: metadata.user_id ?? null,
      });
    case 'intake_role_members':
      return queuedOperationCommandSchema.parse({
        ...base,
        roleId: metadata.role_id,
        limit: metadata.limit ?? 250,
        execute: metadata.execute === true,
        reason: metadata.reason ?? null,
      });
    case 'apply_case_role_lockdown':
      throw new ActionDeniedError(
        'plan_required',
        'Run a fresh audit and review selected repairs.'
      );
    default:
      return queuedOperationCommandSchema.parse(base);
  }
}
