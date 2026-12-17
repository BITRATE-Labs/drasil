import {
  reviewTrapCheck as reviewLockedTrapCheck,
  trapProtocolRevision as readTrapProtocolRevision,
  type TrapCheckTarget,
  type TrapCheckReview,
  type TrapCheckBinding,
} from '../trapCheck';
import { CaptchaChallenge, CaptchaChallengeGenerationHistory } from '../types';
import type { ChallengeDependencies } from './dependencies';
import type { CaptchaChallengeWithHistoryRecord } from './contracts';

export async function findById(
  deps: ChallengeDependencies,
  id: string
): Promise<CaptchaChallenge | null> {
  const record = await deps.prisma.captcha_challenges.findUnique({
    where: { id },
    include: { requests: { orderBy: { generation: 'asc' } }, bypasses: true },
  });
  return record
    ? withGenerationHistory(record as unknown as CaptchaChallengeWithHistoryRecord)
    : null;
}

export async function findByCaseId(
  deps: ChallengeDependencies,
  verificationEventId: string
): Promise<CaptchaChallenge | null> {
  const record = await deps.prisma.captcha_challenges.findUnique({
    where: { verification_event_id: verificationEventId },
    include: { requests: { orderBy: { generation: 'asc' } }, bypasses: true },
  });
  return record
    ? withGenerationHistory(record as unknown as CaptchaChallengeWithHistoryRecord)
    : null;
}

export function trapProtocolRevision(
  deps: ChallengeDependencies,
  serverId: string
): Promise<number | null> {
  return readTrapProtocolRevision(deps.prisma, serverId);
}

export function reviewTrapCheck(
  deps: ChallengeDependencies,
  target: TrapCheckTarget,
  expected?: TrapCheckBinding
): Promise<TrapCheckReview> {
  return deps.prisma.$transaction((tx) => reviewLockedTrapCheck(tx, target, expected));
}

function withGenerationHistory(record: CaptchaChallengeWithHistoryRecord): CaptchaChallenge {
  const bypassByGeneration = new Map(
    record.bypasses.map((bypass) => [bypass.generation, bypass] as const)
  );
  const history: CaptchaChallengeGenerationHistory[] = record.requests.map((request) => {
    const bypass = bypassByGeneration.get(request.generation);
    return {
      generation: request.generation,
      provider: request.provider,
      method_revision: request.method_revision,
      request_source: request.request_source,
      pass_effect: request.pass_effect,
      case_revision_at_issue: request.case_revision_at_issue,
      requested_by: request.requested_by,
      requested_at: request.requested_at,
      presented_at: request.presented_at,
      outcome: request.outcome,
      outcome_at: request.outcome_at,
      delivery_error_code: request.delivery_error_code,
      bypassed_by: bypass?.moderator_id ?? null,
      bypassed_at: bypass?.bypassed_at ?? null,
      bypass_reason: bypass?.reason ?? null,
    };
  });
  const challenge = { ...record };
  Reflect.deleteProperty(challenge, 'requests');
  Reflect.deleteProperty(challenge, 'bypasses');
  return { ...challenge, history };
}
