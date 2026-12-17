import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { selectCaseReviews } from '@drasil/application';
import { ownedTestDatabase } from '../../../scripts/owned-test-database.js';
import { loadInboxCaseFacts } from './inboxCaseReviews';
import { getPostgresPool } from './setupDataAdapter';

vi.stubEnv('DRASIL_WEB_DATABASE_URL', ownedTestDatabase());
const pool = getPostgresPool();
const now = Date.parse('2026-12-15T18:00:00Z');
const openedAt = new Date('2026-12-15T15:00:00Z');
const reviewAfter = new Date('2026-12-16T18:00:00Z');
const guildId = randomUUID();
const otherGuildId = randomUUID();
const userId = randomUUID();
const caseId = randomUUID();

beforeEach(async () => {
  await pool.query('insert into servers(guild_id, settings) values ($1, $2), ($3, default)', [
    guildId,
    { case_review_reminders_enabled: false, case_review_reminder_stale_hours: 2 },
    otherGuildId,
  ]);
  await pool.query("insert into users(discord_id, username) values ($1, 'Synthetic')", [userId]);
  await pool.query(
    `insert into verification_events(id, server_id, user_id, created_at, updated_at, metadata)
     values ($1, $2, $3, $4, $4, $5), ($6, $7, $3, $4, $4, '{}')`,
    [
      caseId,
      guildId,
      userId,
      openedAt,
      { review_owner_id: userId, notes: 'Private evidence' },
      randomUUID(),
      otherGuildId,
    ]
  );
});

afterEach(async () => {
  await pool.query('delete from servers where guild_id = any($1::text[])', [
    [guildId, otherGuildId],
  ]);
  await pool.query('delete from users where discord_id = $1', [userId]);
});

afterAll(async () => {
  await pool.end();
  vi.unstubAllEnvs();
});

it('uses the selected server’s review clock even with digests disabled and excludes parked or resolved cases', async () => {
  const facts = await loadInboxCaseFacts(guildId, now);
  expect(facts).toEqual([
    expect.objectContaining({ id: caseId, dueAt: Date.parse('2026-12-15T17:00:00Z') }),
  ]);
  expect(selectCaseReviews(facts, now).actionable[0].reason).toBe('decision');

  await pool.query("update verification_events set attention_state = 'parked' where id = $1", [
    caseId,
  ]);
  expect(await loadInboxCaseFacts(guildId, now)).toEqual([]);
  await pool.query(
    "update verification_events set attention_state = 'review_required', resolved_at = now() where id = $1",
    [caseId]
  );
  expect(await loadInboxCaseFacts(guildId, now)).toEqual([]);
});

it('brings failed check delivery ahead of a scheduled review without projecting staff, evidence or challenge details', async () => {
  await pool.query('update verification_events set review_after = $2 where id = $1', [
    caseId,
    reviewAfter,
  ]);
  const waiting = await loadInboxCaseFacts(guildId, now);
  expect(selectCaseReviews(waiting, now).waiting[0].reason).toBe('scheduled');
  await pool.query(
    `insert into captcha_challenges(verification_event_id, server_id, user_id, provider, request_source,
      pass_effect, case_revision_at_issue, link_token_hash, expires_at, delivery_error_code)
      values ($1, $2, $3, 'discord_image', 'automatic_trap_role', 'evidence_only', 0, $4, $5, 'delivery_failed')`,
    [caseId, guildId, userId, randomUUID(), reviewAfter]
  );

  const result = await loadInboxCaseFacts(guildId, now);
  expect(selectCaseReviews(result, now).actionable[0].reason).toBe('check_delivery');
  expect(result).toEqual([
    {
      id: caseId,
      olderRestriction: false,
      dueAt: Date.parse('2026-12-15T17:00:00Z'),
      failure: 'check_delivery',
      needsTrapReview: false,
      reviewAfter: reviewAfter.getTime(),
    },
  ]);
});
