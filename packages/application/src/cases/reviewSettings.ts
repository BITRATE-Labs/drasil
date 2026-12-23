export const CASE_REVIEW_REMINDERS_ENABLED_SETTING_KEY = 'case_review_reminders_enabled';
export const CASE_REVIEW_REMINDER_STALE_HOURS_SETTING_KEY = 'case_review_reminder_stale_hours';
export const CASE_REVIEW_REMINDER_REPEAT_HOURS_SETTING_KEY = 'case_review_reminder_repeat_hours';
export const CASE_REVIEW_VERY_STALE_DAYS_SETTING_KEY = 'case_review_very_stale_days';
export const CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY = 'case_review_digest_last_sent_at';
export const ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY = 'admin_reminder_digest_last_sent_at';

export const DEFAULT_CASE_REVIEW_REMINDER_STALE_HOURS = 24;
export const DEFAULT_CASE_REVIEW_REMINDER_REPEAT_HOURS = 24;
export const DEFAULT_CASE_REVIEW_VERY_STALE_DAYS = 3;
export const MIN_CASE_REVIEW_REMINDER_HOURS = 1;
export const MAX_CASE_REVIEW_REMINDER_HOURS = 168;
export const MIN_CASE_REVIEW_VERY_STALE_DAYS = 1;
export const MAX_CASE_REVIEW_VERY_STALE_DAYS = 30;

export interface CaseReviewReminderSettings {
  readonly enabled: boolean;
  readonly staleHours: number;
  readonly repeatHours: number;
  readonly veryStaleDays: number;
}

function readHours(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return fallback;
  }

  return Math.min(Math.max(value, MIN_CASE_REVIEW_REMINDER_HOURS), MAX_CASE_REVIEW_REMINDER_HOURS);
}

function readDays(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return fallback;
  }

  return Math.min(
    Math.max(value, MIN_CASE_REVIEW_VERY_STALE_DAYS),
    MAX_CASE_REVIEW_VERY_STALE_DAYS
  );
}

export function getCaseReviewReminderSettings(input: unknown = {}): CaseReviewReminderSettings {
  const settings = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  return {
    enabled: settings[CASE_REVIEW_REMINDERS_ENABLED_SETTING_KEY] !== false,
    staleHours: readHours(
      settings[CASE_REVIEW_REMINDER_STALE_HOURS_SETTING_KEY],
      DEFAULT_CASE_REVIEW_REMINDER_STALE_HOURS
    ),
    repeatHours: readHours(
      settings[CASE_REVIEW_REMINDER_REPEAT_HOURS_SETTING_KEY],
      DEFAULT_CASE_REVIEW_REMINDER_REPEAT_HOURS
    ),
    veryStaleDays: readDays(
      settings[CASE_REVIEW_VERY_STALE_DAYS_SETTING_KEY],
      DEFAULT_CASE_REVIEW_VERY_STALE_DAYS
    ),
  };
}

export const CASE_AUTO_DISMISS_ENABLED_SETTING_KEY = 'case_auto_dismiss_enabled';
export const CASE_AUTO_DISMISS_INACTIVITY_DAYS_SETTING_KEY = 'case_auto_dismiss_inactivity_days';

export const DEFAULT_CASE_AUTO_DISMISS_INACTIVITY_DAYS = 30;
// The minimum stays above the warning lead so a case is never warned on the day it opens.
export const MIN_CASE_AUTO_DISMISS_INACTIVITY_DAYS = 14;
export const MAX_CASE_AUTO_DISMISS_INACTIVITY_DAYS = 365;
export const CASE_AUTO_DISMISS_WARNING_DAYS = 7;

export interface CaseAutoDismissSettings {
  readonly enabled: boolean;
  readonly inactivityDays: number;
}

export function getCaseAutoDismissSettings(input: unknown = {}): CaseAutoDismissSettings {
  const settings = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const days = settings[CASE_AUTO_DISMISS_INACTIVITY_DAYS_SETTING_KEY];
  return {
    enabled: settings[CASE_AUTO_DISMISS_ENABLED_SETTING_KEY] !== false,
    inactivityDays:
      typeof days === 'number' && Number.isInteger(days)
        ? Math.min(
            Math.max(days, MIN_CASE_AUTO_DISMISS_INACTIVITY_DAYS),
            MAX_CASE_AUTO_DISMISS_INACTIVITY_DAYS
          )
        : DEFAULT_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
  };
}
