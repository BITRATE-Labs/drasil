import { ActionDeniedError } from '@drasil/application';
import type { GuildMember } from 'discord.js';
import type { TrapCheckBinding } from '../../repositories/trapCheck';
import { checkTrapMember } from './trapMember';
import { isBotCaptchaMethodConfigured } from './readiness';
import type { IRoleManager } from '../RoleManager';
import { createHash, randomBytes } from 'node:crypto';
import {
  CaptchaChallengeIssueInput,
  ICaptchaChallengeRepository,
} from '../../repositories/CaptchaChallengeRepository';
import {
  CaptchaChallenge,
  CaptchaChallengeStatus,
  VerificationEvent,
} from '../../repositories/types';
import { getCaptchaSettings } from '../../utils/captchaSettings';
import { selectCaptchaPassEffect } from '../CaptchaChallengePolicy';
import type {
  RequestCaptchaChallengeInput,
  EvaluateCaptchaPassInput,
} from '../CaptchaChallengeService';

const TOKEN_BYTES = 32;

export interface TrapRequest {
  member: GuildMember;
  binding: TrapCheckBinding;
}

export async function canIssueTrap(
  member: GuildMember,
  event: VerificationEvent,
  binding: TrapCheckBinding,
  roleManager: IRoleManager | undefined
): Promise<boolean> {
  return !(
    !roleManager ||
    !isBotCaptchaMethodConfigured(binding.method) ||
    binding.threadId !== event.thread_id ||
    event.user_id !== member.id ||
    event.server_id !== member.guild.id ||
    !(await checkTrapMember(member, binding, roleManager, 'issue'))
  );
}

export function prepareChallenge(
  input: RequestCaptchaChallengeInput,
  verificationEvent: VerificationEvent,
  settings: ReturnType<typeof getCaptchaSettings>,
  trap?: TrapRequest
): { token: string; challengeInput: CaptchaChallengeIssueInput } {
  if (
    input.expectedConfiguration &&
    (settings.method !== input.expectedConfiguration.method ||
      settings.methodRevision !== input.expectedConfiguration.methodRevision)
  )
    throw new ActionDeniedError('stale_state');
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  if (settings.method === 'none') {
    throw new Error('This security-check method is not available for delivery.');
  }
  const challengeInput: CaptchaChallengeIssueInput = {
    provider: settings.method,
    methodRevision: settings.methodRevision,
    actionRequestId: input.actionRequestId,
    verificationEventId: verificationEvent.id,
    serverId: verificationEvent.server_id,
    userId: verificationEvent.user_id,
    requestSource: input.requestSource,
    ...(trap ? { trap: trap.binding } : {}),
    passEffect:
      trap?.binding.passEffect ?? selectCaptchaPassEffect(input.requestSource, settings.passAction),
    caseRevision: input.expectedCaseRevision ?? verificationEvent.case_revision,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    expiresAt: new Date(Date.now() + settings.challengeLifetimeHours * 60 * 60 * 1000),
    requestedBy: input.requestedBy ?? null,
  };
  return { token, challengeInput };
}

export async function requireTrapDelivery(
  trap: TrapRequest,
  challenge: CaptchaChallenge,
  roleManager: IRoleManager | undefined,
  challenges: ICaptchaChallengeRepository
): Promise<void> {
  if (
    !roleManager ||
    !isBotCaptchaMethodConfigured(trap.binding.method) ||
    !(await checkTrapMember(trap.member, trap.binding, roleManager, 'issue')) ||
    (
      await challenges.reviewTrapCheck(
        {
          ...trap.binding,
          phase: 'delivery',
          challengeId: challenge.id,
          generation: challenge.generation,
        },
        trap.binding
      )
    ).outcome !== 'send_check'
  ) {
    throw new Error('This trap-role check needs review before delivery.');
  }
}

export function matchesPassedChallenge(
  challenge: CaptchaChallenge | null,
  input: EvaluateCaptchaPassInput
): challenge is CaptchaChallenge {
  return !(
    !challenge ||
    challenge.status !== CaptchaChallengeStatus.PASSED ||
    challenge.verification_event_id !== input.verificationEventId ||
    challenge.user_id !== input.targetUserId ||
    challenge.generation !== input.generation ||
    challenge.case_revision_at_issue !== input.expectedCaseRevision
  );
}
