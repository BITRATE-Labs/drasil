import { reviewTrapCheck, type TrapCheckBinding } from '../trapCheck';
import { Prisma } from '../../db/prisma';
import { getCaptchaSettings } from '../../utils/captchaSettings';
import {
  CaptchaChallenge,
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaseKind,
  ModerationActionRequestStatus,
  VerificationStatus,
} from '../types';
import { type CaptchaChallengeIssueInput, CaptchaChallengeCaseChangedError } from './contracts';
import type { ChallengeDependencies } from './dependencies';

export async function lockCaseRows(
  transaction: Prisma.TransactionClient,
  serverId: string,
  verificationEventId: string
): Promise<void> {
  await transaction.$queryRaw`select guild_id from servers where guild_id = ${serverId} for update`;
  await transaction.$queryRaw`
      select id from verification_events
      where id = ${verificationEventId}::uuid and server_id = ${serverId}
      for update
    `;
}

export function assertIssueMethod(settings: unknown, input: CaptchaChallengeIssueInput): void {
  const current = getCaptchaSettings(settings);
  if (current.method !== input.provider || current.methodRevision !== input.methodRevision) {
    throw new CaptchaChallengeCaseChangedError(
      'The security-check method changed before issuance.'
    );
  }
}

async function lockCaseForIssuance(
  transaction: Prisma.TransactionClient,
  input: CaptchaChallengeIssueInput
): Promise<boolean> {
  const trapSource = input.requestSource === CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE;
  if (trapSource || input.trap) {
    const { trap } = input;
    if (
      !trapSource ||
      !trap ||
      input.requestedBy != null ||
      input.actionRequestId != null ||
      input.passEffect !== trap.passEffect ||
      input.provider !== trap.method ||
      input.methodRevision !== trap.methodRevision ||
      (await reviewTrapCheck(transaction, { ...input, phase: 'issue' }, trap)).outcome !==
        'send_check'
    )
      throw new CaptchaChallengeCaseChangedError('This trap-role case needs review.');
  } else {
    await lockCaseRows(transaction, input.serverId, input.verificationEventId);
  }
  return trapSource;
}

export async function create(
  deps: ChallengeDependencies,
  input: CaptchaChallengeIssueInput
): Promise<CaptchaChallenge> {
  try {
    return (await deps.prisma.$transaction(async (transaction) => {
      const trapSource = await lockCaseForIssuance(transaction, input);
      const pendingCase = await transaction.$queryRaw<
        Array<{
          id: string;
          pass_effect: CaptchaChallengePassEffect;
          settings: Prisma.JsonValue;
          requested_at: Date;
        }>
      >`
          SELECT verification.id::text, server.settings, date_trunc('milliseconds',clock_timestamp()) AS requested_at,
            case
              when ${trapSource} then ${input.passEffect}::captcha_challenge_pass_effect
              when ${input.requestSource}::captcha_challenge_request_source = ${CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN}::captcha_challenge_request_source
                and coalesce(server.settings->>'captcha_pass_action', 'evidence_only') = 'verify_join_only'
              then ${CaptchaChallengePassEffect.VERIFY_JOIN_ONLY}::captcha_challenge_pass_effect
              else ${CaptchaChallengePassEffect.EVIDENCE_ONLY}::captcha_challenge_pass_effect
            end as pass_effect
          FROM verification_events AS verification
          JOIN servers AS server ON server.guild_id = verification.server_id
          WHERE verification.id = ${input.verificationEventId}::uuid
            AND verification.server_id = ${input.serverId}
            AND verification.user_id = ${input.userId}
            AND verification.status = ${VerificationStatus.PENDING}::verification_status
            AND verification.case_kind = ${CaseKind.STANDARD}::case_kind
            AND verification.case_revision = ${input.caseRevision}
            AND case when server.settings ? 'captcha_method' then server.settings->>'captcha_method'
              when server.settings->>'captcha_mode' in ('manual', 'suspicious_join') then 'turnstile' else 'none' end = ${input.provider}
            AND coalesce(server.settings->>'captcha_method_revision', '0') = ${String(input.methodRevision)}
            AND (
              (
                ${input.requestSource}::captcha_challenge_request_source = ${CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN}::captcha_challenge_request_source
                AND coalesce(server.settings->>'captcha_mode', 'off') = 'suspicious_join'
              )
              OR (
                (${trapSource} OR ${input.requestSource}::captcha_challenge_request_source = ${CaptchaChallengeRequestSource.MODERATOR}::captcha_challenge_request_source)
                AND coalesce(server.settings->>'captcha_mode', 'off') in ('manual', 'suspicious_join')
              )
            )
        `;
      if (!pendingCase[0]) {
        throw new CaptchaChallengeCaseChangedError(
          'The case changed before the security check could be created.'
        );
      }
      assertIssueMethod(pendingCase[0].settings, input);
      // Delivery and validation use SQL timestamps. A worker clock must not reorder the evidence.
      const issuedAt = pendingCase[0].requested_at;
      const lifetimeHours = getCaptchaSettings(pendingCase[0].settings).challengeLifetimeHours;
      const challenge = await transaction.captcha_challenges.create({
        data: {
          provider: input.provider,
          method_revision: input.methodRevision,
          verification_event_id: input.verificationEventId,
          server_id: input.serverId,
          user_id: input.userId,
          request_source: input.requestSource,
          pass_effect: pendingCase[0].pass_effect,
          case_revision_at_issue: input.caseRevision,
          link_token_hash: input.tokenHash,
          requested_at: trapSource ? issuedAt : undefined,
          expires_at: trapSource
            ? new Date(issuedAt.getTime() + lifetimeHours * 60 * 60 * 1000)
            : input.expiresAt,
          requested_by: input.requestedBy ?? null,
        },
      });
      await transaction.captcha_challenge_requests.create({
        data: {
          ...(input.trap ? { trap_binding: { ...input.trap } } : {}),
          captcha_challenge_id: challenge.id,
          generation: challenge.generation,
          provider: challenge.provider,
          method_revision: challenge.method_revision,
          request_source: challenge.request_source,
          pass_effect: challenge.pass_effect,
          case_revision_at_issue: challenge.case_revision_at_issue,
          requested_by: challenge.requested_by,
          requested_at: challenge.requested_at,
        },
      });
      await persistMutationReceipt(transaction, input.actionRequestId, {
        challenge_id: challenge.id,
        generation: challenge.generation,
        operation: 'request',
      });
      return challenge;
    })) as CaptchaChallenge;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const existingForCase = await deps.actions.findByCaseId(input.verificationEventId);
      if (existingForCase) {
        throw new Error('This case already has a CAPTCHA challenge.');
      }
      const existingForToken = await deps.prisma.captcha_challenges.findUnique({
        where: { link_token_hash: input.tokenHash },
      });
      if (existingForToken) {
        throw new Error('Could not create a unique CAPTCHA link. Try issuing the check again.');
      }
    }
    throw error;
  }
}

export async function recordDelivery(
  deps: ChallengeDependencies,
  id: string,
  generation: number,
  trap?: TrapCheckBinding
): Promise<boolean> {
  if (trap) {
    return deps.prisma.$transaction(async (tx) => {
      const review = await reviewTrapCheck(
        tx,
        { ...trap, phase: 'delivery', challengeId: id, generation },
        trap
      );
      if (review.outcome !== 'send_check') return false;
      return (
        (await tx.$executeRaw`
          UPDATE captcha_challenges SET delivered_at=now(),updated_at=now()
          WHERE id=${id}::uuid AND generation=${generation} AND status='pending'
            AND delivered_at IS NULL AND delivery_error_code IS NULL AND expires_at>clock_timestamp()
        `) === 1
      );
    });
  }
  const delivered = await deps.prisma.$queryRaw<Array<{ id: string }>>`
      update captcha_challenges as challenge
      set delivered_at = now(),
          delivery_error_code = null,
          updated_at = now()
      from verification_events as verification,
           servers as server
      where challenge.id = ${id}::uuid
        and challenge.request_source <> 'automatic_trap_role'
        and challenge.generation = ${generation}
        and challenge.status = ${CaptchaChallengeStatus.PENDING}::captcha_challenge_status
        and challenge.delivery_error_code is distinct from 'image_key_rotated'
        and verification.id = challenge.verification_event_id
        and verification.status = ${VerificationStatus.PENDING}::verification_status
        and verification.case_kind = ${CaseKind.STANDARD}::case_kind
        and server.guild_id = challenge.server_id
        and coalesce(server.settings->>'captcha_mode', 'off') in ('manual', 'suspicious_join')
        and case when server.settings ? 'captcha_method' then server.settings->>'captcha_method' else 'turnstile' end = challenge.provider::text
        and coalesce(server.settings->>'captcha_method_revision', '0') = challenge.method_revision::text
      returning challenge.id::text
    `;
  return delivered.length === 1;
}

export async function recordPresentation(
  deps: ChallengeDependencies,
  id: string,
  generation: number
): Promise<boolean> {
  const result = await deps.prisma.captcha_challenge_requests.updateMany({
    where: { captcha_challenge_id: id, generation, presented_at: null },
    data: { presented_at: new Date() },
  });
  return result.count === 1;
}

export async function recordPresentationAttempt(
  deps: ChallengeDependencies,
  id: string,
  generation: number
): Promise<boolean> {
  const touched = await deps.prisma.$queryRaw<Array<{ id: string }>>`
      update captcha_challenges as challenge
      set updated_at = now()
      where challenge.id = ${id}::uuid
        and challenge.generation = ${generation}
        and challenge.status = ${CaptchaChallengeStatus.PENDING}::captcha_challenge_status
        and challenge.delivered_at is not null
        and challenge.delivery_error_code is null
        and exists (
          select 1
          from captcha_challenge_requests as request
          where request.captcha_challenge_id = challenge.id
            and request.generation = challenge.generation
            and request.presented_at is null
        )
        and exists (
          select 1
          from verification_events as verification
          where verification.id = challenge.verification_event_id
            and verification.status = ${VerificationStatus.PENDING}::verification_status
        )
        and exists (
          select 1 from servers as server
          where server.guild_id = challenge.server_id
            and server.settings->>'captcha_mode' in ('manual', 'suspicious_join')
            and case when server.settings ? 'captcha_method' then server.settings->>'captcha_method' else 'turnstile' end = challenge.provider::text
            and coalesce(server.settings->>'captcha_method_revision', '0') = challenge.method_revision::text
        )
      returning challenge.id::text
    `;
  return touched.length === 1;
}

export async function recordDeliveryFailure(
  deps: ChallengeDependencies,
  id: string,
  generation: number,
  code: string
): Promise<boolean> {
  const result = await deps.prisma.$queryRaw<Array<{ id: string }>>`
      update captcha_challenges as challenge
      set delivered_at = null, delivery_error_code = ${code.slice(0, 100)}, updated_at = now()
      from servers as server, verification_events as verification
      where challenge.id = ${id}::uuid and challenge.generation = ${generation}
        and challenge.status = 'pending'::captcha_challenge_status
        and challenge.delivery_error_code is distinct from 'image_key_rotated'
        and verification.id = challenge.verification_event_id
        and verification.status = 'pending'::verification_status
        and verification.case_kind = 'standard'::case_kind
        and server.guild_id = challenge.server_id
        and server.settings->>'captcha_mode' in ('manual', 'suspicious_join')
        and case when server.settings ? 'captcha_method' then server.settings->>'captcha_method' else 'turnstile' end = challenge.provider::text
        and coalesce(server.settings->>'captcha_method_revision', '0') = challenge.method_revision::text
      returning challenge.id::text
    `;
  return result.length === 1;
}

export async function persistMutationReceipt(
  transaction: Prisma.TransactionClient,
  actionRequestId: string | undefined,
  receipt: Prisma.JsonObject
): Promise<void> {
  if (!actionRequestId) {
    return;
  }
  const updated = await transaction.$executeRaw`
      update moderation_action_requests
      set metadata = coalesce(metadata, '{}'::jsonb) || ${JSON.stringify({
        captcha_mutation_receipt: receipt,
      })}::jsonb,
          updated_at = now()
      where id = ${actionRequestId}::uuid
        and status = ${ModerationActionRequestStatus.PROCESSING}::moderation_action_request_status
    `;
  if (updated !== 1) {
    throw new Error('The security-check action changed before its mutation was recorded.');
  }
}
