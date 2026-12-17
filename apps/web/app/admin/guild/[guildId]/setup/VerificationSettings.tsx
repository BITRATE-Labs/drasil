import { SettingsSection } from '@/components/setup/SettingsSection';
import { CaptchaSettingsFields } from '@/components/setup/CaptchaSettingsFields';
import { getEffectiveCaptchaMethod } from '@drasil/contracts';
import { captchaImageSecretConfigured } from '@drasil/application';
import {
  CAPTCHA_DEFAULT_CHALLENGE_LIFETIME_HOURS,
  CAPTCHA_DEFAULT_MAX_SUBMISSIONS,
  CAPTCHA_DEFAULT_MODE,
  CAPTCHA_DEFAULT_PASS_ACTION,
  EXPECTED_TOPICS_INPUT_MAX_LENGTH,
  SERVER_ABOUT_MAX_LENGTH,
  VERIFICATION_ANALYSIS_DEFAULT_ENABLED,
  VERIFICATION_ANALYSIS_DEFAULT_MAX_ACTION,
  VERIFICATION_ANALYSIS_DEFAULT_MESSAGE_LIMIT,
  VERIFICATION_ANALYSIS_DEFAULT_RESTRICT_THRESHOLD,
  VERIFICATION_ANALYSIS_MAX_MESSAGE_LIMIT,
  VERIFICATION_ANALYSIS_MAX_RESTRICT_THRESHOLD,
  VERIFICATION_ANALYSIS_MIN_MESSAGE_LIMIT,
  VERIFICATION_ANALYSIS_MIN_RESTRICT_THRESHOLD,
  VERIFICATION_CONTEXT_MAX_LENGTH,
  VERIFICATION_PROMPT_TEMPLATE_MAX_LENGTH,
} from '@drasil/contracts';
import { captchaProviderConfigurationIssues } from '@/lib/turnstile';
import { type ServerProps, formSettings } from './setupOptions';

export function VerificationSettings({ server }: ServerProps) {
  const settings = formSettings(server);
  const verificationAnalysisEnabled =
    settings.verification_ai_thread_analysis_enabled ?? VERIFICATION_ANALYSIS_DEFAULT_ENABLED;
  const verificationAnalysisMessageLimit =
    settings.verification_ai_thread_analysis_message_limit ??
    VERIFICATION_ANALYSIS_DEFAULT_MESSAGE_LIMIT;
  const verificationAnalysisMaxAction =
    settings.verification_ai_max_action ?? VERIFICATION_ANALYSIS_DEFAULT_MAX_ACTION;
  const verificationAnalysisRestrictThreshold =
    settings.verification_ai_restrict_threshold ?? VERIFICATION_ANALYSIS_DEFAULT_RESTRICT_THRESHOLD;
  const verificationPromptTemplate = settings.verification_prompt_template ?? '';
  const serverAbout = settings.server_about ?? '';
  const verificationContext = settings.verification_context ?? '';
  const expectedTopics = settings.expected_topics ?? [];
  return (
    <SettingsSection
      title="Verification"
      description="Security checks, member prompts and reply review"
    >
      <CaptchaFields server={server} />
      <div>
        <h2>Verification Prompt And Context</h2>
        <p className="muted">
          These fields guide the verification thread prompt and the checks applied to member
          replies.
        </p>
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="verificationPromptTemplate">Verification prompt template</label>
          <textarea
            defaultValue={verificationPromptTemplate}
            id="verificationPromptTemplate"
            maxLength={VERIFICATION_PROMPT_TEMPLATE_MAX_LENGTH}
            name="verificationPromptTemplate"
            placeholder="Leave blank to use Drasil's default prompt. Supports {user_mention} and {server_name}."
            rows={6}
          />
        </div>
        <div className="field">
          <label htmlFor="serverAbout">Server description</label>
          <textarea
            defaultValue={serverAbout}
            id="serverAbout"
            maxLength={SERVER_ABOUT_MAX_LENGTH}
            name="serverAbout"
            placeholder="Short description of what this server is for"
            rows={4}
          />
        </div>
        <div className="field">
          <label htmlFor="verificationContext">Legitimate member context</label>
          <textarea
            defaultValue={verificationContext}
            id="verificationContext"
            maxLength={VERIFICATION_CONTEXT_MAX_LENGTH}
            name="verificationContext"
            placeholder="What real members are likely to know, mention, or ask about"
            rows={4}
          />
        </div>
        <div className="field">
          <label htmlFor="expectedTopics">Expected topics</label>
          <textarea
            defaultValue={expectedTopics.join('\n')}
            id="expectedTopics"
            maxLength={EXPECTED_TOPICS_INPUT_MAX_LENGTH}
            name="expectedTopics"
            placeholder="one topic, link, or keyword per line"
            rows={4}
          />
        </div>
      </div>

      <div>
        <h2>Verification Reply Analysis</h2>
        <p className="muted">
          Drasil can analyze verification replies and suggest whether a case needs review.
        </p>
      </div>
      <div className="actions">
        <label>
          <input
            defaultChecked={verificationAnalysisEnabled}
            name="verificationAnalysisEnabled"
            type="checkbox"
          />{' '}
          Analyze verification replies
        </label>
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="verificationAnalysisMessageLimit">Reply limit</label>
          <input
            defaultValue={verificationAnalysisMessageLimit}
            id="verificationAnalysisMessageLimit"
            max={VERIFICATION_ANALYSIS_MAX_MESSAGE_LIMIT}
            min={VERIFICATION_ANALYSIS_MIN_MESSAGE_LIMIT}
            name="verificationAnalysisMessageLimit"
            type="number"
          />
        </div>
        <div className="field">
          <label htmlFor="verificationAnalysisMaxAction">Maximum recommendation</label>
          <select
            defaultValue={verificationAnalysisMaxAction}
            id="verificationAnalysisMaxAction"
            name="verificationAnalysisMaxAction"
          >
            <option value="off">Off</option>
            <option value="hints">Hints only</option>
            <option value="restrict">Restrict pending review</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="verificationAnalysisRestrictThreshold">Restrict threshold</label>
          <input
            defaultValue={verificationAnalysisRestrictThreshold}
            id="verificationAnalysisRestrictThreshold"
            max={VERIFICATION_ANALYSIS_MAX_RESTRICT_THRESHOLD}
            min={VERIFICATION_ANALYSIS_MIN_RESTRICT_THRESHOLD}
            name="verificationAnalysisRestrictThreshold"
            step="0.01"
            type="number"
          />
        </div>
      </div>
    </SettingsSection>
  );
}

function CaptchaFields({ server }: ServerProps) {
  const settings = formSettings(server);
  const captchaMode = settings.captcha_mode ?? CAPTCHA_DEFAULT_MODE;
  const captchaPassAction = settings.captcha_pass_action ?? CAPTCHA_DEFAULT_PASS_ACTION;
  const captchaChallengeLifetimeHours =
    settings.captcha_challenge_lifetime_hours ?? CAPTCHA_DEFAULT_CHALLENGE_LIFETIME_HOURS;
  const captchaMaxSubmissions = settings.captcha_max_submissions ?? CAPTCHA_DEFAULT_MAX_SUBMISSIONS;
  const captchaMethod = getEffectiveCaptchaMethod(server?.settings);
  const captchaReadinessIssues = {
    none: [],
    turnstile: captchaProviderConfigurationIssues(),
    discord_image: captchaImageSecretConfigured(process.env.DRASIL_CAPTCHA_IMAGE_ANSWER_SECRET)
      ? []
      : ['DRASIL_CAPTCHA_IMAGE_ANSWER_SECRET'],
  };
  return (
    <CaptchaSettingsFields
      method={captchaMethod}
      mode={captchaMode}
      passAction={captchaPassAction}
      lifetimeHours={captchaChallengeLifetimeHours}
      maxSubmissions={captchaMaxSubmissions}
      readinessIssues={captchaReadinessIssues}
    />
  );
}
