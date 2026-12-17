import { CaptchaChallenge, CaptchaChallengeStatus, CaseKind, VerificationStatus } from '../types';
import type { ChallengeDependencies } from './dependencies';
import type { Prisma } from '../../db/prisma';

async function cancelLockedChallenges(
  transaction: Prisma.TransactionClient,
  candidates: readonly CaptchaChallenge[]
): Promise<CaptchaChallenge[]> {
  const cancelled: CaptchaChallenge[] = [];
  for (const candidate of candidates) {
    const cancelledAt = new Date();
    const result = await transaction.captcha_challenges.updateMany({
      where: {
        id: candidate.id,
        generation: candidate.generation,
        status: CaptchaChallengeStatus.PENDING,
      },
      data: {
        status: CaptchaChallengeStatus.CANCELLED,
        cancelled_at: cancelledAt,
        updated_at: cancelledAt,
      },
    });
    if (result.count === 1) {
      cancelled.push(
        (await transaction.captcha_challenges.findUniqueOrThrow({
          where: { id: candidate.id },
        })) as CaptchaChallenge
      );
    }
  }
  return cancelled;
}

export async function cancelPendingForCase(
  deps: ChallengeDependencies,
  verificationEventId: string
): Promise<boolean> {
  const result = await deps.prisma.captcha_challenges.updateMany({
    where: {
      verification_event_id: verificationEventId,
      status: CaptchaChallengeStatus.PENDING,
    },
    data: {
      status: CaptchaChallengeStatus.CANCELLED,
      cancelled_at: new Date(),
      updated_at: new Date(),
    },
  });
  return result.count > 0;
}

export async function cancelPendingForDisabledServers(
  deps: ChallengeDependencies,
  limit: number
): Promise<CaptchaChallenge[]> {
  return (await deps.prisma.$transaction(async (transaction) => {
    const candidates = await transaction.$queryRaw<CaptchaChallenge[]>`
        select challenge.*
        from captcha_challenges as challenge
        join servers as server on server.guild_id = challenge.server_id
        where challenge.status = ${CaptchaChallengeStatus.PENDING}::captcha_challenge_status
          and (
            coalesce(server.settings->>'captcha_mode', 'off') = 'off'
            or case when server.settings ? 'captcha_method' then server.settings->>'captcha_method'
              when server.settings->>'captcha_mode' in ('manual', 'suspicious_join') then 'turnstile' else 'none' end
              is distinct from challenge.provider::text
            or coalesce(server.settings->>'captcha_method_revision', '0') <> challenge.method_revision::text
          )
        order by challenge.requested_at asc
        limit ${Math.max(1, Math.min(limit, 100))}
        for update of challenge, server skip locked
      `;
    return cancelLockedChallenges(transaction, candidates);
  })) as CaptchaChallenge[];
}

export async function cancelPendingForTerminalCases(
  deps: ChallengeDependencies,
  limit: number
): Promise<CaptchaChallenge[]> {
  return (await deps.prisma.$transaction(async (transaction) => {
    const candidates = await transaction.$queryRaw<CaptchaChallenge[]>`
        select challenge.*
        from captcha_challenges as challenge
        join verification_events as verification
          on verification.id = challenge.verification_event_id
        where challenge.status = ${CaptchaChallengeStatus.PENDING}::captcha_challenge_status
          and (
            verification.status <> ${VerificationStatus.PENDING}::verification_status
            or verification.case_kind = ${CaseKind.COMPROMISED_ACCOUNT}::case_kind
          )
        order by challenge.updated_at asc
        limit ${Math.max(1, Math.min(limit, 100))}
        for update of verification, challenge skip locked
      `;
    return cancelLockedChallenges(transaction, candidates);
  })) as CaptchaChallenge[];
}

export async function expirePending(
  deps: ChallengeDependencies,
  now: Date,
  limit: number
): Promise<CaptchaChallenge[]> {
  return (await deps.prisma.$transaction(async (transaction) => {
    const candidates = await transaction.$queryRaw<CaptchaChallenge[]>`
        select challenge.*
        from captcha_challenges as challenge
        join verification_events as verification
          on verification.id = challenge.verification_event_id
        join servers as server on server.guild_id = challenge.server_id
        where challenge.status = ${CaptchaChallengeStatus.PENDING}::captcha_challenge_status
          and challenge.expires_at <= ${now}
          and verification.status = ${VerificationStatus.PENDING}::verification_status
          and verification.case_kind <> ${CaseKind.COMPROMISED_ACCOUNT}::case_kind
          and server.settings->>'captcha_mode' in ('manual', 'suspicious_join')
          and case when server.settings ? 'captcha_method' then server.settings->>'captcha_method' else 'turnstile' end = challenge.provider::text
          and coalesce(server.settings->>'captcha_method_revision', '0') = challenge.method_revision::text
        order by challenge.expires_at asc
        limit ${Math.max(1, Math.min(limit, 100))}
        for update of challenge, verification, server skip locked
      `;
    const expired: CaptchaChallenge[] = [];
    for (const candidate of candidates) {
      const result = await transaction.captcha_challenges.updateMany({
        where: {
          id: candidate.id,
          generation: candidate.generation,
          status: CaptchaChallengeStatus.PENDING,
          expires_at: { lte: now },
        },
        data: { status: CaptchaChallengeStatus.EXPIRED, updated_at: now },
      });
      if (result.count === 1) {
        expired.push(
          (await transaction.captcha_challenges.findUniqueOrThrow({
            where: { id: candidate.id },
          })) as CaptchaChallenge
        );
      }
    }
    return expired;
  })) as CaptchaChallenge[];
}

export async function markStaleUndelivered(
  deps: ChallengeDependencies,
  staleBefore: Date,
  limit: number
): Promise<CaptchaChallenge[]> {
  const now = new Date();
  const candidates = await deps.prisma.captcha_challenges.findMany({
    where: {
      status: CaptchaChallengeStatus.PENDING,
      delivered_at: null,
      delivery_error_code: null,
      updated_at: { lte: staleBefore },
      expires_at: { gt: now },
    },
    orderBy: { updated_at: 'asc' },
    take: Math.max(1, Math.min(limit, 100)),
  });
  const interrupted: CaptchaChallenge[] = [];
  for (const candidate of candidates) {
    const result = await deps.prisma.$queryRaw<Array<{ id: string }>>`
        update captcha_challenges as challenge
        set delivery_error_code = 'delivery_interrupted', updated_at = now()
        from servers as server, verification_events as verification
        where challenge.id = ${candidate.id}::uuid
          and challenge.generation = ${candidate.generation}
          and challenge.status = 'pending'::captcha_challenge_status
          and challenge.delivered_at is null and challenge.delivery_error_code is null
          and challenge.updated_at = ${candidate.updated_at}
          and challenge.expires_at > ${now}
          and verification.id = challenge.verification_event_id
          and verification.status = 'pending'::verification_status
          and verification.case_kind = 'standard'::case_kind
          and server.guild_id = challenge.server_id
          and server.settings->>'captcha_mode' in ('manual', 'suspicious_join')
          and case when server.settings ? 'captcha_method' then server.settings->>'captcha_method' else 'turnstile' end = challenge.provider::text
          and coalesce(server.settings->>'captcha_method_revision', '0') = challenge.method_revision::text
        returning challenge.id::text
      `;
    if (result.length === 1) {
      const refreshed = await deps.actions.findById(candidate.id);
      if (refreshed) {
        interrupted.push(refreshed);
      }
    }
  }
  return interrupted;
}
