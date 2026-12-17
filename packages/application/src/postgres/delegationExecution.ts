import { approvedRestrictionPlanSchema } from '../operations/restrictionTypes';
import type { McpAuditPort } from '../delegation/operations';
import { parseQueuedRow } from '../requests/decode';
import { hasCommittedContainment } from './containment';
import { projectExecution } from '../delegation/execution';
import { delegatedDeliveryBindingSchema, type QueuedRow } from '../requests/decode';
import {
  type ConnectionGrant,
  type ExecutionStore,
  type ExecutionAuthorization,
  type WorkerAdmission,
  type DelegatedQueueAdmission,
  type ActionCompletion,
  type ExecutionRecord,
  type DelegatedPrincipal,
} from '../delegation/types';
import { canonicalDigest, IntentError } from '../delegation/intents';
import {
  type DelegationDatabase,
  type DelegationQueryClient,
  findConnection,
  lockIntentConnection,
  checkIntentGrant,
} from './delegationConnection';
import {
  readExecution,
  matchesQueue,
  loadOwnedExecution,
  type IntentRow,
  executionResolved,
} from './delegationRecord';

/** Observe a guarded queue write using persisted provenance and the same public receipt projection.
 * This never writes an execution outcome or treats the failed attempt as a terminal transition. */
export async function recordMcpQueueObservation(
  database: DelegationDatabase,
  requestId: string,
  audit: McpAuditPort
): Promise<void> {
  try {
    const {
      rows: [raw],
    } = await database.query('select * from moderation_action_requests where id=$1::uuid', [
      requestId,
    ]);
    if (!raw || raw.actor_surface !== 'mcp') return;
    const request = parseQueuedRow(raw);
    const binding = delegatedDeliveryBindingSchema.safeParse(request.metadata?.delegation);
    if (!binding.success) return;
    const execution = await readExecution(database, binding.data.executionId);
    if (!execution || execution.queueRequestId !== requestId || !matchesQueue(execution, request))
      return;
    const current = await loadOwnedExecution(database, execution, execution.executionId);
    if (!current) return;
    await audit({
      event: 'observation',
      ...execution,
      requestId,
      outcome: projectExecution(current).state,
    });
  } catch {
    // Read/telemetry failure supplies no evidence of a final outcome and cannot change the write.
  }
}

function matchesConsumedIntent(saved: IntentRow | undefined, execution: ExecutionRecord): boolean {
  return !(
    !saved ||
    saved.user_id !== execution.userId ||
    saved.client_id !== execution.clientId ||
    saved.connection_id !== execution.connectionId ||
    saved.grant_version !== execution.grantVersion ||
    canonicalDigest(saved.resolved) !== canonicalDigest(executionResolved(execution)) ||
    execution.commandDigest !== canonicalDigest(execution.command)
  );
}

function matchesQueueAdmission(
  execution: ExecutionRecord,
  queue: DelegatedQueueAdmission,
  persisted: QueuedRow
): boolean {
  if (execution.authorizedDelivery.kind !== 'queued') return false;
  return !(
    !matchesQueue(execution, persisted) ||
    !matchesQueue(execution, queue.request) ||
    canonicalDigest(queue.action.command) !== execution.authorizedDelivery.commandDigest ||
    queue.action.context.requestId !== queue.request.id ||
    queue.action.context.guildId !== execution.guildId ||
    queue.action.context.source !== 'mcp' ||
    queue.action.context.actor.kind !== 'user' ||
    queue.action.context.actor.userId !== execution.userId
  );
}

async function queueLeaseIsLive(
  client: DelegationQueryClient,
  requestId: string
): Promise<boolean> {
  const claim = await client.query<{ live: boolean }>(
    "select status='processing' and updated_at >= clock_timestamp()-interval '15 minutes' as live from moderation_action_requests where id=$1::uuid",
    [requestId]
  );
  return claim.rows[0]?.live === true;
}

function canReconcileReportBan(
  execution: ExecutionRecord,
  persisted: QueuedRow,
  queue: DelegatedQueueAdmission
): boolean {
  if (execution.authorizedDelivery.kind !== 'queued') return false;
  const metadata = persisted.metadata ?? {};
  const protectedPhase = [
    'preparing',
    'enforcement_started',
    'discord_confirmed',
    'reconciliation_required',
  ].includes(String(metadata.report_ban_phase));
  const attempt = metadata.report_ban_attempt_token;
  return Boolean(
    execution.startedAt &&
    execution.authorizedDelivery.command.kind === 'ban_observed_detection' &&
    protectedPhase &&
    typeof attempt === 'string' &&
    attempt.length > 0 &&
    queue.request.metadata?.report_ban_attempt_token === attempt
  );
}

/** Definitive no-send denials retain the same token/lease and identity boundaries as admission. */
async function terminalizeUnstartedRestrictionDenial(
  client: DelegationQueryClient,
  execution: ExecutionRecord,
  queue: DelegatedQueueAdmission,
  code: string
): Promise<boolean> {
  const request = queue.request;
  const token = request.metadata?.restriction_attempt_token;
  if (
    execution.startedAt ||
    execution.completedAt ||
    execution.queueRequestId !== request.id ||
    request.server_id !== execution.guildId ||
    request.actor_id !== execution.userId ||
    request.actor_surface !== 'mcp' ||
    typeof token !== 'string' ||
    execution.authorizedDelivery.kind !== 'queued'
  )
    return false;
  const terminal = await client.query(
    `update moderation_action_requests set status='completed',completed_at=clock_timestamp(),updated_at=clock_timestamp(),last_error=null,result=coalesce(result,'{}'::jsonb) || $3::jsonb
     where id=$1::uuid and status='processing' and metadata->>'restriction_schema_version'='1' and metadata->>'restriction_attempt_token'=$2
       and server_id=$4 and actor_id=$5 and actor_surface='mcp' and action_type::text=$6
       and metadata->'delegation'->>'executionId'=$7 and metadata->'delegation'->>'connectionId'=$8
       and metadata->'delegation'->>'grantVersion'=$9 and metadata->'delegation'->>'commandDigest'=$10
       and updated_at >= clock_timestamp()-interval '15 minutes'
       and not exists (select 1 from jsonb_array_elements(coalesce(result->'restriction_progress'->'receipts','[]'::jsonb)) receipt where receipt->>'state'<>'not_attempted') returning id`,
    [
      request.id,
      token,
      JSON.stringify({ action_type: 'delegated_admission', state: 'denied', code }),
      execution.guildId,
      execution.userId,
      execution.authorizedDelivery.command.kind,
      execution.executionId,
      execution.connectionId,
      String(execution.grantVersion),
      execution.authorizedDelivery.commandDigest,
    ]
  );
  return terminal.rows.length > 0;
}

function validateRestrictionBinding(
  execution: ExecutionRecord,
  queue: DelegatedQueueAdmission,
  persisted: QueuedRow
): WorkerAdmission | null {
  if (
    persisted.metadata?.restriction_schema_version === 1 &&
    persisted.metadata.restriction_attempt_token !==
      queue.request.metadata?.restriction_attempt_token
  )
    return {
      kind: 'denied',
      code: 'execution_interrupted_before_send',
      persistence: 'observe_only',
    };
  if (
    persisted.metadata?.restriction_schema_version === 1 &&
    execution.command.kind === 'apply_case_role_lockdown'
  ) {
    const plan = approvedRestrictionPlanSchema.safeParse(persisted.metadata.restriction_plan);
    if (
      !plan.success ||
      execution.preconditions.kind !== 'restriction_plan' ||
      canonicalDigest(plan.data) !== canonicalDigest(execution.preconditions.plan)
    )
      return {
        kind: 'denied',
        code: 'binding_mismatch',
        ...(execution.startedAt || execution.completedAt
          ? { persistence: 'observe_only' as const }
          : {}),
      };
  }

  return null;
}

async function reconcileQueue(
  client: DelegationQueryClient,
  execution: ExecutionRecord,
  queue: DelegatedQueueAdmission,
  persisted: QueuedRow
): Promise<WorkerAdmission | null> {
  if (await hasCommittedContainment(client, execution, queue.request))
    return { kind: 'committed_containment', execution };
  if (
    persisted.metadata?.restriction_schema_version === 1 &&
    execution.command.kind === 'apply_case_role_lockdown' &&
    execution.startedAt &&
    !execution.completedAt &&
    (await queueLeaseIsLive(client, queue.request.id))
  )
    return { kind: 'restriction_reconciliation', execution };
  if (queue.recovery) {
    if (canReconcileReportBan(execution, persisted, queue))
      return { kind: 'committed_reconciliation', execution };
    return { kind: 'denied', code: 'reconciliation_denied' };
  }
  return null;
}

async function validateQueuedAdmission(
  client: DelegationQueryClient,
  execution: ExecutionRecord,
  queue: DelegatedQueueAdmission
): Promise<WorkerAdmission | null> {
  if (
    execution.authorizedDelivery.kind !== 'queued' ||
    execution.queueRequestId !== queue.request.id
  )
    return { kind: 'denied', code: 'binding_mismatch' };
  const rows = await client.query<QueuedRow & Record<string, unknown>>(
    'select * from moderation_action_requests where id=$1::uuid for update',
    [queue.request.id]
  );
  const persisted = rows.rows[0];
  if (!persisted || !matchesQueueAdmission(execution, queue, persisted))
    return { kind: 'denied', code: 'binding_mismatch' };
  const restriction = validateRestrictionBinding(execution, queue, persisted);
  if (restriction) return restriction;

  // A stale owner cannot admit new work after its queue lease expires.
  // Already-admitted executions remain read-only observations, including after revocation.
  if (!execution.startedAt && !execution.completedAt) {
    // Check the clock after acquiring the lock, including time spent waiting for it.
    if (!(await queueLeaseIsLive(client, queue.request.id)))
      return {
        kind: 'denied',
        code: 'execution_interrupted_before_send',
        persistence: 'observe_only',
      };
  }
  return reconcileQueue(client, execution, queue, persisted);
}

async function lockBoundExecution(
  client: DelegationQueryClient,
  executionId: string
): Promise<ExecutionRecord | null> {
  const first = await readExecution(client, executionId);
  if (!first) return null;
  // Revocation and selection edits use this same first lock.
  await client.query('select id from mcp_connections where id=$1::uuid for update', [
    first.connectionId,
  ]);
  await client.query('select id from mcp_executions where id=$1::uuid for update', [executionId]);
  const execution = (await readExecution(client, executionId))!;
  const intent = await client.query<IntentRow>(
    `select * from mcp_intents where confirmation_id=$1 and state='consumed'`,
    [execution.confirmationId]
  );
  const saved = intent.rows[0];

  return matchesConsumedIntent(saved, execution) ? execution : null;
}

export function createExecutionStore(
  database: DelegationDatabase,
  operations: { enabled?: () => boolean; audit?: McpAuditPort }
): ExecutionStore {
  async function admissionDenial(
    client: DelegationQueryClient,
    execution: ExecutionRecord,
    grant: ConnectionGrant,
    authorize: ExecutionAuthorization
  ): Promise<string | null> {
    // This principal is constructed solely by trusted runtime from the linked persisted identity.
    const principal: DelegatedPrincipal = {
      userId: execution.userId,
      clientId: execution.clientId,
      connectionId: execution.connectionId,
      grantVersion: execution.grantVersion,
      scopes: grant.scopes,
    };

    try {
      await lockIntentConnection(client, principal);
      checkIntentGrant(grant, principal, execution);
    } catch (error) {
      if (!(error instanceof IntentError)) throw error;
      return error.code;
    }

    const decision = await authorize(principal, execution);
    if (decision.kind === 'denied' && decision.reason === 'unavailable')
      throw new Error('Delegated authority temporarily unavailable.');

    if (decision.kind === 'denied') return decision.reason;
    return operations.enabled && !operations.enabled() ? 'mcp_disabled' : null;
  }

  async function finish(
    client: DelegationQueryClient,
    id: string,
    result: ActionCompletion
  ): Promise<void> {
    const updated = await client.query(
      `update mcp_executions set completed_at=clock_timestamp(),outcome=$2::jsonb where id=$1::uuid and (outcome is null or outcome->'result'->>'state' in ('uncertain','partial')) returning id`,
      [id, JSON.stringify({ kind: 'delegated_terminal', result })]
    );
    if (operations.audit && updated.rows.length) {
      const execution = await readExecution(client, id);
      if (execution)
        await operations
          .audit({
            event: 'execution',
            ...execution,
            requestId: execution.queueRequestId ?? undefined,
            outcome: result.state,
          })
          .catch(() => undefined);
    }
  }
  async function admitQueue(
    client: DelegationQueryClient,
    execution: ExecutionRecord,
    queue: DelegatedQueueAdmission
  ): Promise<WorkerAdmission | null> {
    const admission = await validateQueuedAdmission(client, execution, queue);
    if (admission) {
      if (
        admission.kind === 'denied' &&
        !admission.persistence &&
        queue.request.metadata?.restriction_schema_version === 1 &&
        !execution.startedAt &&
        !execution.completedAt
      ) {
        if (await terminalizeUnstartedRestrictionDenial(client, execution, queue, admission.code))
          await finish(client, execution.executionId, { state: 'denied', code: admission.code });
        else
          return {
            kind: 'denied',
            code: 'uncertain_prior_effect',
            persistence: 'observe_only',
          };
      }
      return admission;
    }
    return null;
  }
  async function denyAdmission(
    client: DelegationQueryClient,
    execution: ExecutionRecord,
    queue: DelegatedQueueAdmission | undefined,
    denial: string
  ): Promise<WorkerAdmission> {
    if (
      queue?.request.metadata?.restriction_schema_version === 1 &&
      !(await terminalizeUnstartedRestrictionDenial(client, execution, queue, denial))
    )
      return { kind: 'denied', code: 'uncertain_prior_effect', persistence: 'observe_only' };
    await finish(client, execution.executionId, { state: 'denied', code: denial });
    return { kind: 'denied', code: denial };
  }
  async function startExecution(
    client: DelegationQueryClient,
    executionId: string
  ): Promise<WorkerAdmission> {
    await client.query('update mcp_executions set started_at=clock_timestamp() where id=$1::uuid', [
      executionId,
    ]);
    const started = (await readExecution(client, executionId))!;
    await operations
      .audit?.({
        event: 'execution',
        ...started,
        requestId: started.queueRequestId ?? undefined,
        workflowId: started.workflowId,
        confirmationMethod: started.confirmationMethod,
        outcome: 'running',
        queueDelayMs: Math.max(0, started.startedAt!.getTime() - started.createdAt.getTime()),
      })
      .catch(() => undefined);
    return { kind: 'new_execution', execution: started };
  }

  async function admit(
    executionId: string,
    authorize: ExecutionAuthorization,
    queue?: DelegatedQueueAdmission
  ): Promise<WorkerAdmission> {
    return database.transaction(async (client) => {
      const execution = await lockBoundExecution(client, executionId);
      if (!execution) return { kind: 'denied', code: 'binding_mismatch' };

      if (queue) {
        const admission = await admitQueue(client, execution, queue);
        if (admission) return admission;
      } else if (
        execution.authorizedDelivery.kind !== 'direct' ||
        execution.queueRequestId !== null
      )
        return { kind: 'denied', code: 'binding_mismatch' };
      if (execution.startedAt || execution.completedAt) return { kind: 'already_bound', execution };
      const grant = await findConnection(client, execution.connectionId);
      if (!grant) return { kind: 'denied', code: 'invalid_grant' };
      const denial = await admissionDenial(client, execution, grant, authorize);
      if (queue && !denial) {
        if (!(await queueLeaseIsLive(client, queue.request.id)))
          return {
            kind: 'denied',
            code: 'execution_interrupted_before_send',
            persistence: 'observe_only',
          };
      }
      if (denial) return denyAdmission(client, execution, queue, denial);
      return startExecution(client, executionId);
    });
  }
  return {
    loadExecution: (principal, id) => loadOwnedExecution(database, principal, id),
    startDirectExecution: (id, authorize) => admit(id, authorize),
    async admitQueuedExecution(input, authorize): Promise<WorkerAdmission> {
      const found = await database.query<{ id: string }>(
        'select id from mcp_executions where queue_request_id=$1::uuid',
        [input.request.id]
      );
      if (!found.rows[0])
        return input.request.actor_surface === 'mcp' ||
          input.request.metadata?.delegation !== undefined
          ? { kind: 'denied', code: 'binding_mismatch' }
          : { kind: 'ordinary' };
      return admit(found.rows[0].id, authorize, input);
    },
    completeExecution: (id, result) => finish(database, id, result),
  };
}

function protectedReportBan(request: QueuedRow, raw: Record<string, unknown>): boolean {
  return (
    request.action_type === 'ban_observed_detection' &&
    (Boolean(request.metadata?.report_ban_phase) ||
      ['banned', 'banned_updates_pending', 'ban_outcome_unknown'].includes(
        String(
          (raw.result as { observed_ban_result?: { status?: string } } | null)?.observed_ban_result
            ?.status
        )
      ))
  );
}

function needsRestrictionRecovery(request: QueuedRow, execution: ExecutionRecord): boolean {
  return (
    request.metadata?.restriction_schema_version === 1 &&
    ['audit_case_role_lockdown', 'apply_case_role_lockdown'].includes(request.action_type) &&
    !execution.completedAt
  );
}

/** Shared MCP interruption lifecycle. No command gets a generic effect replay after admission.
 * Locked execution -> queue order matches admission and the native provider-send fence. */
export async function settleMcpQueue(
  database: DelegationDatabase,
  audit?: McpAuditPort
): Promise<Record<string, unknown> | null> {
  // Keep protected reconciliation rows outside the bounded scan so they cannot starve other work.
  const candidates = await database.query<{ id: string; execution_id: string }>(
    `select q.id,e.id as execution_id from moderation_action_requests q join mcp_executions e on e.queue_request_id=q.id where q.actor_surface='mcp' and not (q.action_type='ban_observed_detection' and (coalesce(q.metadata->>'report_ban_phase','') <> '' or coalesce(q.result->'observed_ban_result'->>'status','') in ('banned','banned_updates_pending','ban_outcome_unknown'))) and ((q.status='processing' and q.updated_at < clock_timestamp()-interval '15 minutes') or (q.status='failed' and e.started_at is not null and e.completed_at is null and q.action_type in ('request_captcha_challenge','retry_captcha_challenge','bypass_captcha_challenge','quarantine_compromised_account','execute_case_message_deletion','ban_case_user_with_message_cleanup'))) order by q.updated_at limit 50`
  );
  for (const candidate of candidates.rows) {
    const recovered = await database.transaction(async (client) => {
      const locked = await client.query(
        'select id from mcp_executions where id=$1::uuid for update skip locked',
        [candidate.execution_id]
      );
      if (!locked.rows.length) return null;
      const rows = await client.query(
        `select *,status='processing' and updated_at < clock_timestamp()-interval '15 minutes' as stale from moderation_action_requests where id=$1::uuid for update skip locked`,
        [candidate.id]
      );
      const raw = rows.rows[0];
      if (!raw || (!raw.stale && raw.status !== 'failed')) return null;
      const execution = await readExecution(client, candidate.execution_id);
      if (!execution) return null;
      const request = parseQueuedRow(raw);
      if (!matchesQueue(execution, request)) throw new Error('MCP settlement binding mismatch.');
      if (protectedReportBan(request, raw)) return null;

      if (
        needsRestrictionRecovery(request, execution) ||
        (await hasCommittedContainment(client, execution, request))
      ) {
        const claimed = await client.query(
          `update moderation_action_requests set status='processing',attempts=attempts+1,updated_at=clock_timestamp(),metadata=case when metadata->>'restriction_schema_version'='1' and action_type in ('audit_case_role_lockdown','apply_case_role_lockdown') then metadata || jsonb_build_object('restriction_attempt_token',gen_random_uuid()::text) else metadata end where id=$1::uuid returning *`,
          [request.id]
        );
        return claimed.rows[0];
      }
      // Do not write an inferred execution outcome: an actual owner may still commit late.
      await client.query(
        `update moderation_action_requests set status='failed',failed_at=coalesce(failed_at,clock_timestamp()),updated_at=clock_timestamp(),last_error='Worker interrupted before this action completed.' where id=$1::uuid and status in ('processing','failed')`,
        [request.id]
      );
      await audit?.({
        event: 'execution',
        ...execution,
        requestId: execution.queueRequestId ?? undefined,
        outcome: execution.startedAt ? 'uncertain' : 'failed',
      }).catch(() => undefined);
      return null;
    });
    if (recovered) return recovered;
  }
  return null;
}
