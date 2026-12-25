import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDelegatedActionService,
  createDelegatedDirectExecutor,
  createHumanIntentResolver,
  createStaffReviewIntentResolver,
  type DelegatedAccess,
} from '@drasil/application';
import { createDelegationStore } from '@drasil/application/postgres';
import { ownedTestDatabase } from '../../../scripts/owned-test-database.js';
import { createWebDelegationDatabase } from './mcp/adapters/database';
import { getPostgresPool } from './setupDataAdapter';
import { PostgresStaffReviewPort } from './staffReviewDataAdapter';

vi.stubEnv('DRASIL_WEB_DATABASE_URL', ownedTestDatabase());
const pool = getPostgresPool();
const port = new PostgresStaffReviewPort();
const guildId = '900000000000000001';
const otherGuildId = '900000000000000002';
const moderator = '900000000000000003';
const system = 'drasil:stale-case';
const START = Date.parse('2026-12-23T20:00:00Z');
const MINUTE = 60_000;
const at = (offset: number): Date => new Date(START + offset);
const reviewedAt = at(60 * MINUTE);

async function insert(table: string, row: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(row);
  await pool.query(
    `insert into ${table}(${keys.join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
    Object.values(row)
  );
}

interface Closure {
  readonly caseId: string;
  readonly userId: string;
  readonly dismissalId: string;
}
type Row = Record<string, unknown>;
interface Seed {
  readonly guild?: string;
  readonly event?: Row;
  readonly dismissal?: Row;
  readonly close?: Row | null;
  readonly gate?: Row | null;
}
const roleGate = (status = 'added', snapshot: string | null = 'snapshot-1'): Row => ({
  role_gate: {
    resolution_action: 'close_no_action',
    active_snapshot_id: snapshot,
    results: [{ roleId: 'access-role', roleName: null, operation: 'add_member_access', status }],
    warnings: [],
  },
});
/** The records one automatic close leaves: both actions come after the dismissal's own times. */
async function closure(seed: Seed = {}): Promise<Closure> {
  const ids = { caseId: randomUUID(), userId: randomUUID(), dismissalId: randomUUID() };
  const server_id = seed.guild ?? guildId;
  const scope = { server_id, user_id: ids.userId };
  await insert('users', { discord_id: ids.userId, username: 'Synthetic' });
  await insert('verification_events', {
    id: ids.caseId,
    ...scope,
    status: 'closed_no_action',
    created_at: at(-60 * 24 * 60 * MINUTE),
    updated_at: at(1000),
    resolved_at: at(1000),
    resolved_by: system,
    metadata: { closed_no_action_at: at(1000).toISOString(), kept: { nested: true } },
    ...seed.event,
  });
  await insert('case_auto_dismissals', {
    id: ids.dismissalId,
    ...scope,
    verification_event_id: ids.caseId,
    case_revision: 0,
    last_activity_at: at(-59 * 24 * 60 * MINUTE),
    warning_exception: 'rollout_backlog',
    status: 'completed',
    outcome: 'access_restored',
    detail: {
      role_gate: [{ role_id: 'access-role', operation: 'add_member_access', status: 'added' }],
    },
    started_at: at(0),
    completed_at: at(0),
    ...seed.dismissal,
  });
  if (seed.close !== null)
    await action(ids, 2000, {
      server_id,
      action_type: 'close_no_action',
      verification_event_id: ids.caseId,
      metadata: {
        actor_kind: 'system',
        reason: 'inactivity',
        warning_exception: 'rollout_backlog',
        role_quarantine: { snapshot_id: 'snapshot-1' },
      },
      ...seed.close,
    });
  if (seed.gate !== null) await action(ids, 4000, { server_id, ...seed.gate });
  return ids;
}
async function action(target: Closure, offset: number, row: Row = {}): Promise<void> {
  await insert('admin_actions', {
    server_id: guildId,
    user_id: target.userId,
    admin_id: system,
    action_type: 'role_gate_cleanup',
    action_at: at(offset),
    metadata: roleGate(),
    ...row,
  });
}
async function reasonFor(target: Closure): Promise<string | undefined> {
  const cohort = await port.selectCohort(guildId);
  if (cohort.eligible.some((item) => item.caseId === target.caseId)) return 'eligible';
  return cohort.skipped.find((item) => item.caseId === target.caseId)?.reason;
}
const chosen = (target: Closure, revision = 0) => ({
  caseId: target.caseId,
  userId: target.userId,
  revision,
  dismissalId: target.dismissalId,
});
const markCase = (target: Closure, guild = guildId) =>
  port.request(guild, [chosen(target)], moderator, at(10 * MINUTE));

/** Every row this feature could reach, without the marker itself. */
async function snapshot(): Promise<unknown> {
  const { rows } = await pool.query(
    `select 've' as source, to_jsonb(v) #- '{metadata,staff_review}' as record
       from verification_events v
     union all select 'a', to_jsonb(a) from admin_actions a
     union all select 'd', to_jsonb(d) from case_auto_dismissals d
     union all select 'r', to_jsonb(r) from moderation_action_requests r
     union all select 'q', to_jsonb(q) from moderation_queue_items q
     union all select 'm', to_jsonb(m) from server_members m
     union all select 's', to_jsonb(s) from servers s
     order by 1, 2`
  );
  return rows;
}
async function readMarker(target: Closure): Promise<unknown> {
  const { rows } = await pool.query<{ marker: unknown }>(
    `select metadata->'staff_review' as marker from verification_events where id = $1`,
    [target.caseId]
  );
  return rows[0].marker;
}

beforeEach(async () => {
  for (const guild_id of [guildId, otherGuildId]) await insert('servers', { guild_id });
});
afterEach(async () => {
  await pool.query('delete from servers where guild_id = any($1::text[])', [
    [guildId, otherGuildId],
  ]);
  await pool.query("delete from users where username = 'Synthetic'");
  await pool.query("delete from mcp_connections where client_id = 'staff-review-test'");
});
afterAll(async () => {
  await pool.end();
  vi.unstubAllEnvs();
});

const human = {
  admin_id: moderator,
  action_type: 'verify',
  metadata: {},
};
describe('later moderation', () => {
  it.each<[string, (target: Closure) => Promise<void>, string]>([
    ['only its two routine records', async () => {}, 'eligible'],
    ['a human action before the close', (t) => action(t, -MINUTE, human), 'eligible'],
    ['a human action after the close', (t) => action(t, MINUTE, human), 'later_moderation'],
    ['a human action between its records', (t) => action(t, 3000, human), 'later_moderation'],
    [
      'a human role gate cleanup',
      (t) => action(t, 5000, { admin_id: moderator }),
      'later_moderation',
    ],
    [
      'another system action type',
      (t) => action(t, MINUTE, { action_type: 'reject', metadata: {} }),
      'later_moderation',
    ],
    ['a second identical cleanup', (t) => action(t, MINUTE), 'later_moderation'],
    [
      'a second close record for the case',
      (t) =>
        action(t, MINUTE, {
          action_type: 'close_no_action',
          verification_event_id: t.caseId,
          metadata: { warning_exception: 'rollout_backlog' },
        }),
      'later_moderation',
    ],
    [
      'a second cleanup with other results',
      (t) => action(t, MINUTE, { metadata: roleGate('already_present') }),
      'later_moderation',
    ],
  ])('treats a closure with %s as expected', async (_name, change, expected) => {
    const target = await closure();
    await change(target);
    expect(await reasonFor(target)).toBe(expected);
  });

  const closeWith = (snapshot: Row): Row => ({
    metadata: { warning_exception: 'rollout_backlog', ...snapshot },
  });
  it.each<[string, Seed, string]>([
    ['no cleanup', { gate: null }, 'eligible'],
    ['a cleanup long after the close', { gate: { action_at: at(61 * MINUTE) } }, 'eligible'],
    [
      'identical role results under another snapshot',
      { gate: { metadata: roleGate('added', 'snapshot-2') } },
      'later_moderation',
    ],
    [
      'a cleanup without a snapshot',
      { gate: { metadata: roleGate('added', null) } },
      'later_moderation',
    ],
    ['a close without a snapshot', { close: closeWith({}) }, 'later_moderation'],
    [
      'empty snapshots on both records',
      {
        close: closeWith({ role_quarantine: { snapshot_id: '' } }),
        gate: { metadata: roleGate('added', '') },
      },
      'later_moderation',
    ],
    [
      'a cleanup after a verification',
      {
        gate: {
          metadata: {
            role_gate: { ...(roleGate().role_gate as Row), resolution_action: 'verify' },
          },
        },
      },
      'later_moderation',
    ],
  ])('links the cleanup to the close by snapshot: %s', async (_name, seed, expected) => {
    expect(await reasonFor(await closure(seed))).toBe(expected);
  });

  /** Another case of the member and its close record, as one automatic close leaves them. */
  async function siblingClose(target: Closure, event: Row, row: Row): Promise<void> {
    const otherCase = randomUUID();
    await insert('verification_events', {
      id: otherCase,
      server_id: guildId,
      user_id: target.userId,
      status: 'closed_no_action',
      created_at: at(-90 * 24 * 60 * MINUTE),
      resolved_at: at(1000),
      resolved_by: system,
      ...event,
    });
    await action(target, 2500, {
      verification_event_id: otherCase,
      action_type: 'close_no_action',
      ...row,
    });
  }
  const shared = {
    warning_exception: 'rollout_backlog',
    role_quarantine: { snapshot_id: 'snapshot-1' },
  };
  it.each<[string, Row, Row, string]>([
    ['the same automatic close', {}, {}, 'eligible'],
    [
      'an unrelated close in the same hour under another snapshot',
      {},
      { metadata: { ...shared, role_quarantine: { snapshot_id: 'snapshot-2' } } },
      'later_moderation',
    ],
    [
      'a close without a snapshot',
      {},
      { metadata: { warning_exception: 'rollout_backlog' } },
      'later_moderation',
    ],
    ['a case closed at another time', { resolved_at: at(1500) }, {}, 'later_moderation'],
    ['a case closed by a moderator', { resolved_by: moderator }, {}, 'later_moderation'],
    ['a case with another status', { status: 'verified' }, {}, 'later_moderation'],
    ['a record written by a moderator', {}, { admin_id: moderator }, 'later_moderation'],
    [
      'an ordinary automatic close',
      {},
      { metadata: { reason: 'inactivity', role_quarantine: shared.role_quarantine } },
      'later_moderation',
    ],
  ])(
    'checks a close record on another case of the member: %s',
    async (_name, event, row, expected) => {
      const target = await closure();
      await siblingClose(target, event, { metadata: shared, ...row });
      expect(await reasonFor(target)).toBe(expected);
    }
  );

  it('counts a sibling close when the case close has no snapshot', async () => {
    const unlinked = { metadata: { warning_exception: 'rollout_backlog' } };
    const target = await closure({ gate: null, close: unlinked });
    await siblingClose(target, {}, unlinked);
    expect(await reasonFor(target)).toBe('later_moderation');
  });
});

describe('cohort', () => {
  it.each<[string, Row]>([
    ['a review date', { review_after: at(-MINUTE) }],
    ['a parking time', { parked_at: at(-MINUTE) }],
  ])('keeps a case with %s from before the close', async (_name, event) => {
    expect(await reasonFor(await closure({ event }))).toBe('eligible');
  });

  it.each<[string, Seed]>([
    ['case_changed', { event: { case_revision: 1 } }],
    ['case_changed', { event: { status: 'verified' } }],
    ['case_changed', { event: { resolved_at: null } }],
    ['case_changed', { event: { resolved_by: moderator } }],
    ['case_changed', { close: null }],
    ['case_changed', { close: { admin_id: moderator } }],
    ['case_changed', { close: { metadata: {} } }],
    ['already_requested', { event: { metadata: { staff_review: { malformed: true } } } }],
    ['on_hold', { event: { parked_at: at(MINUTE) } }],
    ['on_hold', { event: { review_after: at(MINUTE) } }],
    ['on_hold', { event: { attention_state: 'parked' } }],
    ['on_hold', { event: { containment_status: 'in_progress' } }],
    ['case_changed', { event: { case_revision: 1, parked_at: at(MINUTE) } }],
  ])('skips as %s: %j', async (reason, seed) => {
    const target = await closure(seed);
    expect(await reasonFor(target)).toBe(reason);
    expect(await markCase(target)).toEqual([{ caseId: target.caseId, state: 'skipped' }]);
  });

  it.each([
    ['pending older', { status: 'pending', created_at: at(-90 * 24 * 60 * MINUTE) }, 'newer_case'],
    ['resolved newer', { status: 'verified', created_at: at(MINUTE) }, 'newer_case'],
    ['resolved older', { status: 'verified', created_at: at(-90 * 24 * 60 * MINUTE) }, 'eligible'],
    [
      'opened before the close',
      { status: 'closed_no_action', created_at: at(-MINUTE) },
      'eligible',
    ],
  ])('checks other cases of the member: %s', async (_name, event, expected) => {
    const target = await closure();
    await insert('verification_events', { server_id: guildId, user_id: target.userId, ...event });
    await action(target, MINUTE * -1, human);
    expect(await reasonFor(target)).toBe(expected);
  });

  it('leaves out other outcomes, ordinary closures, unfinished runs and other servers', async () => {
    const outcomes = ['already_unrestricted', 'departed', 'partial', 'failed', 'unknown'];
    for (const outcome of outcomes) await closure({ dismissal: { outcome } });
    await closure({ dismissal: { warning_exception: null, warned_at: at(-MINUTE) } });
    await closure({ dismissal: { status: 'started', outcome: null, completed_at: null } });
    const foreign = await closure({ guild: otherGuildId });
    expect(await port.selectCohort(guildId)).toEqual({ eligible: [], skipped: [] });
    expect(await markCase(foreign)).toEqual([{ caseId: foreign.caseId, state: 'skipped' }]);
    expect(await readMarker(foreign)).toBeNull();
  });

  it('orders eligible cases by closing time and binds each to its dismissal', async () => {
    const late = await closure({ event: { resolved_at: at(1500) } });
    const early = await closure();
    expect((await port.selectCohort(guildId)).eligible).toEqual([
      { ...chosen(early), userId: early.userId },
      { ...chosen(late), userId: late.userId },
    ]);
  });
});

describe('writes', () => {
  it('changes nothing but the marker through request, repeat and review', async () => {
    const target = await closure();
    const untouched = await closure();
    const before = await snapshot();
    const requested = {
      requested_at: at(10 * MINUTE).toISOString(),
      requested_by: moderator,
      reason: 'rollout_closure_access_restored',
      dismissal_id: target.dismissalId,
    };

    expect(await port.request(guildId, [], moderator, at(0))).toEqual([]);
    expect(await markCase(target)).toEqual([{ caseId: target.caseId, state: 'marked' }]);
    expect(await readMarker(target)).toEqual(requested);
    expect(await snapshot()).toEqual(before);
    expect(await reasonFor(target)).toBe('already_requested');

    expect(await port.request(guildId, [chosen(target)], 'someone-else', at(0))).toEqual([
      { caseId: target.caseId, state: 'skipped' },
    ]);
    expect(await readMarker(target)).toEqual(requested);

    const review = (guild: string, caseId: string, reviewer: string) =>
      port.markReviewed(guild, caseId, reviewer, reviewedAt);
    expect(await review(otherGuildId, target.caseId, moderator)).toBe('not_open');
    expect(await review(guildId, untouched.caseId, moderator)).toBe('not_open');
    expect(await review(guildId, target.caseId, moderator)).toBe('reviewed');
    expect(await review(guildId, target.caseId, 'someone-else')).toBe('not_open');
    expect(await readMarker(target)).toEqual({
      ...requested,
      reviewed_at: reviewedAt.toISOString(),
      reviewed_by: moderator,
    });
    expect(await readMarker(untouched)).toBeNull();
    expect(await snapshot()).toEqual(before);
  });

  it('rechecks eligibility and the exact binding when writing', async () => {
    const stays = await closure();
    const moderated = await closure();
    const { eligible } = await port.selectCohort(guildId);
    expect(eligible).toHaveLength(2);
    await action(moderated, MINUTE, human);
    const results = await port.request(guildId, eligible, moderator, at(0));
    expect(new Map(results.map((item) => [item.caseId, item.state]))).toEqual(
      new Map([
        [stays.caseId, 'marked'],
        [moderated.caseId, 'skipped'],
      ])
    );
    const other = await closure();
    for (const wrong of [
      chosen(other, 1),
      { ...chosen(other), dismissalId: stays.dismissalId },
      { ...chosen(other), userId: stays.userId },
    ])
      expect(await port.request(guildId, [wrong], moderator, at(0))).toEqual([
        { caseId: other.caseId, state: 'skipped' },
      ]);
  });

  it.each([
    ['reopened', "status = 'pending', resolved_at = null, resolved_by = null"],
    ['reopened and verified', "status = 'verified', resolved_by = '900000000000000003'"],
    ['reopened and closed by a moderator', "resolved_by = '900000000000000003'"],
    ['left without a closing time', 'resolved_at = null'],
  ])('does not review or list a case that was %s', async (_name, change) => {
    const target = await closure();
    await markCase(target);
    await pool.query(`update verification_events set ${change} where id = $1`, [target.caseId]);
    expect(await port.markReviewed(guildId, target.caseId, moderator, reviewedAt)).toBe('not_open');
    expect(await port.listOpen(guildId)).toEqual([]);
  });

  it('lists open markers for this server with replies ahead of evidence and quiet cases', async () => {
    const activity = (kind: string) => ({
      event: { metadata: { review_activity: { kind, at: at(-MINUTE).toISOString() } } },
    });
    const quiet = await closure();
    const evidence = await closure(activity('evidence'));
    const reply = await closure(activity('reply'));
    const foreign = await closure({ guild: otherGuildId });
    for (const target of [quiet, evidence, reply]) await markCase(target);
    await markCase(foreign, otherGuildId);
    const common = {
      requestedAt: at(10 * MINUTE).toISOString(),
      reason: 'rollout_closure_access_restored',
      closedAt: at(1000).toISOString(),
    };
    const priorActivityAt = at(-MINUTE).toISOString();
    expect(await port.listOpen(guildId)).toEqual([
      {
        ...common,
        caseId: reply.caseId,
        userId: reply.userId,
        priorActivity: 'reply',
        priorActivityAt,
      },
      {
        ...common,
        caseId: evidence.caseId,
        userId: evidence.userId,
        priorActivity: 'evidence',
        priorActivityAt,
      },
      {
        ...common,
        caseId: quiet.caseId,
        userId: quiet.userId,
        priorActivity: null,
        priorActivityAt: null,
      },
    ]);
    await port.markReviewed(guildId, reply.caseId, moderator, reviewedAt);
    expect(await port.listOpen(guildId)).toHaveLength(2);
  });
});

it('confirms through the durable delegation store, replays one key and finds nothing on a new one', async () => {
  const target = await closure();
  const held = await closure({ event: { parked_at: at(MINUTE) } });
  const allowed = async () => ({ kind: 'allowed' as const });
  const access = {
    authorizeWorkflowId: allowed,
    authorizeWorkflow: allowed,
    authorizeRead: allowed,
  } as unknown as DelegatedAccess;
  const store = createDelegationStore(createWebDelegationDatabase(), { enabled: () => true });
  const scopes = ['drasil:read', 'drasil:moderate'] as const;
  const client = { userId: moderator, clientId: 'staff-review-test' };
  const grant = await store.createConnection({
    ...client,
    scopes,
    selection: { mode: 'all_eligible' },
  });
  const principal = {
    ...client,
    scopes,
    connectionId: grant.connectionId,
    grantVersion: grant.version,
  };
  const unused = { resolve: vi.fn() };
  const service = createDelegatedActionService({
    store,
    access,
    resolver: createHumanIntentResolver({
      cases: unused,
      reports: unused,
      setup: unused,
      containment: unused,
      staffReview: createStaffReviewIntentResolver(port),
    }),
    direct: createDelegatedDirectExecutor({ staffReviewPort: port } as never),
  });
  const submit = (idempotencyKey: string) =>
    service.submit(principal, {
      workflowId: 'request_staff_review',
      guildId,
      idempotencyKey,
      input: { cohort: 'rollout_closures_access_restored' },
    });
  const confirm = (confirmationId?: string) =>
    service.confirm(principal, confirmationId!, 'client_confirmation');
  const before = await snapshot();

  const stale = await submit('stale');
  await pool.query('update verification_events set parked_at = null where id = $1', [held.caseId]);
  expect(await confirm(stale.confirmationId)).toEqual({ state: 'denied', code: 'stale_state' });
  await pool.query('update verification_events set parked_at = $2 where id = $1', [
    held.caseId,
    at(MINUTE),
  ]);
  expect(await readMarker(target)).toBeNull();

  const prepared = await submit('first');
  const done = await confirm(prepared.confirmationId);
  expect(done).toMatchObject({
    state: 'completed',
    outcome: {
      items: [
        { itemId: target.caseId, state: 'completed', status: 'marked' },
        { itemId: held.caseId, state: 'denied', status: 'on_hold' },
      ],
    },
  });
  const marker = await readMarker(target);
  expect(marker).toMatchObject({ requested_by: moderator, dismissal_id: target.dismissalId });
  expect((await submit('first')).executionId).toBe(done.executionId);

  const second = await confirm((await submit('second')).confirmationId);
  expect(second).toMatchObject({ state: 'completed' });
  expect(second.outcome?.items?.map((item) => item.status).sort()).toEqual([
    'already_requested',
    'on_hold',
  ]);
  expect(await readMarker(target)).toEqual(marker);
  expect(await snapshot()).toEqual(before);
});
