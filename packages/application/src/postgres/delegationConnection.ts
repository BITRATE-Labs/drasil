import {
  type IntentRecord,
  type ConnectionGrant,
  type DelegatedPrincipal,
  type DelegatedScope,
  type GuildSelection,
} from '../delegation/types';
import { assertIntentBinding, IntentError } from '../delegation/intents';
import { workflowDefinitions } from '../delegation/commands';

export type DelegationSqlValue = string | number | boolean | Date | null | readonly string[];

export interface DelegationQueryClient {
  query<Row extends Record<string, unknown>>(
    text: string,
    values?: readonly DelegationSqlValue[]
  ): Promise<{ rows: Row[] }>;
}

export interface DelegationDatabase extends DelegationQueryClient {
  transaction<T>(operation: (client: DelegationQueryClient) => Promise<T>): Promise<T>;
}

export interface ConnectionRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  client_id: string;
  selection_mode: GuildSelection['mode'];
  scopes: DelegatedScope[];
  version: number;
  created_at: Date;
  revoked_at: Date | null;
}

interface SelectedConnectionRow extends ConnectionRow {
  guild_ids: string[];
}

const readConnection = `select c.*,
  array(select g.guild_id from mcp_connection_guilds g
        where g.connection_id = c.id order by g.guild_id) as guild_ids
  from mcp_connections c where c.id = $1::uuid`;

function toGrant(row: SelectedConnectionRow): ConnectionGrant {
  return {
    connectionId: row.id,
    userId: row.user_id,
    clientId: row.client_id,
    selection:
      row.selection_mode === 'selected'
        ? { mode: 'selected', guildIds: row.guild_ids }
        : { mode: 'all_eligible' },
    scopes: row.scopes,
    version: row.version,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

export async function findConnection(
  client: DelegationQueryClient,
  id: string
): Promise<ConnectionGrant | null> {
  const result = await client.query<SelectedConnectionRow>(readConnection, [id]);
  return result.rows[0] ? toGrant(result.rows[0]) : null;
}

export async function requireConnection(
  client: DelegationQueryClient,
  id: string
): Promise<ConnectionGrant> {
  const grant = await findConnection(client, id);
  if (!grant) throw new Error('Persisted MCP connection disappeared within its transaction.');
  return grant;
}

export async function replaceSelection(
  client: DelegationQueryClient,
  id: string,
  selection: GuildSelection
): Promise<void> {
  await client.query('delete from mcp_connection_guilds where connection_id = $1::uuid', [id]);
  if (selection.mode === 'selected') {
    await client.query(
      `insert into mcp_connection_guilds (connection_id, guild_id)
       select $1::uuid, guild_id from unnest($2::text[]) as guild_id
       on conflict (connection_id, guild_id) do nothing`,
      [id, selection.guildIds]
    );
  }
}

export async function lockIntentConnection(
  client: DelegationQueryClient,
  principal: DelegatedPrincipal
): Promise<ConnectionGrant> {
  const locked = await client.query<ConnectionRow>(
    'select * from mcp_connections where id = $1::uuid for update',
    [principal.connectionId]
  );
  const row = locked.rows[0];
  if (
    !row ||
    row.revoked_at ||
    row.user_id !== principal.userId ||
    row.client_id !== principal.clientId ||
    row.version !== principal.grantVersion
  )
    throw new IntentError('invalid_grant');
  return requireConnection(client, principal.connectionId);
}

export function checkIntentGrant(
  grant: ConnectionGrant,
  principal: DelegatedPrincipal,
  intent: Pick<
    IntentRecord,
    'userId' | 'clientId' | 'connectionId' | 'grantVersion' | 'workflowId' | 'guildId'
  >
): void {
  assertIntentBinding(principal, intent);
  const scope = workflowDefinitions.find((workflow) => workflow.id === intent.workflowId)?.scope;
  if (!scope || !grant.scopes.includes(scope) || !principal.scopes.includes(scope))
    throw new IntentError('scope_denied');
  if (grant.selection.mode === 'selected' && !grant.selection.guildIds.includes(intent.guildId))
    throw new IntentError('guild_denied');
}
