import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { getCaseReviewReminderSettings } from '../../utils/caseReviewReminderSettings';
import { pendingCaseReviews } from '../../utils/caseReviewQueue';
import { reviewInstruction, reviewOptionDescription } from '../../utils/caseReviewPresentation';
import {
  buildPendingCase,
  buildService,
  buildServer,
  setupCaseReminders,
} from './caseReviewReminderServiceTestHarness';

describe('CaseReviewReminderService (unit)', () => {
  setupCaseReminders();

  it('surfaces fresh trap restriction, delivery and staff alert failures before replies', async () => {
    const now = new Date('2026-06-03T12:00:00Z');
    const recent = new Date(now.getTime() - 60_000);
    const hold = { effect: 'held', decision: 'staff', reason: 'private diagnostic' };
    const failed = { effect: 'delivery_failed', challenge_id: 'check', generation: 1 };
    const pendingCases = [
      buildPendingCase(
        recent,
        { review_activity: { kind: 'reply', at: recent.toISOString() } },
        { id: 'a', user_id: 'reply' }
      ),
      buildPendingCase(
        recent,
        { trap_check_hold: { ...hold, reason: 'trap_compensation_failed' } },
        { id: 'b', user_id: 'restriction' }
      ),
      buildPendingCase(recent, { trap_check: failed }, { id: 'c', user_id: 'delivery' }),
      buildPendingCase(
        recent,
        { trap_check_hold: { ...hold, staff_notice: 'failed' } },
        { id: 'd', user_id: 'alert' }
      ),
      buildPendingCase(
        recent,
        { trap_check: { effect: 'delivered' } },
        { id: 'e', user_id: 'waiting' }
      ),
      buildPendingCase(recent, { trap_check_hold: hold }, { id: 'f', user_id: 'staff' }),
      buildPendingCase(
        recent,
        { trap_check: failed },
        { id: 'g', status: VerificationStatus.VERIFIED }
      ),
      { ...buildPendingCase(recent, { trap_check_hold: hold }), resolved_at: now },
    ];
    const adminSend = jest.fn();
    const { service, client } = buildService({ server: buildServer({}), pendingCases, adminSend });

    await service.runOnce(now);

    expect(adminSend).toHaveBeenCalledTimes(1);
    const content = adminSend.mock.calls[0][0].content;
    expect(content).toContain('5 need review · 1 waiting');
    expect(content).toContain('<@restriction> · Restriction unconfirmed');
    expect(content).toContain('<@delivery> · Security check delivery failed');
    expect(content).toContain('<@alert> · Trap-role check needs staff · Staff alert failed');
    expect(content).not.toMatch(
      /private diagnostic|Case thread failed|Notification failed|<@reply>/
    );
    expect(content.match(/https:\/\//g)).toHaveLength(3);
    expect(client.channels.fetch).not.toHaveBeenCalled();

    const queue = pendingCaseReviews(
      'guild-1',
      pendingCases,
      getCaseReviewReminderSettings(),
      now.getTime()
    );
    expect(queue.actionable.map(({ item }) => item.id)).toEqual(['b', 'c', 'd', 'a', 'f']);
    expect(reviewInstruction(queue.actionable[0])).toMatch(/access now.*restriction/i);
    expect(reviewInstruction(queue.actionable[1])).toMatch(/delivery status.*review the case/i);
    expect(reviewInstruction(queue.actionable[4])).toMatch(/evidence.*access/i);
    expect(reviewOptionDescription(queue.actionable[1], new Map())).toBe(
      'Security check delivery failed'
    );
  });

  it('keeps a failed staff alert actionable when an undelivered replacement is cancelled', () => {
    const now = new Date();
    const metadata = {
      trap_check_hold: { decision: 'staff', effect: 'held', staff_notice: 'failed' },
    };
    const check = {
      id: 'replacement',
      generation: 2,
      request_source: CaptchaChallengeRequestSource.MODERATOR,
      pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      status: CaptchaChallengeStatus.CANCELLED,
      delivered_at: null,
      delivery_error_code: null,
    };
    const queue = pendingCaseReviews(
      'guild-1',
      [
        { ...buildPendingCase(now, metadata, { id: 'cancelled' }), captcha_challenges: check },
        {
          ...buildPendingCase(now, metadata, { id: 'delivered' }),
          captcha_challenges: { ...check, delivered_at: now },
        },
        {
          ...buildPendingCase(now, metadata, { id: 'bypassed' }),
          captcha_challenges: { ...check, status: CaptchaChallengeStatus.BYPASSED },
        },
      ],
      getCaseReviewReminderSettings(),
      now.getTime()
    );

    expect(queue.actionable.map(({ item }) => item.id)).toEqual(['cancelled']);
    expect(reviewOptionDescription(queue.actionable[0], new Map())).toContain('Staff alert failed');
    expect(queue.waiting).toHaveLength(2);
  });

  it.each([CaptchaChallengeStatus.FAILED, CaptchaChallengeStatus.EXPIRED])(
    'sends a delivered %s trap check to staff even before the assigned deadline',
    (status) => {
      const now = new Date();
      const check = {
        id: 'check',
        generation: 1,
        status,
        request_source: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
        pass_effect: CaptchaChallengePassEffect.VERIFY_TRAP_ONLY,
        delivered_at: now,
        delivery_error_code: null,
      };
      const event = buildPendingCase(
        now,
        { trap_check: { effect: 'delivered' } },
        { review_after: new Date(now.getTime() + 3600000) }
      );
      const queue = pendingCaseReviews(
        'guild-1',
        [
          { ...event, captcha_challenges: check },
          {
            ...event,
            id: 'waiting',
            captcha_challenges: { ...check, status: CaptchaChallengeStatus.PENDING },
          },
        ],
        getCaseReviewReminderSettings(),
        now.getTime()
      );
      expect(queue.actionable).toHaveLength(1);
      expect(reviewOptionDescription(queue.actionable[0], new Map())).toContain(status);
      expect(reviewInstruction(queue.actionable[0])).toMatch(/review.*access/i);
      expect(queue.waiting.map(({ item }) => item.id)).toEqual(['waiting']);
    }
  );

  it('uses the current check after a retry, repair, cancellation or held pass', () => {
    const now = new Date();
    const failed = { effect: 'delivery_failed', challenge_id: 'check', generation: 1 };
    const hold = { effect: 'held', decision: 'staff', staff_notice: 'failed' };
    const delivered: NonNullable<VerificationEvent['captcha_challenges']> = {
      id: 'check',
      generation: 2,
      status: CaptchaChallengeStatus.PENDING,
      request_source: CaptchaChallengeRequestSource.MODERATOR,
      pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      delivered_at: now,
      delivery_error_code: null,
    };
    const automatic = {
      ...delivered,
      request_source: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
      generation: 1,
    };
    const check = (
      id: string,
      metadata: VerificationEvent['metadata'],
      current: typeof delivered
    ) => ({
      ...buildPendingCase(now, metadata, { id }),
      captcha_challenges: current,
    });

    const queue = pendingCaseReviews(
      'guild-1',
      [
        check('replaced', { trap_check: failed }, delivered),
        check('repaired', { trap_check: failed }, automatic),
        check('recorded', { trap_check: failed }, { ...automatic, delivered_at: null }),
        check('retrying', { trap_check: failed }, { ...delivered, delivered_at: null }),
        check('alert-replaced', { trap_check_hold: hold }, delivered),
        check(
          'cancelled',
          { trap_check: failed },
          { ...automatic, status: CaptchaChallengeStatus.CANCELLED }
        ),
        check('manual', {}, { ...delivered, delivered_at: null, delivery_error_code: 'failed' }),
        check(
          'retry-failed',
          { trap_check: { effect: 'delivered' } },
          { ...delivered, delivered_at: null, delivery_error_code: 'failed' }
        ),
        check('pending', { trap_check: { effect: 'delivered' } }, automatic),
        check(
          'stale',
          { trap_check_hold: { ...hold, challenge_id: 'check', generation: 1 } },
          delivered
        ),
        check(
          'held',
          {
            trap_check_hold: {
              ...hold,
              challenge_id: 'check',
              generation: 1,
              reason: 'trap_compensation_failed',
            },
          },
          { ...automatic, status: CaptchaChallengeStatus.PASSED }
        ),
        check(
          'staff-pass',
          { trap_check: { effect: 'delivered' } },
          { ...automatic, status: CaptchaChallengeStatus.PASSED }
        ),
      ],
      getCaseReviewReminderSettings(),
      now.getTime()
    );

    expect(queue.actionable.map(({ item }) => item.id)).toEqual([
      'held',
      'recorded',
      'retry-failed',
      'staff-pass',
    ]);
    expect(reviewInstruction(queue.actionable[0])).toMatch(/access now/);
    expect(reviewInstruction(queue.actionable[1])).toMatch(/delivery status.*review the case/i);
    expect(reviewInstruction(queue.actionable[2])).toMatch(/delivery status.*review the case/i);
    expect(reviewInstruction(queue.actionable[3])).toMatch(/evidence.*access/i);
    expect(queue.waiting).toHaveLength(8);
  });
});
