import { SettingsSection } from '@/components/setup/SettingsSection';
import {
  HEURISTIC_DEFAULT_MESSAGE_THRESHOLD,
  HEURISTIC_DEFAULT_TIMEFRAME_SECONDS,
  HEURISTIC_KEYWORDS_INPUT_MAX_LENGTH,
  HEURISTIC_MAX_MESSAGE_THRESHOLD,
  HEURISTIC_MAX_TIMEFRAME_SECONDS,
  HEURISTIC_MIN_MESSAGE_THRESHOLD,
  HEURISTIC_MIN_TIMEFRAME_SECONDS,
  ADMIN_CASE_OPEN_DEFAULT_REQUIRES_REASON,
  AUTO_KICK_DEFAULT_MIN_CONFIDENCE_THRESHOLD,
  AUTO_KICK_MAX_CONFIDENCE_THRESHOLD,
  AUTO_KICK_MIN_CONFIDENCE_THRESHOLD,
  AUTOMATIC_DETECTION_DEFAULT_EXEMPT_MODERATORS,
  JOIN_DETECTION_AUTO_KICK_DEFAULT_ENABLED,
  MESSAGE_DETECTION_AUTO_KICK_DEFAULT_ENABLED,
  MODERATOR_BAN_ACTION_DEFAULT_ENABLED,
  MODERATOR_BAN_ACTION_DEFAULT_REQUIRES_REASON,
  MODERATOR_KICK_ACTION_DEFAULT_ENABLED,
  MODERATOR_KICK_ACTION_DEFAULT_REQUIRES_REASON,
  OBSERVED_ACTION_KICK_DEFAULT_ENABLED,
  OBSERVED_DETECTION_DEFAULT_MIN_CONFIDENCE_THRESHOLD,
  OBSERVED_DETECTION_DEFAULT_NOTIFICATION_WINDOW_MINUTES,
  OBSERVED_DETECTION_MAX_CONFIDENCE_THRESHOLD,
  OBSERVED_DETECTION_MAX_NOTIFICATION_WINDOW_MINUTES,
  OBSERVED_DETECTION_MIN_CONFIDENCE_THRESHOLD,
  OBSERVED_DETECTION_MIN_NOTIFICATION_WINDOW_MINUTES,
  REPORT_AI_DEFAULT_MAX_IMAGE_BYTES,
  REPORT_AI_DEFAULT_MAX_IMAGES,
  REPORT_AI_DEFAULT_OPEN_CASE_THRESHOLD,
  REPORT_AI_MAX_MAX_IMAGE_BYTES,
  REPORT_AI_MAX_MAX_IMAGES,
  REPORT_AI_MAX_OPEN_CASE_THRESHOLD,
  REPORT_AI_MIN_MAX_IMAGE_BYTES,
  REPORT_AI_MIN_MAX_IMAGES,
  REPORT_AI_MIN_OPEN_CASE_THRESHOLD,
  REPORT_INTAKE_AUTO_KICK_DEFAULT_ENABLED,
} from '@drasil/contracts';
import { type ServerProps, formSettings } from './setupOptions';

export function DetectionSettings({ server }: ServerProps) {
  return (
    <SettingsSection
      title="Detection and response"
      description="Message limits, watch terms, alerts and report handling"
    >
      <div className="form-grid">
        <DetectionResponseFields server={server} />
        <MessageThresholds server={server} />
        <ReportFields server={server} />
        <WatchTerms server={server} />
      </div>
      <div className="actions">
        <ReportChoices server={server} />
        <ModerationChoices server={server} />
      </div>
    </SettingsSection>
  );
}

function DetectionResponse({
  name,
  label,
  value,
  allowDefault = false,
}: {
  name: string;
  label: string;
  value: string;
  allowDefault?: boolean;
}) {
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      <select id={name} name={name} defaultValue={value}>
        {allowDefault && <option value="">Use default</option>}
        <option value="off">Off</option>
        <option value="record_only">Record only</option>
        <option value="notify_only">Notify only</option>
        <option value="restrict">Restrict pending review</option>
      </select>
    </div>
  );
}

function DetectionResponseFields({ server }: ServerProps) {
  const settings = formSettings(server);

  return (
    <>
      <DetectionResponse
        name="detectionResponseMode"
        label="Default detection response"
        value={settings.detection_response_mode ?? 'restrict'}
      />
      <DetectionResponse
        name="messageDetectionResponseMode"
        label="Message detections"
        value={settings.message_detection_response_mode ?? ''}
        allowDefault
      />
      <DetectionResponse
        name="joinDetectionResponseMode"
        label="Join detections"
        value={settings.join_detection_response_mode ?? ''}
        allowDefault
      />
    </>
  );
}

function MessageThresholds({ server }: ServerProps) {
  const settings = formSettings(server);
  const heuristicMessageThreshold =
    server?.heuristic_message_threshold ?? HEURISTIC_DEFAULT_MESSAGE_THRESHOLD;
  const heuristicMessageTimeframeSeconds =
    server?.heuristic_message_timeframe_seconds ?? HEURISTIC_DEFAULT_TIMEFRAME_SECONDS;
  const observedDetectionMinConfidenceThreshold =
    settings.observed_detection_min_confidence_threshold ??
    OBSERVED_DETECTION_DEFAULT_MIN_CONFIDENCE_THRESHOLD;
  const observedDetectionNotificationWindowMinutes =
    settings.observed_detection_notification_window_minutes ??
    OBSERVED_DETECTION_DEFAULT_NOTIFICATION_WINDOW_MINUTES;
  const autoKickMinConfidenceThreshold =
    settings.auto_kick_min_confidence_threshold ?? AUTO_KICK_DEFAULT_MIN_CONFIDENCE_THRESHOLD;
  return (
    <>
      <div className="field">
        <label htmlFor="heuristicMessageThreshold">Message burst threshold</label>
        <input
          defaultValue={heuristicMessageThreshold}
          id="heuristicMessageThreshold"
          max={HEURISTIC_MAX_MESSAGE_THRESHOLD}
          min={HEURISTIC_MIN_MESSAGE_THRESHOLD}
          name="heuristicMessageThreshold"
          type="number"
        />
      </div>
      <div className="field">
        <label htmlFor="heuristicMessageTimeframeSeconds">Message burst seconds</label>
        <input
          defaultValue={heuristicMessageTimeframeSeconds}
          id="heuristicMessageTimeframeSeconds"
          max={HEURISTIC_MAX_TIMEFRAME_SECONDS}
          min={HEURISTIC_MIN_TIMEFRAME_SECONDS}
          name="heuristicMessageTimeframeSeconds"
          type="number"
        />
      </div>
      <div className="field">
        <label htmlFor="observedDetectionMinConfidenceThreshold">Observed alert threshold</label>
        <input
          defaultValue={observedDetectionMinConfidenceThreshold}
          id="observedDetectionMinConfidenceThreshold"
          max={OBSERVED_DETECTION_MAX_CONFIDENCE_THRESHOLD}
          min={OBSERVED_DETECTION_MIN_CONFIDENCE_THRESHOLD}
          name="observedDetectionMinConfidenceThreshold"
          type="number"
        />
      </div>
      <div className="field">
        <label htmlFor="observedDetectionNotificationWindowMinutes">
          Observed alert window minutes
        </label>
        <input
          defaultValue={observedDetectionNotificationWindowMinutes}
          id="observedDetectionNotificationWindowMinutes"
          max={OBSERVED_DETECTION_MAX_NOTIFICATION_WINDOW_MINUTES}
          min={OBSERVED_DETECTION_MIN_NOTIFICATION_WINDOW_MINUTES}
          name="observedDetectionNotificationWindowMinutes"
          type="number"
        />
      </div>
      <div className="field">
        <label htmlFor="autoKickMinConfidenceThreshold">Auto-kick threshold</label>
        <input
          defaultValue={autoKickMinConfidenceThreshold}
          id="autoKickMinConfidenceThreshold"
          max={AUTO_KICK_MAX_CONFIDENCE_THRESHOLD}
          min={AUTO_KICK_MIN_CONFIDENCE_THRESHOLD}
          name="autoKickMinConfidenceThreshold"
          type="number"
        />
      </div>
    </>
  );
}

function ReportFields({ server }: ServerProps) {
  const settings = formSettings(server);
  const reportAiMaxAction = settings.report_ai_max_action ?? 'hints';
  const reportAiOpenCaseThreshold =
    settings.report_ai_open_case_threshold ?? REPORT_AI_DEFAULT_OPEN_CASE_THRESHOLD;
  const reportAiMaxImages = settings.report_ai_max_images ?? REPORT_AI_DEFAULT_MAX_IMAGES;
  const reportAiMaxImageMb = Math.round(
    (settings.report_ai_max_image_bytes ?? REPORT_AI_DEFAULT_MAX_IMAGE_BYTES) / (1024 * 1024)
  );
  const reportIntakeConfirmedResponseMode =
    settings.report_intake_confirmed_response_mode ?? 'observed_alert';
  return (
    <>
      <div className="field">
        <label htmlFor="userReportExternalResponseMode">External report response</label>
        <select
          id="userReportExternalResponseMode"
          name="userReportExternalResponseMode"
          defaultValue={settings.user_report_external_response_mode ?? 'off'}
        >
          <option value="off">Off</option>
          <option value="notify_only">Notify only</option>
          <option value="open_case">Open case</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="analyticsConsentLevel">Product analytics</label>
        <select
          id="analyticsConsentLevel"
          name="analyticsConsentLevel"
          defaultValue={settings.analytics_consent_level ?? 'anonymous'}
        >
          <option value="off">Off</option>
          <option value="anonymous">Anonymous</option>
          <option value="full">Full identifiers</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="reportAiMaxAction">Report analysis authority</label>
        <select id="reportAiMaxAction" name="reportAiMaxAction" defaultValue={reportAiMaxAction}>
          <option value="off">Off</option>
          <option value="hints">Hints only</option>
          <option value="open_case">Open case</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="reportIntakeConfirmedResponseMode">Confirmed report intake</label>
        <select
          defaultValue={reportIntakeConfirmedResponseMode}
          id="reportIntakeConfirmedResponseMode"
          name="reportIntakeConfirmedResponseMode"
        >
          <option value="observed_alert">Observed alert</option>
          <option value="open_case">Open case</option>
          <option value="kick">Kick high-confidence compromise</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="reportAiOpenCaseThreshold">Open-case threshold</label>
        <input
          defaultValue={reportAiOpenCaseThreshold}
          id="reportAiOpenCaseThreshold"
          max={REPORT_AI_MAX_OPEN_CASE_THRESHOLD}
          min={REPORT_AI_MIN_OPEN_CASE_THRESHOLD}
          name="reportAiOpenCaseThreshold"
          step="0.01"
          type="number"
        />
      </div>
      <div className="field">
        <label htmlFor="reportAiMaxImages">Report image limit</label>
        <input
          defaultValue={reportAiMaxImages}
          id="reportAiMaxImages"
          max={REPORT_AI_MAX_MAX_IMAGES}
          min={REPORT_AI_MIN_MAX_IMAGES}
          name="reportAiMaxImages"
          type="number"
        />
      </div>
      <div className="field">
        <label htmlFor="reportAiMaxImageMb">Report image MB limit</label>
        <input
          defaultValue={reportAiMaxImageMb}
          id="reportAiMaxImageMb"
          max={REPORT_AI_MAX_MAX_IMAGE_BYTES / (1024 * 1024)}
          min={Math.ceil(REPORT_AI_MIN_MAX_IMAGE_BYTES / (1024 * 1024))}
          name="reportAiMaxImageMb"
          type="number"
        />
      </div>
    </>
  );
}

function WatchTerms({ server }: ServerProps) {
  const heuristicSuspiciousKeywords = server?.heuristic_suspicious_keywords ?? [];
  return (
    <div className="field">
      <label htmlFor="heuristicSuspiciousKeywords">Heuristic watch terms</label>
      <textarea
        defaultValue={heuristicSuspiciousKeywords.join('\n')}
        id="heuristicSuspiciousKeywords"
        maxLength={HEURISTIC_KEYWORDS_INPUT_MAX_LENGTH}
        name="heuristicSuspiciousKeywords"
        placeholder="one operator-managed term per line"
        rows={4}
      />
    </div>
  );
}

function Choice({
  name,
  enabled,
  label,
}: {
  readonly name: string;
  readonly enabled: boolean;
  readonly label: string;
}) {
  return (
    <label>
      <input defaultChecked={enabled} name={name} type="checkbox" /> {label}
    </label>
  );
}

function ReportChoices({ server }: ServerProps) {
  const settings = formSettings(server);
  const reportAiAnalyzeText = settings.report_ai_analyze_text ?? true;
  const reportAiAnalyzeImages = settings.report_ai_analyze_images ?? true;
  return (
    <>
      <Choice
        name="userReportReasonRequired"
        enabled={settings.user_report_reason_required ?? false}
        label="Require report reasons"
      />
      <Choice
        name="reportAiTriageEnabled"
        enabled={settings.report_ai_triage_enabled ?? true}
        label="Enable report evidence analysis"
      />
      <Choice
        name="reportAiAnalyzeText"
        enabled={reportAiAnalyzeText}
        label="Analyze report text"
      />
      <Choice
        name="reportAiAnalyzeImages"
        enabled={reportAiAnalyzeImages}
        label="Analyze report images"
      />
    </>
  );
}

function ModerationChoices({ server }: ServerProps) {
  const settings = formSettings(server);
  const automaticDetectionExemptModerators =
    settings.automatic_detection_exempt_moderators ?? AUTOMATIC_DETECTION_DEFAULT_EXEMPT_MODERATORS;
  const adminCaseOpenRequiresReason =
    settings.admin_case_open_requires_reason ?? ADMIN_CASE_OPEN_DEFAULT_REQUIRES_REASON;
  const moderatorBanActionRequiresReason =
    settings.moderator_ban_action_requires_reason ?? MODERATOR_BAN_ACTION_DEFAULT_REQUIRES_REASON;
  const moderatorKickActionRequiresReason =
    settings.moderator_kick_action_requires_reason ?? MODERATOR_KICK_ACTION_DEFAULT_REQUIRES_REASON;
  const moderatorBanActionEnabled =
    settings.moderator_ban_action_enabled ?? MODERATOR_BAN_ACTION_DEFAULT_ENABLED;
  const moderatorKickActionEnabled =
    settings.moderator_kick_action_enabled ?? MODERATOR_KICK_ACTION_DEFAULT_ENABLED;
  const observedActionKickEnabled =
    settings.observed_action_kick_enabled ?? OBSERVED_ACTION_KICK_DEFAULT_ENABLED;
  const messageDetectionAutoKickEnabled =
    settings.message_detection_auto_kick_enabled ?? MESSAGE_DETECTION_AUTO_KICK_DEFAULT_ENABLED;
  const joinDetectionAutoKickEnabled =
    settings.join_detection_auto_kick_enabled ?? JOIN_DETECTION_AUTO_KICK_DEFAULT_ENABLED;
  const reportIntakeAutoKickEnabled =
    settings.report_intake_auto_kick_enabled ?? REPORT_INTAKE_AUTO_KICK_DEFAULT_ENABLED;
  return (
    <>
      <Choice
        name="automaticDetectionExemptModerators"
        enabled={automaticDetectionExemptModerators}
        label="Exempt moderators from automatic detection"
      />
      <Choice
        name="adminCaseOpenRequiresReason"
        enabled={adminCaseOpenRequiresReason}
        label="Require staff case-open reasons"
      />
      <Choice
        name="moderatorBanActionRequiresReason"
        enabled={moderatorBanActionRequiresReason}
        label="Require ban reasons"
      />
      <Choice
        name="moderatorKickActionRequiresReason"
        enabled={moderatorKickActionRequiresReason}
        label="Require kick reasons"
      />
      <Choice
        name="moderatorBanActionEnabled"
        enabled={moderatorBanActionEnabled}
        label="Enable moderator ban actions"
      />
      <Choice
        name="moderatorKickActionEnabled"
        enabled={moderatorKickActionEnabled}
        label="Enable moderator kick actions"
      />
      <Choice
        name="observedActionKickEnabled"
        enabled={observedActionKickEnabled}
        label="Enable observed-alert kick action"
      />
      <Choice
        name="messageDetectionAutoKickEnabled"
        enabled={messageDetectionAutoKickEnabled}
        label="Allow message auto-kick"
      />
      <Choice
        name="joinDetectionAutoKickEnabled"
        enabled={joinDetectionAutoKickEnabled}
        label="Allow join auto-kick"
      />
      <Choice
        name="reportIntakeAutoKickEnabled"
        enabled={reportIntakeAutoKickEnabled}
        label="Allow report-intake auto-kick"
      />
    </>
  );
}
