import type { CaptchaChallengeSummary } from '@drasil/contracts';
import type { CaseWorkspaceData } from '@/lib/moderationWorkspaceTypes';

export function securityCheckFixture(
  status: CaptchaChallengeSummary['status'],
  submissionCount: number
) {
  const challenge: CaptchaChallengeSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    method: 'turnstile',
    methodRevision: 2,
    generation: 2,
    status,
    requestSource: 'moderator',
    passEffect: 'evidence_only',
    requestedAt: '2026-10-25T11:00:00Z',
    deliveredAt: '2026-10-25T11:01:00Z',
    deliveryErrorCode: null,
    expiresAt: '2026-10-25T12:00:00Z',
    submissionCount,
    passedAt: null,
    bypassedAt: null,
    bypassedBy: null,
    bypassReason: null,
  };
  const policy: CaseWorkspaceData['policy'] = {
    allowedActions: ['challenge_user', 'retry_captcha', 'bypass_captcha'],
    canQueueCaseActions: true,
    canOpenReportCases: false,
    canManageCleanup: false,
    kickReasonRequired: true,
    banReasonRequired: true,
  };
  return { challenge, policy };
}
