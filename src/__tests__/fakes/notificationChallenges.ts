import {
  type CaptchaChallenge,
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaptchaProvider,
} from '../../repositories/types';

interface ChallengeDates {
  requestedAt: string;
  expiresAt: string;
}
function challengeLifecycle(overrides: Partial<CaptchaChallenge>, dates: ChallengeDates) {
  return {
    expires_at: overrides.expires_at ?? new Date(dates.expiresAt),
    submission_count: overrides.submission_count ?? 0,
    requested_by: overrides.requested_by ?? 'moderator-1',
    requested_at: overrides.requested_at ?? new Date(dates.requestedAt),
    delivered_at: overrides.delivered_at ?? null,
    delivery_error_code: overrides.delivery_error_code ?? null,
    passed_at: overrides.passed_at ?? null,
    bypassed_by: overrides.bypassed_by ?? null,
    bypassed_at: overrides.bypassed_at ?? null,
    bypass_reason: overrides.bypass_reason ?? null,
    cancelled_at: overrides.cancelled_at ?? null,
    created_at: overrides.created_at ?? new Date(dates.requestedAt),
    updated_at: overrides.updated_at ?? new Date(dates.requestedAt),
  };
}
export function notificationChallenge(
  overrides: Partial<CaptchaChallenge>,
  dates: ChallengeDates
): CaptchaChallenge {
  return {
    id: overrides.id ?? 'challenge-1',
    verification_event_id: overrides.verification_event_id ?? 'ver-1',
    server_id: overrides.server_id ?? 'guild-1',
    user_id: overrides.user_id ?? 'user-1',
    provider: overrides.provider ?? CaptchaProvider.TURNSTILE,
    method_revision: overrides.method_revision ?? 0,
    status: overrides.status ?? CaptchaChallengeStatus.PENDING,
    request_source: overrides.request_source ?? CaptchaChallengeRequestSource.MODERATOR,
    pass_effect: overrides.pass_effect ?? CaptchaChallengePassEffect.EVIDENCE_ONLY,
    generation: overrides.generation ?? 1,
    case_revision_at_issue: overrides.case_revision_at_issue ?? 0,
    link_token_hash: overrides.link_token_hash ?? 'token-hash',
    ...challengeLifecycle(overrides, dates),
  };
}
