import { SettingsSection } from '@/components/setup/SettingsSection';
import {
  CASE_AUTO_DISMISS_DEFAULT_INACTIVITY_DAYS,
  CASE_AUTO_DISMISS_MAX_INACTIVITY_DAYS,
  CASE_AUTO_DISMISS_MIN_INACTIVITY_DAYS,
  CASE_AUTO_DISMISS_WARNING_LEAD_DAYS,
  CASE_RESPONDER_DEFAULT_THREAD_MEMBER_CAP,
  CASE_RESPONDER_MAX_THREAD_MEMBER_CAP,
  CASE_RESPONDER_MIN_THREAD_MEMBER_CAP,
  CASE_REVIEW_REMINDER_DEFAULT_REPEAT_HOURS,
  CASE_REVIEW_REMINDER_DEFAULT_STALE_HOURS,
  CASE_REVIEW_REMINDER_DEFAULT_VERY_STALE_DAYS,
  CASE_REVIEW_REMINDER_MAX_HOURS,
  CASE_REVIEW_REMINDER_MAX_VERY_STALE_DAYS,
  CASE_REVIEW_REMINDER_MIN_HOURS,
  CASE_REVIEW_REMINDER_MIN_VERY_STALE_DAYS,
} from '@drasil/contracts';
import { type SetupDashboardContext } from '@/lib/setupDashboardService';
import { type ServerProps, formSettings, roleMultiOptions } from './setupOptions';

export function CaseReviewSettings({
  server,
  guildId,
  roles,
}: ServerProps & Pick<SetupDashboardContext, 'roles'> & { readonly guildId: string }) {
  const settings = formSettings(server);
  const caseResponderRoleIds = settings.case_responder_role_ids ?? [];
  const caseResponderRoutingMode = settings.case_responder_routing_mode ?? 'off';
  const caseResponderThreadMemberCap =
    settings.case_responder_thread_member_cap ?? CASE_RESPONDER_DEFAULT_THREAD_MEMBER_CAP;
  const caseReviewRemindersEnabled = settings.case_review_reminders_enabled ?? true;
  const caseReviewReminderStaleHours =
    settings.case_review_reminder_stale_hours ?? CASE_REVIEW_REMINDER_DEFAULT_STALE_HOURS;
  const caseReviewReminderRepeatHours =
    settings.case_review_reminder_repeat_hours ?? CASE_REVIEW_REMINDER_DEFAULT_REPEAT_HOURS;
  const caseReviewVeryStaleDays =
    settings.case_review_very_stale_days ?? CASE_REVIEW_REMINDER_DEFAULT_VERY_STALE_DAYS;
  const caseAutoDismissEnabled = settings.case_auto_dismiss_enabled ?? true;
  const caseAutoDismissInactivityDays =
    settings.case_auto_dismiss_inactivity_days ?? CASE_AUTO_DISMISS_DEFAULT_INACTIVITY_DAYS;
  return (
    <SettingsSection
      title="Case review and reminders"
      description="Staff roles, reminders and overdue cases"
    >
      <div>
        <h2>Case Staff</h2>
        <p className="muted">
          Case responder roles are used for admin reminders and private report-review routing.
        </p>
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="caseResponderRoleIds">Case responder roles</label>
          <select
            defaultValue={caseResponderRoleIds}
            id="caseResponderRoleIds"
            multiple
            name="caseResponderRoleIds"
            size={Math.min(Math.max(roles.length - 1, 3), 6)}
          >
            {roleMultiOptions(guildId, roles, caseResponderRoleIds)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="caseResponderRoutingMode">Responder routing</label>
          <select
            defaultValue={caseResponderRoutingMode}
            id="caseResponderRoutingMode"
            name="caseResponderRoutingMode"
          >
            <option value="off">Off</option>
            <option value="ping_only">Ping only</option>
            <option value="ping_and_add_members">Ping and add members</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="caseResponderThreadMemberCap">Thread member cap</label>
          <input
            defaultValue={caseResponderThreadMemberCap}
            id="caseResponderThreadMemberCap"
            max={CASE_RESPONDER_MAX_THREAD_MEMBER_CAP}
            min={CASE_RESPONDER_MIN_THREAD_MEMBER_CAP}
            name="caseResponderThreadMemberCap"
            type="number"
          />
        </div>
      </div>

      <div>
        <h2>Case Review</h2>
        <p className="muted">
          Stale-case and long-pending membership-screening notices share this rolling admin reminder
          cadence. Disabling case review does not disable screening notices.
        </p>
      </div>

      <div className="actions">
        <label>
          <input
            defaultChecked={caseReviewRemindersEnabled}
            name="caseReviewRemindersEnabled"
            type="checkbox"
          />{' '}
          Enable stale case reminders
        </label>
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="caseReviewReminderStaleHours">Stale after hours</label>
          <input
            defaultValue={caseReviewReminderStaleHours}
            id="caseReviewReminderStaleHours"
            max={CASE_REVIEW_REMINDER_MAX_HOURS}
            min={CASE_REVIEW_REMINDER_MIN_HOURS}
            name="caseReviewReminderStaleHours"
            type="number"
          />
        </div>
        <div className="field">
          <label htmlFor="caseReviewReminderRepeatHours">Admin reminder repeat hours</label>
          <input
            defaultValue={caseReviewReminderRepeatHours}
            id="caseReviewReminderRepeatHours"
            max={CASE_REVIEW_REMINDER_MAX_HOURS}
            min={CASE_REVIEW_REMINDER_MIN_HOURS}
            name="caseReviewReminderRepeatHours"
            type="number"
          />
        </div>
        <div className="field">
          <label htmlFor="caseReviewVeryStaleDays">Very stale after days</label>
          <input
            defaultValue={caseReviewVeryStaleDays}
            id="caseReviewVeryStaleDays"
            max={CASE_REVIEW_REMINDER_MAX_VERY_STALE_DAYS}
            min={CASE_REVIEW_REMINDER_MIN_VERY_STALE_DAYS}
            name="caseReviewVeryStaleDays"
            type="number"
          />
        </div>
      </div>

      <div>
        <h2>Inactive Cases</h2>
        <p className="muted" id="caseAutoDismissHelp">
          Staff are warned {CASE_AUTO_DISMISS_WARNING_LEAD_DAYS} days before in the daily moderation
          reminder. A reply in the case thread or any case action keeps the case open.
        </p>
      </div>

      <div className="actions">
        <label>
          <input
            defaultChecked={caseAutoDismissEnabled}
            name="caseAutoDismissEnabled"
            type="checkbox"
          />{' '}
          Close inactive cases automatically
        </label>
      </div>
      <div className="form-grid form-grid-fill">
        <div className="field">
          <label htmlFor="caseAutoDismissInactivityDays">
            Days without activity before a case closes
          </label>
          <input
            aria-describedby="caseAutoDismissHelp"
            defaultValue={caseAutoDismissInactivityDays}
            id="caseAutoDismissInactivityDays"
            max={CASE_AUTO_DISMISS_MAX_INACTIVITY_DAYS}
            min={CASE_AUTO_DISMISS_MIN_INACTIVITY_DAYS}
            name="caseAutoDismissInactivityDays"
            type="number"
          />
        </div>
      </div>
    </SettingsSection>
  );
}
