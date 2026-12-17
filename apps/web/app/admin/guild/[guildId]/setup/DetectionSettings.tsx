import { SettingsSection } from '@/components/setup/SettingsSection';
import {
  HEURISTIC_DEFAULT_MESSAGE_THRESHOLD,
  HEURISTIC_DEFAULT_TIMEFRAME_SECONDS,
  HEURISTIC_KEYWORDS_INPUT_MAX_LENGTH,
  HEURISTIC_MAX_MESSAGE_THRESHOLD,
  HEURISTIC_MAX_TIMEFRAME_SECONDS,
  HEURISTIC_MIN_MESSAGE_THRESHOLD,
  HEURISTIC_MIN_TIMEFRAME_SECONDS,
  AUTO_KICK_DEFAULT_MIN_CONFIDENCE_THRESHOLD,
  AUTO_KICK_MAX_CONFIDENCE_THRESHOLD,
  AUTO_KICK_MIN_CONFIDENCE_THRESHOLD,
  OBSERVED_DETECTION_DEFAULT_MIN_CONFIDENCE_THRESHOLD,
  OBSERVED_DETECTION_DEFAULT_NOTIFICATION_WINDOW_MINUTES,
  OBSERVED_DETECTION_MAX_CONFIDENCE_THRESHOLD,
  OBSERVED_DETECTION_MAX_NOTIFICATION_WINDOW_MINUTES,
  OBSERVED_DETECTION_MIN_CONFIDENCE_THRESHOLD,
  OBSERVED_DETECTION_MIN_NOTIFICATION_WINDOW_MINUTES,
} from '@drasil/contracts';
import { ModerationChoices, ReportChoices } from './DetectionChoices';
import { ReportFields } from './ReportFields';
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
