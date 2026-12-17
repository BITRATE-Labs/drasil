import type { EnqueueInput } from '../requests/receipt';
import { consumeMcpLimit } from './operations';
import { acceptCleanupJob } from './containment';
import { validateReportCaseTerminal } from '../reports/terminal';
import { projectHumanOutcome } from '../delegation/execution';
import {
  type IntentRecord,
  type IntentStore,
  type ExecutionRecord,
  type DelegatedPrincipal,
} from '../delegation/types';
import { randomUUID } from 'node:crypto';
import { canonicalDigest, encodeIntentDelivery, IntentError } from '../delegation/intents';
import { confirmationRequirement } from '../delegation/confirmationPolicy';
import { buildEnqueueStatement } from './enqueue';
import {
  type DelegationDatabase,
  type DelegationQueryClient,
  lockIntentConnection,
  checkIntentGrant,
} from './delegationConnection';
import { readIntent, resolvedPart, type ExecutionRow, toExecution } from './delegationRecord';

async function enqueueIntent(
  client: DelegationQueryClient,
  intent: IntentRecord,
  principal: DelegatedPrincipal,
  executionId: string,
  delivery: EnqueueInput
): Promise<string> {
  if (
    intent.authorizedDelivery.kind !== 'queued' ||
    canonicalDigest(intent.authorizedDelivery.command) !== intent.authorizedDelivery.commandDigest
  )
    throw new IntentError('delivery_mismatch');
  if (delivery.actionType === 'complete_setup_verification') {
    await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))::text', [
      `drasil:${delivery.actionType}:${delivery.serverId}`,
    ]);
    const active = await client.query<{ id: string }>(
      "select id from moderation_action_requests where server_id = $1 and action_type = $2::moderation_action_request_type and status in ('queued', 'processing') limit 1",
      [delivery.serverId, delivery.actionType]
    );
    if (active.rows.length) throw new IntentError('queue_conflict');
  }
  const delegation = {
    executionId,
    connectionId: principal.connectionId,
    grantVersion: principal.grantVersion,
    commandDigest: intent.authorizedDelivery.commandDigest,
  };
  const statement = buildEnqueueStatement({
    ...delivery,
    metadata: { ...delivery.metadata, delegation },
  });
  const queued = await client.query<{
    id: string;
    actor_id: string;
    actor_surface: string;
    metadata: { delegation?: unknown };
  }>(statement.text, statement.values);
  const row = queued.rows[0];
  // The builder may return an existing domain receipt. A foreign receipt is never
  // adopted. Throwing rolls back even legacy conflict-update metadata changes.
  if (
    !row ||
    row.actor_id !== principal.userId ||
    row.actor_surface !== 'mcp' ||
    canonicalDigest(row.metadata?.delegation ?? null) !== canonicalDigest(delegation)
  )
    throw new IntentError('queue_conflict');

  return row.id;
}

export function createIntentStore(database: DelegationDatabase): IntentStore {
  async function load(
    principal: DelegatedPrincipal,
    field: 'confirmation_id' | 'idempotency_key',
    value: string
  ): Promise<IntentRecord | null> {
    return database.transaction(async (client) => {
      const grant = await lockIntentConnection(client, principal);
      await client.query(
        "update mcp_intents set state = 'expired' where connection_id = $1::uuid and state = 'pending' and expires_at <= clock_timestamp()",
        [principal.connectionId]
      );
      const intent = await readIntent(client, principal, field, value);
      if (intent) checkIntentGrant(grant, principal, intent);
      return intent;
    });
  }
  async function terminal(
    principal: DelegatedPrincipal,
    confirmationId: string,
    state: 'denied' | 'cancelled'
  ): Promise<IntentRecord | null> {
    return database.transaction(async (client) => {
      await lockIntentConnection(client, principal);
      const intent = await readIntent(client, principal, 'confirmation_id', confirmationId);
      if (!intent) return null;
      await client.query(
        "update mcp_intents set state = case when expires_at <= clock_timestamp() then 'expired' else $3 end where connection_id = $1::uuid and confirmation_id = $2 and state = 'pending'",
        [principal.connectionId, confirmationId, state]
      );
      return readIntent(client, principal, 'confirmation_id', confirmationId);
    });
  }
  return {
    loadIntent: (principal, id) => load(principal, 'confirmation_id', id),
    findIntentByKey: (principal, key) => load(principal, 'idempotency_key', key),
    denyIntent: (principal, id) => terminal(principal, id, 'denied'),
    cancelIntent: (principal, id) => terminal(principal, id, 'cancelled'),
    async saveIntent(principal, intent): Promise<IntentRecord> {
      return database.transaction(async (client) => {
        const grant = await lockIntentConnection(client, principal);
        checkIntentGrant(grant, principal, intent);
        // All creators take the connection first, then this actor lock. No path locks a
        // second connection: concurrent connections cannot exceed the shared actor cap.
        await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))::text', [
          `drasil:mcp-intents:${principal.userId}`,
        ]);
        const existing = await readIntent(
          client,
          principal,
          'idempotency_key',
          intent.idempotencyKey
        );
        if (existing) {
          if (existing.invocationDigest !== intent.invocationDigest)
            throw new IntentError('idempotency_conflict');
          return existing;
        }
        if (
          intent.state !== 'pending' ||
          intent.executionId !== null ||
          intent.confirmationMethod !== null ||
          intent.idempotencyKey.length < 1 ||
          intent.idempotencyKey.length > 128 ||
          intent.commandDigest !== canonicalDigest(intent.command)
        )
          throw new IntentError('invalid_intent');
        const count = await client.query<{ connection_count: number; actor_count: number }>(
          `select count(*) filter (where connection_id = $1::uuid)::integer as connection_count, count(*)::integer as actor_count
          from mcp_intents where user_id = $2 and state = 'pending' and expires_at > clock_timestamp()`,
          [principal.connectionId, principal.userId]
        );
        if (count.rows[0].connection_count >= 128 || count.rows[0].actor_count >= 1024)
          throw new IntentError('capacity');
        const budget = await consumeMcpLimit(
          client,
          { ...principal, guildId: intent.guildId },
          'new_intent'
        );
        if (budget.kind === 'limited')
          throw new IntentError('rate_limited', budget.retryAfterSeconds);
        const inserted = await client.query<{ confirmation_id: string }>(
          `insert into mcp_intents
          (confirmation_id, connection_id, user_id, client_id, grant_version, idempotency_key, invocation_digest, input, resolved, created_at, expires_at)
          select $1, $2::uuid, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11
          where $11::timestamptz > clock_timestamp() returning confirmation_id`,
          [
            intent.confirmationId,
            principal.connectionId,
            principal.userId,
            principal.clientId,
            principal.grantVersion,
            intent.idempotencyKey,
            intent.invocationDigest,
            JSON.stringify(intent.input),
            JSON.stringify(resolvedPart(intent)),
            intent.createdAt,
            intent.expiresAt,
          ]
        );
        if (!inserted.rows[0]) throw new IntentError('expired');
        return (await readIntent(client, principal, 'confirmation_id', intent.confirmationId))!;
      });
    },
    async acceptIntent(principal, confirmationId, method, delivery): Promise<ExecutionRecord> {
      return database.transaction(async (client) => {
        const grant = await lockIntentConnection(client, principal);
        const intent = await readIntent(client, principal, 'confirmation_id', confirmationId);
        if (!intent) throw new IntentError('not_found');
        checkIntentGrant(grant, principal, intent);
        if (
          !['elicitation', 'client_confirmation', 'website', 'discord', 'not_required'].includes(
            method
          ) ||
          (method === 'not_required' &&
            intent.authorizedDelivery.kind !== 'report_case_terminal' &&
            confirmationRequirement(intent.command) !== 'none')
        )
          throw new IntentError('confirmation_required');
        if (canonicalDigest(delivery) !== canonicalDigest(encodeIntentDelivery(intent)))
          throw new IntentError('delivery_mismatch');
        if (intent.state === 'consumed') {
          const existing = await client.query<ExecutionRow>(
            'select * from mcp_executions where confirmation_id = $1',
            [confirmationId]
          );
          if (!existing.rows[0]) throw new IntentError('missing_execution');
          return toExecution(existing.rows[0]);
        }
        if (intent.state !== 'pending') throw new IntentError(intent.state);
        const valid = await client.query<{ valid: boolean }>(
          'select $1::timestamptz > clock_timestamp() as valid',
          [intent.expiresAt]
        );
        if (!valid.rows[0].valid) throw new IntentError('expired');
        await acceptCleanupJob(client, intent);
        const executionId = randomUUID();

        const queueRequestId =
          'kind' in delivery
            ? null
            : await enqueueIntent(client, intent, principal, executionId, delivery);

        const result = await client.query<ExecutionRow>(
          `insert into mcp_executions
          (id, confirmation_id, connection_id, user_id, client_id, grant_version, resolved, confirmation_method, queue_request_id)
          values ($1::uuid,$2,$3::uuid,$4,$5,$6,$7::jsonb,$8,$9::uuid) returning *`,
          [
            executionId,
            confirmationId,
            principal.connectionId,
            principal.userId,
            principal.clientId,
            principal.grantVersion,
            JSON.stringify(resolvedPart(intent)),
            method,
            queueRequestId,
          ]
        );
        await client.query(
          "update mcp_intents set state = 'consumed', confirmation_method = $2 where confirmation_id = $1",
          [confirmationId, method]
        );
        if (intent.authorizedDelivery.kind === 'report_case_terminal') {
          const outcome = validateReportCaseTerminal(intent, intent.authorizedDelivery.outcome);
          const terminal = await client.query<ExecutionRow>(
            'update mcp_executions set started_at=clock_timestamp(),completed_at=clock_timestamp(),outcome=$2::jsonb where id=$1::uuid returning *',
            [
              executionId,
              JSON.stringify({
                kind: 'delegated_terminal',
                result: projectHumanOutcome(intent.command, outcome),
              }),
            ]
          );
          return toExecution(terminal.rows[0]);
        }
        return toExecution(result.rows[0]);
      });
    },
  };
}
