import { CaptchaChallenge, CaptchaChallengeStatus, VerificationStatus } from '../types';
import type { ChallengeDependencies } from './dependencies';

export async function findExpiredNeedingAttention(
  deps: ChallengeDependencies,
  limit: number
): Promise<CaptchaChallenge[]> {
  return findNeedingAttention(deps, CaptchaChallengeStatus.EXPIRED, 'expired', limit);
}

export async function findCancelledNeedingPresentation(
  deps: ChallengeDependencies,
  limit: number
): Promise<CaptchaChallenge[]> {
  return await deps.prisma.$queryRaw<CaptchaChallenge[]>`
      select challenge.*
      from captcha_challenges as challenge
      where challenge.status = ${CaptchaChallengeStatus.CANCELLED}::captcha_challenge_status
        and not exists (
          select 1
          from moderation_action_requests as request
          where request.idempotency_key = concat(
            'captcha:presentation:',
            challenge.id::text,
            ':',
            challenge.generation::text,
            ':cancelled'
          )
            and request.status in (
              'queued'::moderation_action_request_status,
              'processing'::moderation_action_request_status,
              'completed'::moderation_action_request_status
            )
        )
      order by coalesce(
        (
          select max(request.updated_at)
          from moderation_action_requests as request
          where request.idempotency_key = concat(
            'captcha:presentation:',
            challenge.id::text,
            ':',
            challenge.generation::text,
            ':cancelled'
          )
            and request.status = 'failed'::moderation_action_request_status
        ),
        challenge.updated_at
      ) asc nulls first,
      challenge.id asc
      limit ${Math.max(1, Math.min(limit, 100))}
    `;
}

export async function findBypassedNeedingPresentation(
  deps: ChallengeDependencies,
  limit: number
): Promise<CaptchaChallenge[]> {
  return await deps.prisma.$queryRaw<CaptchaChallenge[]>`
      select challenge.*
      from captcha_challenges as challenge
      where challenge.status = ${CaptchaChallengeStatus.BYPASSED}::captcha_challenge_status
        and not exists (
          select 1
          from moderation_action_requests as request
          where request.idempotency_key = concat(
            'captcha:presentation:',
            challenge.id::text,
            ':',
            challenge.generation::text,
            ':bypassed'
          )
            and request.status in (
              'queued'::moderation_action_request_status,
              'processing'::moderation_action_request_status,
              'completed'::moderation_action_request_status
            )
        )
      order by coalesce(
        (
          select max(request.updated_at)
          from moderation_action_requests as request
          where request.idempotency_key = concat(
            'captcha:presentation:',
            challenge.id::text,
            ':',
            challenge.generation::text,
            ':bypassed'
          )
            and request.status = 'failed'::moderation_action_request_status
        ),
        challenge.updated_at
      ) asc nulls first,
      challenge.id asc
      limit ${Math.max(1, Math.min(limit, 100))}
    `;
}

export async function findDeliveredNeedingPresentation(
  deps: ChallengeDependencies,
  limit: number
): Promise<CaptchaChallenge[]> {
  return await deps.prisma.$queryRaw<CaptchaChallenge[]>`
      select challenge.*
      from captcha_challenges as challenge
      join captcha_challenge_requests as request
        on request.captcha_challenge_id = challenge.id
        and request.generation = challenge.generation
      join verification_events as verification
        on verification.id = challenge.verification_event_id
      where challenge.status = ${CaptchaChallengeStatus.PENDING}::captcha_challenge_status
        and challenge.delivered_at is not null
        and challenge.delivery_error_code is null
        and request.presented_at is null
        and verification.status = ${VerificationStatus.PENDING}::verification_status
      order by challenge.updated_at asc, challenge.id asc
      limit ${Math.max(1, Math.min(limit, 100))}
    `;
}

export async function findPassedNeedingApplication(
  deps: ChallengeDependencies,
  limit: number
): Promise<CaptchaChallenge[]> {
  return await deps.prisma.$queryRaw<CaptchaChallenge[]>`
      select challenge.*
      from captcha_challenges as challenge
      where challenge.status = ${CaptchaChallengeStatus.PASSED}::captcha_challenge_status
        and not exists (
          select 1
          from moderation_action_requests as request
          where request.idempotency_key = concat(
            'captcha:apply:',
            challenge.id::text,
            ':',
            challenge.generation::text
          )
            and request.status in (
              'queued'::moderation_action_request_status,
              'processing'::moderation_action_request_status,
              'completed'::moderation_action_request_status
            )
        )
      order by coalesce(
        (
          select max(request.updated_at)
          from moderation_action_requests as request
          where request.idempotency_key = concat(
            'captcha:apply:',
            challenge.id::text,
            ':',
            challenge.generation::text
          )
            and request.status = 'failed'::moderation_action_request_status
        ),
        challenge.updated_at
      ) asc nulls first
      limit ${Math.max(1, Math.min(limit, 100))}
    `;
}

export async function findFailedNeedingAttention(
  deps: ChallengeDependencies,
  limit: number
): Promise<CaptchaChallenge[]> {
  return findNeedingAttention(deps, CaptchaChallengeStatus.FAILED, 'submission-limit', limit);
}

export async function findDeliveryFailuresNeedingAttention(
  deps: ChallengeDependencies,
  limit: number
): Promise<CaptchaChallenge[]> {
  return await deps.prisma.$queryRaw<CaptchaChallenge[]>`
      select challenge.*
      from captcha_challenges as challenge
      join verification_events as verification
        on verification.id = challenge.verification_event_id
      where challenge.status = ${CaptchaChallengeStatus.PENDING}::captcha_challenge_status
        and challenge.delivered_at is null
        and challenge.delivery_error_code is not null
        and verification.status = ${VerificationStatus.PENDING}::verification_status
        and not exists (
          select 1
          from moderation_action_requests as request
          where request.idempotency_key = concat(
            'captcha:attention:',
            challenge.id::text,
            ':',
            challenge.generation::text,
            ':delivery-failed'
          )
            and request.status in (
              'queued'::moderation_action_request_status,
              'processing'::moderation_action_request_status,
              'completed'::moderation_action_request_status
            )
        )
      order by challenge.updated_at asc nulls first
      limit ${Math.max(1, Math.min(limit, 100))}
    `;
}

async function findNeedingAttention(
  deps: ChallengeDependencies,
  status: CaptchaChallengeStatus,
  reasonKey: string,
  limit: number
): Promise<CaptchaChallenge[]> {
  return await deps.prisma.$queryRaw<CaptchaChallenge[]>`
      select challenge.*
      from captcha_challenges as challenge
      join verification_events as verification
        on verification.id = challenge.verification_event_id
      where challenge.status = ${status}::captcha_challenge_status
        and verification.status = 'pending'::verification_status
        and not exists (
          select 1
          from moderation_action_requests as request
          where request.idempotency_key = concat(
            'captcha:attention:',
            challenge.id::text,
            ':',
            challenge.generation::text,
            ${`:${reasonKey}`}::text
          )
            and request.status in (
              'queued'::moderation_action_request_status,
              'processing'::moderation_action_request_status,
              'completed'::moderation_action_request_status
            )
        )
      order by challenge.updated_at asc nulls first
      limit ${Math.max(1, Math.min(limit, 100))}
    `;
}
