import {
  getCaseReviewReminderSettings as readSettings,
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
  type CaseReviewReminderSettings,
} from '@drasil/application';

export function getCaseReviewReminderSettings(
  settings: ServerSettings = {}
): CaseReviewReminderSettings {
  return readSettings(settings);
}
