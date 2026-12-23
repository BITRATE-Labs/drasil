import {
  CASE_AUTO_DISMISS_DEFAULT_INACTIVITY_DAYS,
  CASE_AUTO_DISMISS_MAX_INACTIVITY_DAYS,
  CASE_AUTO_DISMISS_MIN_INACTIVITY_DAYS,
  CASE_AUTO_DISMISS_WARNING_LEAD_DAYS,
} from '@drasil/application';
import {
  CASE_AUTO_DISMISS_WARNING_DAYS,
  DEFAULT_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
  MAX_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
  MIN_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
  getCaseAutoDismissSettings,
  getCaseReviewReminderSettings,
} from '../../utils/caseReviewReminderSettings';

describe('caseReviewReminderSettings (unit)', () => {
  it('defaults reminders on with conservative intervals', () => {
    expect(getCaseReviewReminderSettings({})).toEqual({
      enabled: true,
      staleHours: 24,
      repeatHours: 24,
      veryStaleDays: 3,
    });
  });

  it('requires typed Discord settings and ignores unknown keys at runtime', () => {
    // @ts-expect-error Misspelled reminder keys must fail type checking for Discord callers.
    const settings = getCaseReviewReminderSettings({ case_review_reminder_stale_hour: 4 });
    expect(settings.staleHours).toBe(24);
  });

  it('coerces configured hours and days into safe bounds', () => {
    expect(
      getCaseReviewReminderSettings({
        case_review_reminders_enabled: false,
        case_review_reminder_stale_hours: 0,
        case_review_reminder_repeat_hours: 999,
        case_review_very_stale_days: 999,
      })
    ).toEqual({
      enabled: false,
      staleHours: 1,
      repeatHours: 168,
      veryStaleDays: 30,
    });
  });

  describe('automatic closing of inactive cases', () => {
    it('defaults to enabled after 30 days', () => {
      expect(getCaseAutoDismissSettings({})).toEqual({ enabled: true, inactivityDays: 30 });
    });

    it('stays off only when explicitly disabled', () => {
      expect(getCaseAutoDismissSettings({ case_auto_dismiss_enabled: false }).enabled).toBe(false);
      expect(getCaseAutoDismissSettings({ case_auto_dismiss_enabled: true }).enabled).toBe(true);
    });

    it.each([
      [1, 14],
      [14, 14],
      [45, 45],
      [365, 365],
      [1000, 365],
    ])('clamps %s days to %s', (days, expected) => {
      expect(
        getCaseAutoDismissSettings({ case_auto_dismiss_inactivity_days: days }).inactivityDays
      ).toBe(expected);
    });

    it('falls back to the default for non-integer days', () => {
      for (const days of [20.5, Number.NaN, '20'] as unknown as number[]) {
        expect(
          getCaseAutoDismissSettings({ case_auto_dismiss_inactivity_days: days }).inactivityDays
        ).toBe(30);
      }
    });

    it('keeps the browser-safe setup bounds aligned with the policy bounds', () => {
      expect([
        CASE_AUTO_DISMISS_DEFAULT_INACTIVITY_DAYS,
        CASE_AUTO_DISMISS_MIN_INACTIVITY_DAYS,
        CASE_AUTO_DISMISS_MAX_INACTIVITY_DAYS,
        CASE_AUTO_DISMISS_WARNING_LEAD_DAYS,
      ]).toEqual([
        DEFAULT_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
        MIN_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
        MAX_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
        CASE_AUTO_DISMISS_WARNING_DAYS,
      ]);
    });
  });
});
