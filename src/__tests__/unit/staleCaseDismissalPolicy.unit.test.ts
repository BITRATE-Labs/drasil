import type { PendingCaseActivityFacts } from '../../repositories/CaseAutoDismissalRepository';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  type VerificationEvent,
} from '../../repositories/types';
import {
  evaluateCase,
  lastActivityAt,
  planStaleCases,
  readPolicyEpoch,
  ROLLOUT_BACKLOG_EPOCH_WINDOW_MS,
  ROLLOUT_BACKLOG_EXPIRES_AT,
  ROLLOUT_BACKLOG_OVERDUE_BY,
  staffActivityPatch,
  type StaleCasePolicyEpoch,
} from '../../services/staleCaseDismissal/policy';
import { buildPendingCase } from './caseReviewReminderServiceTestHarness';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const created = new Date('2026-10-01T00:00:00.000Z');
const at = (days: number, ms = 0): Date => new Date(created.getTime() + days * DAY + ms);
const epoch: StaleCasePolicyEpoch = {
  enabled: true,
  inactivityDays: 30,
  since: new Date('2026-01-01T00:00:00.000Z'),
};
const facts = (overrides: Partial<PendingCaseActivityFacts> = {}): PendingCaseActivityFacts => ({
  latestHumanActionAt: null,
  latestDetectionAt: null,
  activeActionRequest: false,
  activeMessageDeletion: false,
  pendingChallenge: false,
  compromisedSnapshot: false,
  attemptInFlight: false,
  latestAttemptActivityAt: null,
  ...overrides,
});
const pending = (
  metadata: Record<string, unknown> | null = null,
  overrides: Partial<VerificationEvent> = {}
): VerificationEvent => ({
  ...buildPendingCase(created, metadata as VerificationEvent['metadata'], overrides),
  case_kind: CaseKind.STANDARD,
  containment_status: CaseContainmentStatus.NOT_APPLICABLE,
  created_at: created,
  ...overrides,
});
const warned = (warnedAt: Date, activityAt = created): Record<string, unknown> => ({
  stale_dismissal: { warned_at: warnedAt.toISOString(), activity_at: activityAt.toISOString() },
});

describe('last meaningful activity', () => {
  it('starts at case creation', () => {
    expect(lastActivityAt(pending(), facts())).toEqual(created);
  });

  it.each([
    ['linked detection', {}, { latestDetectionAt: at(5) }],
    ['member reply', { review_activity: { kind: 'reply', at: at(5).toISOString() } }, {}],
    ['new evidence', { review_activity: { kind: 'evidence', at: at(5).toISOString() } }, {}],
    [
      'first support-thread reply',
      { support_thread_reminder: { reminderCount: 1, userRespondedAt: at(5).toISOString() } },
      {},
    ],
    ['moderator action', {}, { latestHumanActionAt: at(5) }],
    ['moderator thread message', { staff_activity_at: at(5).toISOString() }, {}],
  ])('resets on %s', (_label, metadata, overrides) => {
    expect(lastActivityAt(pending(metadata), facts(overrides))).toEqual(at(5));
  });

  it('counts a committed review date as activity', () => {
    expect(lastActivityAt(pending(null, { review_after: at(9) }), facts())).toEqual(at(9));
  });

  it('ignores reminders, housekeeping writes and its own warning stamps', () => {
    const event = pending(
      {
        support_thread_reminder: { reminderCount: 3, lastReminderAt: at(20).toISOString() },
        stale_dismissal: { warned_at: at(25).toISOString(), activity_at: created.toISOString() },
        review_activity: null,
      },
      { updated_at: at(28) }
    );
    expect(lastActivityAt(event, facts())).toEqual(created);
  });
});

describe('staff thread activity stamp', () => {
  it('stamps the first staff message', () => {
    expect(staffActivityPatch(null, at(1))).toEqual({ staff_activity_at: at(1).toISOString() });
  });

  it('skips messages within an hour of the previous stamp and stamps after it', () => {
    const metadata = { staff_activity_at: at(1).toISOString() };
    expect(staffActivityPatch(metadata, at(1, 60 * 60 * 1000 - 1))).toBeNull();
    expect(staffActivityPatch(metadata, at(1, 60 * 60 * 1000))).toEqual({
      staff_activity_at: at(1, 60 * 60 * 1000).toISOString(),
    });
  });
});

describe('timing boundaries', () => {
  it('needs a warning exactly at due minus seven days, not one millisecond earlier', () => {
    expect(evaluateCase(pending(), facts(), epoch, at(23, -1)).kind).toBe('idle');
    expect(evaluateCase(pending(), facts(), epoch, at(23)).kind).toBe('needs_warning');
  });

  it('dismisses exactly when both the warning period and the inactivity period elapse', () => {
    const event = pending(warned(at(23)));
    expect(evaluateCase(event, facts(), epoch, at(30, -1)).kind).toBe('warned');
    expect(evaluateCase(event, facts(), epoch, at(30)).kind).toBe('dismissible');
  });

  it('waits a full seven days after a late warning even when long overdue', () => {
    const event = pending(warned(at(90)));
    expect(evaluateCase(event, facts(), epoch, at(97, -1)).kind).toBe('warned');
    expect(evaluateCase(event, facts(), epoch, at(97)).kind).toBe('dismissible');
  });

  it('warns rather than dismisses a case idle for 90 days at the first run', () => {
    const { epoch: firstRun } = readPolicyEpoch({}, { enabled: true, inactivityDays: 30 }, at(90));
    expect(evaluateCase(pending(), facts(), firstRun, at(90)).kind).toBe('needs_warning');
  });

  it('voids a warning when activity happens after it', () => {
    const event = pending(warned(at(23)));
    expect(evaluateCase(event, facts({ latestHumanActionAt: at(26) }), epoch, at(31)).kind).toBe(
      'idle'
    );
  });
});

describe('policy epoch', () => {
  const policy = { enabled: true, inactivityDays: 30 };

  it('stamps the first observed policy and keeps an unchanged one', () => {
    const first = readPolicyEpoch({}, policy, at(1));
    expect(first.stamp).toEqual({
      case_auto_dismiss_policy_seen: 'true:30',
      case_auto_dismiss_policy_since: at(1).toISOString(),
    });
    expect(readPolicyEpoch({ ...first.stamp }, policy, at(2))).toEqual({
      epoch: { ...policy, since: at(1) },
      stamp: null,
    });
  });

  it.each([
    ['re-enabled', 'false:30', policy],
    ['changed day count', 'true:30', { enabled: true, inactivityDays: 45 }],
  ])('requires a fresh warning when the policy is %s', (_label, seen, next) => {
    const settings = {
      case_auto_dismiss_policy_seen: seen,
      case_auto_dismiss_policy_since: at(0).toISOString(),
    };
    const { epoch: changed } = readPolicyEpoch(settings, next, at(40));
    expect(changed.since).toEqual(at(40));
    expect(evaluateCase(pending(warned(at(23))), facts(), changed, at(40)).kind).toBe(
      'needs_warning'
    );
  });
});

describe('exclusions', () => {
  const dueCase = (overrides: Partial<VerificationEvent> = {}, metadata = {}): VerificationEvent =>
    pending({ ...warned(at(23)), ...metadata }, overrides);

  it.each<[string, Partial<VerificationEvent>, Record<string, unknown>]>([
    ['account quarantine', { case_kind: CaseKind.COMPROMISED_ACCOUNT }, {}],
    ['containment in progress', { containment_status: CaseContainmentStatus.IN_PROGRESS }, {}],
    ['parked case', { attention_state: CaseAttentionState.PARKED }, {}],
    ['future review date', { review_after: at(40) }, {}],
    ['in-flight terminal claim', { quarantine_attempt_id: 'terminal:1' }, {}],
    ['trap-check hold', {}, { trap_check_hold: { effect: 'held' } }],
    ['active moderation operation', {}, { active_moderation_operation: { id: 'op' } }],
    ['report ban enforcement', {}, { report_ban_enforcement_operation_id: 'op' }],
  ])('excludes a %s', (_label, overrides, metadata) => {
    expect(evaluateCase(dueCase(overrides, metadata), facts(), epoch, at(31)).kind).toBe('blocked');
  });

  it.each<[string, Partial<PendingCaseActivityFacts>]>([
    ['queued moderation request', { activeActionRequest: true }],
    ['unfinished message deletion', { activeMessageDeletion: true }],
    ['pending security check', { pendingChallenge: true }],
    ['compromised-account snapshot', { compromisedSnapshot: true }],
    ['started attempt', { attemptInFlight: true }],
    ['attempt for this epoch', { latestAttemptActivityAt: created }],
  ])('excludes a case with a %s', (_label, overrides) => {
    expect(evaluateCase(dueCase(), facts(overrides), epoch, at(31)).kind).toBe('blocked');
  });

  it('allows a new epoch after an earlier attempt', () => {
    const event = pending(warned(at(40), at(10)), { review_after: at(10) });
    expect(
      evaluateCase(event, facts({ latestAttemptActivityAt: created }), epoch, at(47)).kind
    ).toBe('dismissible');
  });
});

describe('member planning', () => {
  it('closes a member only when every pending case is dismissible', () => {
    const older = pending(warned(at(23)), { id: 'older' });
    const newer = pending(warned(at(23), at(2)), { id: 'newer', created_at: at(2) });
    const all = new Map([
      ['older', facts()],
      ['newer', facts()],
    ]);
    expect(planStaleCases([older, newer], all, epoch, at(31)).dismissible).toEqual([]);
    expect(planStaleCases([older, newer], all, epoch, at(32)).dismissible).toEqual([
      expect.objectContaining({
        userId: 'user-1',
        cases: [
          expect.objectContaining({ event: expect.objectContaining({ id: 'newer' }) }),
          expect.objectContaining({ event: expect.objectContaining({ id: 'older' }) }),
        ],
      }),
    ]);
  });

  it('neither warns nor closes a member with an excluded case', () => {
    const open = pending(null, { id: 'open' });
    const parked = pending(null, { id: 'parked', attention_state: CaseAttentionState.PARKED });
    const all = new Map([
      ['open', facts()],
      ['parked', facts()],
    ]);
    expect(planStaleCases([open, parked], all, epoch, at(40))).toEqual({
      warnings: [],
      dismissible: [],
    });
  });

  it('shows the closing date of the slowest case for each warned case', () => {
    const older = pending(null, { id: 'older' });
    const newer = pending(null, { id: 'newer', created_at: at(3) });
    const plan = planStaleCases(
      [older, newer],
      new Map([
        ['older', facts()],
        ['newer', facts()],
      ]),
      epoch,
      at(27)
    );
    expect(plan.warnings.map((warning) => [warning.event.id, warning.closesAt])).toEqual([
      ['newer', at(34)],
      ['older', at(34)],
    ]);
  });
});

describe('rollout backlog exception', () => {
  const rollout = ROLLOUT_BACKLOG_OVERDUE_BY;
  const after = (ms: number): Date => new Date(rollout.getTime() + ms);
  const backlogEpoch: StaleCasePolicyEpoch = {
    enabled: true,
    inactivityDays: 30,
    since: after(5 * 60 * 1000),
  };
  /** A case whose 30-day inactivity period ended `offsetMs` relative to the rollout. */
  const startedAt = (offsetMs = 0): Date => new Date(rollout.getTime() - 30 * DAY + offsetMs);
  const overdue = (
    offsetMs = 0,
    metadata: Record<string, unknown> | null = null,
    overrides: Partial<VerificationEvent> = {}
  ): VerificationEvent => pending(metadata, { created_at: startedAt(offsetMs), ...overrides });
  const backlog = { kind: 'dismissible', warningException: 'rollout_backlog' };

  it('closes an unwarned backlog case without inventing a warning time', () => {
    expect(evaluateCase(overdue(-DAY), facts(), backlogEpoch, after(DAY))).toEqual({
      ...backlog,
      lastActivityAt: startedAt(-DAY),
      warnedAt: null,
    });
  });

  it('closes a backlog case inside its warning period and keeps the real warning time', () => {
    const event = overdue(-DAY, warned(after(DAY), startedAt(-DAY)));
    expect(evaluateCase(event, facts(), backlogEpoch, after(2 * DAY))).toEqual({
      ...backlog,
      lastActivityAt: startedAt(-DAY),
      warnedAt: after(DAY),
    });
  });

  it('records no exception once a backlog case has had its full warning period', () => {
    const early = { ...backlogEpoch, since: after(-HOUR) };
    const event = overdue(-DAY, warned(after(-HOUR), startedAt(-DAY)));
    expect(evaluateCase(event, facts(), early, after(7 * DAY - HOUR))).toMatchObject({
      kind: 'dismissible',
      warningException: null,
    });
  });

  it('includes a case due exactly at the rollout and warns one due a millisecond later', () => {
    expect(evaluateCase(overdue(0), facts(), backlogEpoch, after(DAY))).toMatchObject(backlog);
    expect(evaluateCase(overdue(1), facts(), backlogEpoch, after(DAY)).kind).toBe('needs_warning');
    expect(
      evaluateCase(overdue(1, warned(after(HOUR), startedAt(1))), facts(), backlogEpoch, after(DAY))
        .kind
    ).toBe('warned');
  });

  it('uses the server threshold to decide what was overdue', () => {
    const sixtyDays = { ...backlogEpoch, inactivityDays: 60 };
    expect(evaluateCase(overdue(-DAY), facts(), sixtyDays, after(DAY)).kind).toBe('idle');
    expect(evaluateCase(overdue(-31 * DAY), facts(), sixtyDays, after(DAY)).kind).toBe(
      'dismissible'
    );
  });

  it('expires: the last millisecond still closes, the expiry instant warns again', () => {
    const lastMoment = new Date(ROLLOUT_BACKLOG_EXPIRES_AT.getTime() - 1);
    expect(evaluateCase(overdue(-DAY), facts(), backlogEpoch, lastMoment)).toMatchObject(backlog);
    expect(
      evaluateCase(overdue(-DAY), facts(), backlogEpoch, ROLLOUT_BACKLOG_EXPIRES_AT).kind
    ).toBe('needs_warning');
  });

  it.each([
    ['at the late edge of the rollout window', ROLLOUT_BACKLOG_EPOCH_WINDOW_MS, 'dismissible'],
    ['after the rollout window', ROLLOUT_BACKLOG_EPOCH_WINDOW_MS + 1, 'needs_warning'],
    ['at the early edge of the rollout window', -ROLLOUT_BACKLOG_EPOCH_WINDOW_MS, 'dismissible'],
    ['before the rollout window', -ROLLOUT_BACKLOG_EPOCH_WINDOW_MS - 1, 'needs_warning'],
  ])('checks a policy first observed %s', (_label, offset, kind) => {
    const observed = { ...backlogEpoch, since: after(offset) };
    expect(evaluateCase(overdue(-DAY), facts(), observed, after(DAY)).kind).toBe(kind);
  });

  it.each([
    ['re-enabled', 'false:30', { enabled: true, inactivityDays: 30 }],
    ['given a new day count', 'true:30', { enabled: true, inactivityDays: 14 }],
  ])('warns instead when the policy was %s after the rollout', (_label, seen, next) => {
    const settings = {
      case_auto_dismiss_policy_seen: seen,
      case_auto_dismiss_policy_since: backlogEpoch.since.toISOString(),
    };
    const { epoch: changed } = readPolicyEpoch(settings, next, after(2 * HOUR));
    expect(evaluateCase(overdue(-DAY), facts(), changed, after(DAY)).kind).toBe('needs_warning');
  });

  it.each<[string, Partial<PendingCaseActivityFacts>, Record<string, unknown>]>([
    ['a moderator action', { latestHumanActionAt: after(HOUR) }, {}],
    ['a new detection', { latestDetectionAt: after(HOUR) }, {}],
    ['a member reply', {}, { review_activity: { kind: 'reply', at: after(HOUR).toISOString() } }],
    ['a moderator thread message', {}, { staff_activity_at: after(HOUR).toISOString() }],
  ])('drops a case from the backlog after %s', (_label, overrides, metadata) => {
    expect(
      evaluateCase(overdue(-DAY, metadata), facts(overrides), backlogEpoch, after(DAY)).kind
    ).toBe('idle');
  });

  it.each<[string, Partial<VerificationEvent>, Record<string, unknown>]>([
    ['account quarantine', { case_kind: CaseKind.COMPROMISED_ACCOUNT }, {}],
    ['containment in progress', { containment_status: CaseContainmentStatus.IN_PROGRESS }, {}],
    ['parked case', { attention_state: CaseAttentionState.PARKED }, {}],
    ['future review date', { review_after: after(3 * DAY) }, {}],
    ['trap-check hold', {}, { trap_check_hold: { effect: 'held' } }],
    ['active moderation operation', {}, { active_moderation_operation: { id: 'op' } }],
  ])('still excludes a backlog %s', (_label, overrides, metadata) => {
    expect(
      evaluateCase(overdue(-DAY, metadata, overrides), facts(), backlogEpoch, after(DAY)).kind
    ).toBe('blocked');
  });

  it.each<[string, Partial<PendingCaseActivityFacts>]>([
    ['queued moderation request', { activeActionRequest: true }],
    ['pending security check', { pendingChallenge: true }],
    ['compromised-account snapshot', { compromisedSnapshot: true }],
    ['started attempt', { attemptInFlight: true }],
    ['earlier attempt for this activity', { latestAttemptActivityAt: startedAt(-DAY) }],
  ])('still excludes a backlog case with a %s', (_label, overrides) => {
    expect(evaluateCase(overdue(-DAY), facts(overrides), backlogEpoch, after(DAY)).kind).toBe(
      'blocked'
    );
  });

  it('keeps a member open while one of their cases is outside the backlog', () => {
    const old = overdue(-DAY, null, { id: 'old' });
    const recent = pending(null, { id: 'recent', created_at: after(-DAY) });
    const all = new Map([
      ['old', facts()],
      ['recent', facts()],
    ]);
    expect(planStaleCases([old, recent], all, backlogEpoch, after(DAY)).dismissible).toEqual([]);
    expect(planStaleCases([old], all, backlogEpoch, after(DAY)).dismissible).toHaveLength(1);
  });
});
