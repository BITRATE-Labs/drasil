export enum CaptchaProvider {
  TURNSTILE = 'turnstile',
  DISCORD_IMAGE = 'discord_image',
}

export enum CaptchaChallengeStatus {
  PENDING = 'pending',
  PASSED = 'passed',
  FAILED = 'failed',
  EXPIRED = 'expired',
  BYPASSED = 'bypassed',
  CANCELLED = 'cancelled',
}

export enum CaptchaChallengeRequestOutcome {
  DELIVERY_FAILED = 'delivery_failed',
  FAILED = 'failed',
  EXPIRED = 'expired',
  BYPASSED = 'bypassed',
  CANCELLED = 'cancelled',
}

export enum CaptchaChallengeRequestSource {
  MODERATOR = 'moderator',
  AUTOMATIC_SUSPICIOUS_JOIN = 'automatic_suspicious_join',
  AUTOMATIC_TRAP_ROLE = 'automatic_trap_role',
}

export enum CaptchaChallengePassEffect {
  EVIDENCE_ONLY = 'evidence_only',
  VERIFY_JOIN_ONLY = 'verify_join_only',
  VERIFY_TRAP_ONLY = 'verify_trap_only',
}

export enum CaptchaAttemptValidationState {
  STARTED = 'started',
  IDENTITY_MISMATCH = 'identity_mismatch',
  INVALID = 'invalid',
  PASSED = 'passed',
  PROVIDER_ERROR = 'provider_error',
  STALE = 'stale',
}

export interface CaptchaChallenge {
  id: string;
  verification_event_id: string;
  server_id: string;
  user_id: string;
  provider: CaptchaProvider;
  method_revision: number;
  status: CaptchaChallengeStatus;
  request_source: CaptchaChallengeRequestSource;
  pass_effect: CaptchaChallengePassEffect;
  generation: number;
  case_revision_at_issue: number;
  link_token_hash: string;
  expires_at: Date;
  submission_count: number;
  requested_by: string | null;
  requested_at: Date;
  delivered_at: Date | null;
  delivery_error_code: string | null;
  passed_at: Date | null;
  bypassed_by: string | null;
  bypassed_at: Date | null;
  bypass_reason: string | null;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
  history?: CaptchaChallengeGenerationHistory[];
}

export interface CaptchaChallengeGenerationHistory {
  provider: CaptchaProvider;
  method_revision: number;
  generation: number;
  request_source: CaptchaChallengeRequestSource;
  pass_effect: CaptchaChallengePassEffect;
  case_revision_at_issue: number;
  requested_by: string | null;
  requested_at: Date;
  presented_at: Date | null;
  outcome: CaptchaChallengeRequestOutcome | null;
  outcome_at: Date | null;
  delivery_error_code: string | null;
  bypassed_by: string | null;
  bypassed_at: Date | null;
  bypass_reason: string | null;
}

export interface CaptchaChallengeAttempt {
  id: string;
  captcha_challenge_id: string;
  generation: number;
  submission_number: number;
  consumes_submission: boolean;
  idempotency_key: string;
  validation_state: CaptchaAttemptValidationState;
  provider_success: boolean | null;
  provider_action: string | null;
  provider_hostname: string | null;
  provider_error_codes: string[];
  discord_user_id: string | null;
  created_at: Date;
  validated_at: Date | null;
}
