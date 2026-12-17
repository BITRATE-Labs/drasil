import { captchaImageSecretConfigured } from '@drasil/application';
import { CaptchaSettingsFields } from '@/components/setup/CaptchaSettingsFields';
import {
  CAPTCHA_DEFAULT_CHALLENGE_LIFETIME_HOURS,
  CAPTCHA_DEFAULT_MAX_SUBMISSIONS,
  CAPTCHA_DEFAULT_MODE,
  CAPTCHA_DEFAULT_PASS_ACTION,
  getEffectiveCaptchaMethod,
} from '@drasil/contracts';
import { captchaProviderConfigurationIssues } from '@/lib/turnstile';
import { type ServerProps, formSettings } from './setupOptions';

export function CaptchaFields({ server }: ServerProps) {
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
