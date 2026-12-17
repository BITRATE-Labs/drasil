import type { McpAuditPort } from '../delegation/operations';
import type { ActorApprovalStore } from '../delegation/approvals';
import { projectExecution } from '../delegation/execution';
import {
  type ConnectionGrant,
  type ConnectionMutationResult,
  type CreateConnectionInput,
  type DelegatedPrincipal,
  type DelegationStore,
  type GuildSelection,
} from '../delegation/types';
import { IntentError } from '../delegation/intents';
import {
  type DelegationDatabase,
  type ConnectionRow,
  replaceSelection,
  requireConnection,
  findConnection,
  lockIntentConnection,
  checkIntentGrant,
} from './delegationConnection';
import { createIntentStore } from './delegationIntent';
import { createExecutionStore } from './delegationExecution';
import {
  type IntentRow,
  intentSelect,
  toIntent,
  readIntent,
  loadOwnedExecution,
} from './delegationRecord';

export {
  type DelegationSqlValue,
  type DelegationQueryClient,
  type DelegationDatabase,
} from './delegationConnection';
export { recordMcpQueueObservation, settleMcpQueue } from './delegationExecution';

export function createDelegationStore(
  database: DelegationDatabase,
  operations: { enabled?: () => boolean; audit?: McpAuditPort } = {}
): DelegationStore {
  async function mutate(
    principal: DelegatedPrincipal,
    expectedVersion: number,
    change: { kind: 'selection'; selection: GuildSelection } | { kind: 'revoke' }
  ): Promise<ConnectionMutationResult> {
    return database.transaction(async (client) => {
      // Lock the parent before touching children. This serializes selection edits and revocation.
      const locked = await client.query<ConnectionRow>(
        'select * from mcp_connections where id = $1::uuid for update',
        [principal.connectionId]
      );
      const row = locked.rows[0];
      if (!row) return { kind: 'denied', reason: 'not_found' };
      if (row.user_id !== principal.userId || row.client_id !== principal.clientId) {
        return { kind: 'denied', reason: 'identity_mismatch' };
      }
      if (row.revoked_at !== null) return { kind: 'denied', reason: 'revoked' };
      if (row.version !== expectedVersion || row.version !== principal.grantVersion) {
        return { kind: 'conflict' };
      }
      if (change.kind === 'selection') {
        await client.query(
          'update mcp_connections set version = version + 1, selection_mode = $2 where id = $1::uuid',
          [row.id, change.selection.mode]
        );
        await replaceSelection(client, row.id, change.selection);
      } else {
        await client.query(
          'update mcp_connections set version = version + 1, revoked_at = now() where id = $1::uuid',
          [row.id]
        );
      }
      return { kind: 'updated', grant: await requireConnection(client, row.id) };
    });
  }

  return {
    ...createIntentStore(database),
    ...createExecutionStore(database, operations),
    createConnection(input: CreateConnectionInput): Promise<ConnectionGrant> {
      return database.transaction(async (client) => {
        const inserted = await client.query<{ id: string }>(
          `insert into mcp_connections (user_id, client_id, selection_mode, scopes)
           values ($1, $2, $3, $4::text[]) returning id`,
          [input.userId, input.clientId, input.selection.mode, input.scopes]
        );
        const row = inserted.rows[0];
        if (!row) throw new Error('Failed to create MCP connection.');
        await replaceSelection(client, row.id, input.selection);
        return requireConnection(client, row.id);
      });
    },
    findConnection: (id) => findConnection(database, id),
    updateSelection: (principal, selection, expectedVersion) =>
      mutate(principal, expectedVersion, { kind: 'selection', selection }),
    revokeConnection: (principal, expectedVersion) =>
      mutate(principal, expectedVersion, { kind: 'revoke' }),
  };
}

/** Lookup by runtime-authenticated owner before revealing a saved summary or original grant. */
export function createActorApprovalStore(database: DelegationDatabase): ActorApprovalStore {
  return {
    async loadApprovalForActor(
      actorId,
      confirmationId
    ): ReturnType<ActorApprovalStore['loadApprovalForActor']> {
      return database.transaction(async (client) => {
        const found = await client.query<IntentRow>(
          `${intentSelect} where i.user_id=$1 and i.confirmation_id=$2`,
          [actorId, confirmationId]
        );
        if (!found.rows[0]) return null;
        const intent = toIntent(found.rows[0]);
        // Same parent-first lock as native acceptance/revocation; immutable intent identity is never supplied by the browser.
        const grant = await lockIntentConnection(client, {
          userId: actorId,
          clientId: intent.clientId,
          connectionId: intent.connectionId,
          grantVersion: intent.grantVersion,
          scopes: [],
        });
        const principal: DelegatedPrincipal = {
          userId: grant.userId,
          clientId: grant.clientId,
          connectionId: grant.connectionId,
          grantVersion: grant.version,
          scopes: grant.scopes,
        };
        const current = await readIntent(client, principal, 'confirmation_id', confirmationId);
        if (!current) return null;
        checkIntentGrant(grant, principal, current);
        const execution = current.executionId
          ? await loadOwnedExecution(client, principal, current.executionId)
          : null;
        // A corrupt/foreign link must never disclose another action's receipt.
        if (
          current.executionId &&
          (!execution ||
            execution.confirmationId !== current.confirmationId ||
            execution.guildId !== current.guildId ||
            execution.workflowId !== current.workflowId ||
            execution.commandDigest !== current.commandDigest ||
            execution.grantVersion !== current.grantVersion)
        )
          throw new IntentError('binding_mismatch');
        // Read-only presentation. Acceptance performs durable expiration under its own lock.
        return {
          principal,
          ...(execution ? { receipt: projectExecution(execution) } : {}),
          intent:
            current.state === 'pending' && current.expiresAt.getTime() <= Date.now()
              ? { ...current, state: 'expired' as const }
              : current,
        };
      });
    },
  };
}
