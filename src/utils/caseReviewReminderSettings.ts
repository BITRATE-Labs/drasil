import {
  getCaseAutoDismissSettings as readAutoDismissSettings,
  getCaseReviewReminderSettings as readSettings,
  type CaseAutoDismissSettings,
  type CaseReviewReminderSettings,
} from '@drasil/application';
import type { ServerSettings } from '../repositories/types';

export {
  CASE_REVIEW_REMINDERS_ENABLED_SETTING_KEY,
  CASE_REVIEW_REMINDER_STALE_HOURS_SETTING_KEY,
  CASE_REVIEW_REMINDER_REPEAT_HOURS_SETTING_KEY,
  CASE_REVIEW_VERY_STALE_DAYS_SETTING_KEY,
  CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY,
  ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY,
  DEFAULT_CASE_REVIEW_REMINDER_STALE_HOURS,
  DEFAULT_CASE_REVIEW_REMINDER_REPEAT_HOURS,
  DEFAULT_CASE_REVIEW_VERY_STALE_DAYS,
  MIN_CASE_REVIEW_REMINDER_HOURS,
  MAX_CASE_REVIEW_REMINDER_HOURS,
  MIN_CASE_REVIEW_VERY_STALE_DAYS,
  MAX_CASE_REVIEW_VERY_STALE_DAYS,
  CASE_AUTO_DISMISS_ENABLED_SETTING_KEY,
  CASE_AUTO_DISMISS_INACTIVITY_DAYS_SETTING_KEY,
  DEFAULT_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
  MIN_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
  MAX_CASE_AUTO_DISMISS_INACTIVITY_DAYS,
  CASE_AUTO_DISMISS_WARNING_DAYS,
  type CaseAutoDismissSettings,
  type CaseReviewReminderSettings,
} from '@drasil/application';

export function getCaseReviewReminderSettings(
  settings: ServerSettings = {}
): CaseReviewReminderSettings {
  return readSettings(settings);
}

export function getCaseAutoDismissSettings(settings: ServerSettings = {}): CaseAutoDismissSettings {
  return readAutoDismissSettings(settings);
}
