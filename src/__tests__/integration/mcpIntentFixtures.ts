import type { Pool } from 'pg';

export async function expirePendingIntent(pool: Pool, confirmationId: string) {
  // The store checks expiry in PostgreSQL. An app timestamp can be ahead of that clock.
  // Leave the state pending so the operation under test must enforce the deadline.
  const result = await pool.query(
    `update mcp_intents
     set created_at = statement_timestamp() - interval '2 seconds',
         expires_at = statement_timestamp() - interval '1 second'
     where confirmation_id = $1 and state = 'pending'`,
    [confirmationId]
  );
  if (result.rowCount !== 1) throw new Error('Expected one pending intent to expire');
}
