import { nativeCompletion } from './nativeEnforcement';
import { projectHumanOutcome } from '../delegation/execution';
import { encodeQueuedAction } from '../requests/encode';
import { delegatedDeliveryBindingSchema, type QueuedRow } from '../requests/decode';
import {
  type IntentRecord,
  type ResolvedIntent,
  type ExecutionRecord,
  type ConfirmationMethod,
  type DelegatedPrincipal,
} from '../delegation/types';
import { assertIntentBinding, canonicalDigest } from '../delegation/intents';
import { type DelegationQueryClient } from './delegationConnection';

export interface IntentRow extends Record<string, unknown> {
  confirmation_id: string;
  connection_id: string;
  user_id: string;
  client_id: string;
  grant_version: number;
  idempotency_key: string;
  invocation_digest: string;
  input: unknown;
  resolved: ResolvedIntent;
  created_at: Date;
  expires_at: Date;
  state: IntentRecord['state'];
  confirmation_method: ConfirmationMethod | null;
  execution_id: string | null;
}

export interface ExecutionRow extends Record<string, unknown> {
  id: string;
  confirmation_id: string;
  connection_id: string;
  user_id: string;
  client_id: string;
  grant_version: number;
  confirmation_method: ConfirmationMethod;
  queue_request_id: string | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  outcome: ExecutionRecord['outcome'];
  resolved: ResolvedIntent;
}

export const intentSelect = `select i.*, e.id as execution_id from mcp_intents i left join mcp_executions e on e.confirmation_id = i.confirmation_id`;

function restoreResolved(resolved: ResolvedIntent): ResolvedIntent {
  const precondition = resolved.preconditions;
  return {
    ...resolved,
    previewExpiresAt:
      resolved.previewExpiresAt === null ? null : new Date(resolved.previewExpiresAt),
    preconditions:
      precondition.kind === 'cleanup_preview'
        ? {
            ...precondition,
            expiresAt: precondition.expiresAt === null ? null : new Date(precondition.expiresAt),
          }
        : precondition.kind === 'quarantine_preview' || precondition.kind === 'report_ban_review'
          ? { ...precondition, expiresAt: new Date(precondition.expiresAt) }
          : precondition,
  };
}

export function toIntent(row: IntentRow): IntentRecord {
  return {
    ...restoreResolved(row.resolved),
    confirmationId: row.confirmation_id,
    connectionId: row.connection_id,
    userId: row.user_id,
    clientId: row.client_id,
    grantVersion: row.grant_version,
    idempotencyKey: row.idempotency_key,
    invocationDigest: row.invocation_digest,
    input: row.input,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    state: row.state,
    confirmationMethod: row.confirmation_method,
    executionId: row.execution_id,
  };
}

export function toExecution(row: ExecutionRow): ExecutionRecord {
  return {
    ...restoreResolved(row.resolved),
    executionId: row.id,
    confirmationId: row.confirmation_id,
    connectionId: row.connection_id,
    userId: row.user_id,
    clientId: row.client_id,
    grantVersion: row.grant_version,
    confirmationMethod: row.confirmation_method,
    queueRequestId: row.queue_request_id,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    outcome: row.outcome,
  };
}

export function resolvedPart(intent: IntentRecord): ResolvedIntent {
  return {
    workflowId: intent.workflowId,
    guildId: intent.guildId,
    command: intent.command,
    commandDigest: intent.commandDigest,
    authorizedDelivery: intent.authorizedDelivery,
    preconditions: intent.preconditions,
    stateFingerprint: intent.stateFingerprint,
    summary: intent.summary,
    previewExpiresAt: intent.previewExpiresAt,
  };
}

export async function readIntent(
  client: DelegationQueryClient,
  principal: DelegatedPrincipal,
  field: 'confirmation_id' | 'idempotency_key',
  value: string
): Promise<IntentRecord | null> {
  // The field is an internal literal; all caller-controlled values are parameters.
  const result = await client.query<IntentRow>(
    `${intentSelect} where i.connection_id = $1::uuid and i.${field} = $2`,
    [principal.connectionId, value]
  );
  if (!result.rows[0]) return null;
  const intent = toIntent(result.rows[0]);
  assertIntentBinding(principal, intent);
  return intent;
}

export async function readExecution(
  client: DelegationQueryClient,
  id: string
): Promise<ExecutionRecord | null> {
  const result = await client.query<ExecutionRow>(
    'select * from mcp_executions where id=$1::uuid',
    [id]
  );
  return result.rows[0] ? toExecution(result.rows[0]) : null;
}

function usesNativeCompletion(execution: ExecutionRecord): boolean {
  return execution.command.kind === 'ban_user' || execution.command.kind === 'kick_user';
}

async function readQueueOutcome(
  database: DelegationQueryClient,
  execution: ExecutionRecord,
  queueRequestId: string
): Promise<ExecutionRecord | null> {
  const result = await database.query<{
    status: string;
    result: unknown;
    completed_at: Date | null;
  }>('select status,result,completed_at from moderation_action_requests where id=$1::uuid', [
    queueRequestId,
  ]);
  const queue = result.rows[0];
  if (queue?.status === 'completed')
    return {
      ...execution,
      completedAt: queue.completed_at,
      outcome: {
        kind: 'delegated_terminal',
        result: projectHumanOutcome(execution.command, queue.result),
      },
    };
  if (queue?.status === 'failed' && !execution.outcome) {
    // The earlier absent fence may predate a send. After failed is observed,
    // the queue gate prevents a new fence, so this fresh read can establish no send.
    const failedNative = usesNativeCompletion(execution)
      ? await nativeCompletion(database, execution.executionId)
      : null;
    return {
      ...execution,
      outcome: {
        kind: 'delegated_terminal',
        result:
          failedNative ??
          (usesNativeCompletion(execution)
            ? { state: 'failed', code: 'execution_interrupted_before_send' }
            : { state: execution.startedAt ? 'uncertain' : 'failed' }),
      },
    };
  }

  return null;
}

export async function loadOwnedExecution(
  database: DelegationQueryClient,
  principal: Pick<DelegatedPrincipal, 'userId' | 'clientId' | 'connectionId'>,
  id: string
): Promise<ExecutionRecord | null> {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) return null;
  const execution = await readExecution(database, id);
  if (
    !execution ||
    execution.userId !== principal.userId ||
    execution.clientId !== principal.clientId ||
    execution.connectionId !== principal.connectionId
  )
    return null;
  const native = usesNativeCompletion(execution)
    ? await nativeCompletion(database, execution.executionId)
    : null;
  if (native?.state === 'uncertain')
    return { ...execution, outcome: { kind: 'delegated_terminal', result: native } };

  if (execution.queueRequestId) {
    const outcome = await readQueueOutcome(database, execution, execution.queueRequestId);
    if (outcome) return outcome;
  }

  return native && (!execution.outcome || execution.outcome.result.state === 'uncertain')
    ? { ...execution, outcome: { kind: 'delegated_terminal', result: native } }
    : execution;
}

export const executionResolved = (execution: ExecutionRecord): ResolvedIntent => ({
  workflowId: execution.workflowId,
  guildId: execution.guildId,
  command: execution.command,
  commandDigest: execution.commandDigest,
  authorizedDelivery: execution.authorizedDelivery,
  preconditions: execution.preconditions,
  stateFingerprint: execution.stateFingerprint,
  summary: execution.summary,
  previewExpiresAt: execution.previewExpiresAt,
});

export function matchesQueue(execution: ExecutionRecord, row: QueuedRow): boolean {
  if (execution.authorizedDelivery.kind !== 'queued') return false;
  const binding = delegatedDeliveryBindingSchema.safeParse(row.metadata?.delegation);
  const expected = {
    executionId: execution.executionId,
    connectionId: execution.connectionId,
    grantVersion: execution.grantVersion,
    commandDigest: execution.authorizedDelivery.commandDigest,
  };
  if (
    !binding.success ||
    canonicalDigest(binding.data) !== canonicalDigest(expected) ||
    canonicalDigest(execution.authorizedDelivery.command) !== expected.commandDigest
  )
    return false;
  const encoded = encodeQueuedAction(
    {
      guildId: execution.guildId,
      requestId: execution.confirmationId,
      source: 'mcp',
      actor: { kind: 'user', userId: execution.userId },
    },
    execution.authorizedDelivery.command
  );
  if (!matchesQueueColumns(row, encoded)) return false;
  return Object.entries(encoded.metadata).every(
    ([key, value]) => canonicalDigest(row.metadata?.[key] ?? null) === canonicalDigest(value)
  );
}

function sameOptionalId(
  stored: string | null | undefined,
  encoded: string | null | undefined
): boolean {
  return (stored ?? null) === (encoded ?? null);
}

const matchesQueueColumns = (
  row: QueuedRow,
  encoded: ReturnType<typeof encodeQueuedAction>
): boolean => {
  return !(
    row.actor_id !== encoded.actorId ||
    row.actor_surface !== encoded.actorSurface ||
    row.server_id !== encoded.serverId ||
    row.action_type !== encoded.actionType ||
    row.target_user_id !== encoded.targetUserId ||
    !sameOptionalId(row.detection_event_id, encoded.detectionEventId) ||
    !sameOptionalId(row.verification_event_id, encoded.verificationEventId) ||
    !sameOptionalId(row.report_intake_id, encoded.reportIntakeId) ||
    !sameOptionalId(row.message_deletion_job_id, encoded.messageDeletionJobId)
  );
};
