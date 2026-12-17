import {
  ADMIN_CASE_OPEN_DEFAULT_REQUIRES_REASON,
  AUTOMATIC_DETECTION_DEFAULT_EXEMPT_MODERATORS,
  JOIN_DETECTION_AUTO_KICK_DEFAULT_ENABLED,
  MESSAGE_DETECTION_AUTO_KICK_DEFAULT_ENABLED,
  MODERATOR_BAN_ACTION_DEFAULT_ENABLED,
  MODERATOR_BAN_ACTION_DEFAULT_REQUIRES_REASON,
  MODERATOR_KICK_ACTION_DEFAULT_ENABLED,
  MODERATOR_KICK_ACTION_DEFAULT_REQUIRES_REASON,
  OBSERVED_ACTION_KICK_DEFAULT_ENABLED,
  REPORT_INTAKE_AUTO_KICK_DEFAULT_ENABLED,
} from '@drasil/contracts';
import { type ServerProps, formSettings } from './setupOptions';

function Choice({
  name,
  enabled,
  fallback,
  label,
}: {
  readonly name: string;
  readonly enabled: boolean | undefined | null;
  readonly fallback: boolean;
  readonly label: string;
}) {
  return (
    <label>
      <input defaultChecked={enabled ?? fallback} name={name} type="checkbox" /> {label}
    </label>
  );
}

export function ReportChoices({ server }: ServerProps) {
  const settings = formSettings(server);
  return (
    <>
      <Choice
        name="userReportReasonRequired"
        enabled={settings.user_report_reason_required}
        fallback={false}
        label="Require report reasons"
      />
      <Choice
        name="reportAiTriageEnabled"
        enabled={settings.report_ai_triage_enabled}
        fallback={true}
        label="Enable report evidence analysis"
      />
      <Choice
        name="reportAiAnalyzeText"
        enabled={settings.report_ai_analyze_text}
        fallback={true}
        label="Analyze report text"
      />
      <Choice
        name="reportAiAnalyzeImages"
        enabled={settings.report_ai_analyze_images}
        fallback={true}
        label="Analyze report images"
      />
    </>
  );
}

export function ModerationChoices({ server }: ServerProps) {
  const settings = formSettings(server);
  return (
    <>
      <Choice
        name="automaticDetectionExemptModerators"
        enabled={settings.automatic_detection_exempt_moderators}
        fallback={AUTOMATIC_DETECTION_DEFAULT_EXEMPT_MODERATORS}
        label="Exempt moderators from automatic detection"
      />
      <Choice
        name="adminCaseOpenRequiresReason"
        enabled={settings.admin_case_open_requires_reason}
        fallback={ADMIN_CASE_OPEN_DEFAULT_REQUIRES_REASON}
        label="Require staff case-open reasons"
      />
      <Choice
        name="moderatorBanActionRequiresReason"
        enabled={settings.moderator_ban_action_requires_reason}
        fallback={MODERATOR_BAN_ACTION_DEFAULT_REQUIRES_REASON}
        label="Require ban reasons"
      />
      <Choice
        name="moderatorKickActionRequiresReason"
        enabled={settings.moderator_kick_action_requires_reason}
        fallback={MODERATOR_KICK_ACTION_DEFAULT_REQUIRES_REASON}
        label="Require kick reasons"
      />
      <Choice
        name="moderatorBanActionEnabled"
        enabled={settings.moderator_ban_action_enabled}
        fallback={MODERATOR_BAN_ACTION_DEFAULT_ENABLED}
        label="Enable moderator ban actions"
      />
      <Choice
        name="moderatorKickActionEnabled"
        enabled={settings.moderator_kick_action_enabled}
        fallback={MODERATOR_KICK_ACTION_DEFAULT_ENABLED}
        label="Enable moderator kick actions"
      />
      <Choice
        name="observedActionKickEnabled"
        enabled={settings.observed_action_kick_enabled}
        fallback={OBSERVED_ACTION_KICK_DEFAULT_ENABLED}
        label="Enable observed-alert kick action"
      />
      <Choice
        name="messageDetectionAutoKickEnabled"
        enabled={settings.message_detection_auto_kick_enabled}
        fallback={MESSAGE_DETECTION_AUTO_KICK_DEFAULT_ENABLED}
        label="Allow message auto-kick"
      />
      <Choice
        name="joinDetectionAutoKickEnabled"
        enabled={settings.join_detection_auto_kick_enabled}
        fallback={JOIN_DETECTION_AUTO_KICK_DEFAULT_ENABLED}
        label="Allow join auto-kick"
      />
      <Choice
        name="reportIntakeAutoKickEnabled"
        enabled={settings.report_intake_auto_kick_enabled}
        fallback={REPORT_INTAKE_AUTO_KICK_DEFAULT_ENABLED}
        label="Allow report-intake auto-kick"
      />
    </>
  );
}
