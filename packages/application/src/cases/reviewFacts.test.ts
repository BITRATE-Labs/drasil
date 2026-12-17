import { readCaseReview, type CaseReviewSnapshot } from './reviewFacts';
import { getCaseReviewReminderSettings } from './reviewSettings';
import { selectCaseReviews } from './reviewPriority';

const now = Date.parse('2026-12-15T18:00:00Z');
const hour = 3_600_000;
const settings = getCaseReviewReminderSettings({
  case_review_reminder_stale_hours: 4,
  case_review_very_stale_days: 2,
});

function review(overrides: Partial<CaseReviewSnapshot>): ReturnType<typeof readCaseReview> {
  const snapshot: CaseReviewSnapshot = {
    id: 'case',
    metadata: {},
    created_at: new Date(now - 2 * hour),
    updated_at: new Date(now - hour),
    ...overrides,
  };
  return readCaseReview(snapshot, settings, now);
}

it('keeps protection failures ahead of fresh evidence and a scheduled review', () => {
  const { facts } = review({
    review_after: new Date(now + hour),
    metadata: {
      action_failures: [
        null,
        { action: 'case_role', message: 'denied', at: new Date(now).toISOString() },
      ],
      review_activity: { kind: 'evidence', at: new Date(now - hour).toISOString() },
    },
  });
  expect(facts.activity).toBe('evidence');
  expect(selectCaseReviews([facts], now).actionable[0].reason).toBe('protection');
});

it('preserves an unanswered reply deadline after a later unrelated update until explicitly acknowledged', () => {
  const oldReply = new Date(now - 5 * hour).toISOString();
  const metadata = { support_thread_reminder: { userRespondedAt: oldReply } };
  const created_at = new Date(now - 8 * hour);
  const first = review({ created_at, metadata });
  expect(first.facts.activity).toBeUndefined();
  expect(first.facts.dueAt).toBe(now - hour);
  const acknowledged = review({ created_at, metadata: { ...metadata, review_activity: null } });
  expect(acknowledged.facts.dueAt).toBe(now + 3 * hour);
});

it('ages a restriction from case creation even with a recent update, except after departure', () => {
  const created_at = new Date(now - 49 * hour);
  expect(review({ created_at }).facts).toMatchObject({ olderRestriction: true, dueAt: now - hour });
  const left = review({ created_at, metadata: { membership_state: 'left_or_removed' } });
  expect(left.departed).toBe(true);
  expect(left.facts).toMatchObject({ olderRestriction: false, dueAt: now + 3 * hour });
});

it('checks the current challenge generation before suppressing a previously reviewed trap failure', () => {
  const captcha_challenges: CaseReviewSnapshot['captcha_challenges'] = {
    id: 'check',
    generation: 2,
    request_source: 'automatic_trap_role',
    status: 'expired',
    delivered_at: new Date(now - hour),
    delivery_error_code: null,
    pass_effect: 'evidence_only',
  };
  const previous = { trap_review_history: [{ challenge_id: 'check', generation: 1 }] };
  expect(review({ captcha_challenges, metadata: previous }).facts.failure).toBe('check_expired');
  const current = { trap_review_history: [{ challenge_id: 'check', generation: 2 }] };
  expect(review({ captcha_challenges, metadata: current }).facts.failure).toBeUndefined();
});
