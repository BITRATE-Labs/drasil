import {
  REPORT_AI_DEFAULT_MAX_IMAGE_BYTES,
  REPORT_AI_DEFAULT_MAX_IMAGES,
  REPORT_AI_DEFAULT_OPEN_CASE_THRESHOLD,
  REPORT_AI_MAX_MAX_IMAGE_BYTES,
  REPORT_AI_MAX_MAX_IMAGES,
  REPORT_AI_MAX_OPEN_CASE_THRESHOLD,
  REPORT_AI_MIN_MAX_IMAGE_BYTES,
  REPORT_AI_MIN_MAX_IMAGES,
  REPORT_AI_MIN_OPEN_CASE_THRESHOLD,
} from '@drasil/contracts';
import { type ServerProps, formSettings } from './setupOptions';

export function ReportFields({ server }: ServerProps) {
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
