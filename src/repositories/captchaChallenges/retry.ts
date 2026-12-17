import { Prisma } from '../../db/prisma';
import {
  CaptchaChallenge,
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestOutcome,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaseKind,
  ModerationActionRequestStatus,
  VerificationStatus,
} from '../types';
import {
  type CaptchaChallengeRetryRecord,
  type CaptchaChallengeRetryState,
  type CaptchaChallengeRetryInput,
  CaptchaChallengeCaseChangedError,
} from './contracts';
import type { ChallengeDependencies } from './dependencies';
import { lockCaseRows, assertIssueMethod, persistMutationReceipt } from './issuance';

function getCaptchaChallengeRetryState(
  challenge: CaptchaChallengeRetryRecord
): CaptchaChallengeRetryState | null {
  const keyPrefix = `${challenge.id}:${challenge.generation}`;
  if (challenge.status === CaptchaChallengeStatus.PENDING) {
    if (!challenge.delivery_error_code) {
      return null;
    }
    return {
      activePresentationRequestKey: `captcha:attention:${keyPrefix}:delivery-failed`,
      deliveryErrorCode: challenge.delivery_error_code,
      outcome: CaptchaChallengeRequestOutcome.DELIVERY_FAILED,
      outcomeAt: challenge.updated_at,
      pendingDeliveryFailure: true,
    };
  }
  switch (challenge.status) {
    case CaptchaChallengeStatus.FAILED:
      return {
        activePresentationRequestKey: `captcha:attention:${keyPrefix}:submission-limit`,
        deliveryErrorCode: null,
        outcome: CaptchaChallengeRequestOutcome.FAILED,
        outcomeAt: challenge.updated_at,
        pendingDeliveryFailure: false,
      };
    case CaptchaChallengeStatus.EXPIRED:
      return {
        activePresentationRequestKey: `captcha:attention:${keyPrefix}:expired`,
        deliveryErrorCode: null,
        outcome: CaptchaChallengeRequestOutcome.EXPIRED,
        outcomeAt: challenge.updated_at,
        pendingDeliveryFailure: false,
      };
    case CaptchaChallengeStatus.BYPASSED:
      return {
        activePresentationRequestKey: `captcha:presentation:${keyPrefix}:bypassed`,
        deliveryErrorCode: null,
        outcome: CaptchaChallengeRequestOutcome.BYPASSED,
        outcomeAt: challenge.bypassed_at ?? challenge.updated_at,
        pendingDeliveryFailure: false,
      };
    case CaptchaChallengeStatus.CANCELLED:
      return {
        activePresentationRequestKey: `captcha:presentation:${keyPrefix}:cancelled`,
        deliveryErrorCode: null,
        outcome: CaptchaChallengeRequestOutcome.CANCELLED,
        outcomeAt: challenge.cancelled_at ?? challenge.updated_at,
        pendingDeliveryFailure: false,
      };
    default:
      return null;
  }
}

export async function retry(
  deps: ChallengeDependencies,
  input: CaptchaChallengeRetryInput
): Promise<CaptchaChallenge> {
  return (await deps.prisma.$transaction(async (transaction) => {
    await lockCaseRows(transaction, input.serverId, input.verificationEventId);
    const pendingCase = await transaction.$queryRaw<
      Array<{ id: string; pass_effect: CaptchaChallengePassEffect; settings: Prisma.JsonValue }>
    >`
        SELECT verification.id::text, server.settings,
          case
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
              ${input.requestSource}::captcha_challenge_request_source = ${CaptchaChallengeRequestSource.MODERATOR}::captcha_challenge_request_source
              AND coalesce(server.settings->>'captcha_mode', 'off') in ('manual', 'suspicious_join')
            )
          )
      `;
    if (!pendingCase[0]) {
      throw new CaptchaChallengeCaseChangedError(
        'The case changed before the security check could be retried.'
      );
    }
    assertIssueMethod(pendingCase[0].settings, input);
    await transaction.$queryRaw`
        select id from captcha_challenges where id = ${input.expectedChallengeId}::uuid
          and verification_event_id = ${input.verificationEventId}::uuid
          and server_id = ${input.serverId} and user_id = ${input.userId}
        for update
      `;
    const existing = await transaction.captcha_challenges.findUnique({
      where: { id: input.expectedChallengeId },
    });
    if (
      !existing ||
      existing.verification_event_id !== input.verificationEventId ||
      existing.server_id !== input.serverId ||
      existing.user_id !== input.userId ||
      existing.generation !== input.expectedGeneration
    ) {
      throw new Error('The security check changed before it could be retried.');
    }
    if (existing.status === CaptchaChallengeStatus.PASSED) {
      throw new Error('This case has already passed its security check.');
    }
    const retryState = getCaptchaChallengeRetryState(existing);
    if (!retryState) {
      throw new Error('This CAPTCHA challenge is not eligible for retry.');
    }
    if (retryState.activePresentationRequestKey) {
      const activeAttention = await transaction.$queryRaw<Array<{ id: string }>>`
          select request.id::text
          from moderation_action_requests as request
          where request.idempotency_key = ${retryState.activePresentationRequestKey}
            and request.status in (
              ${ModerationActionRequestStatus.QUEUED}::moderation_action_request_status,
              ${ModerationActionRequestStatus.PROCESSING}::moderation_action_request_status
            )
          for update
        `;
      if (activeAttention[0]) {
        throw new Error(
          'The current security-check status is still being delivered. Wait a moment and try again.'
        );
      }
    }

    const archivedGeneration = await transaction.captcha_challenge_requests.updateMany({
      where: {
        captcha_challenge_id: existing.id,
        generation: existing.generation,
        outcome: null,
      },
      data: {
        outcome: retryState.outcome,
        outcome_at: retryState.outcomeAt,
        delivery_error_code: retryState.deliveryErrorCode,
      },
    });
    if (archivedGeneration.count !== 1) {
      throw new Error('The CAPTCHA challenge history changed while retrying.');
    }

    const updated = await transaction.captcha_challenges.updateMany({
      where: {
        id: existing.id,
        generation: existing.generation,
        status: existing.status,
        ...(retryState.pendingDeliveryFailure
          ? { delivery_error_code: retryState.deliveryErrorCode }
          : {}),
      },
      data: {
        status: CaptchaChallengeStatus.PENDING,
        provider: input.provider,
        method_revision: input.methodRevision,
        request_source: input.requestSource,
        pass_effect: pendingCase[0].pass_effect,
        generation: { increment: 1 },
        case_revision_at_issue: input.caseRevision,
        link_token_hash: input.tokenHash,
        expires_at: input.expiresAt,
        submission_count: 0,
        requested_by: input.requestedBy ?? null,
        requested_at: new Date(),
        delivered_at: null,
        delivery_error_code: null,
        bypassed_by: null,
        bypassed_at: null,
        bypass_reason: null,
        cancelled_at: null,
        updated_at: new Date(),
      },
    });
    if (updated.count !== 1) {
      throw new Error('The CAPTCHA challenge changed while retrying.');
    }
    const retried = await transaction.captcha_challenges.findUniqueOrThrow({
      where: { id: existing.id },
    });
    await transaction.captcha_challenge_requests.create({
      data: {
        captcha_challenge_id: retried.id,
        generation: retried.generation,
        provider: retried.provider,
        method_revision: retried.method_revision,
        request_source: retried.request_source,
        pass_effect: retried.pass_effect,
        case_revision_at_issue: retried.case_revision_at_issue,
        requested_by: retried.requested_by,
        requested_at: retried.requested_at,
      },
    });
    await persistMutationReceipt(transaction, input.actionRequestId, {
      challenge_id: retried.id,
      generation: retried.generation,
      operation: 'retry',
    });
    return retried;
  })) as CaptchaChallenge;
}

export async function bypass(
  deps: ChallengeDependencies,
  id: string,
  generation: number,
  moderatorId: string,
  reason: string,
  actionRequestId?: string,
  expectedCaseRevision?: number
): Promise<CaptchaChallenge | null> {
  const normalizedReason = reason.trim();
  if (!normalizedReason) {
    throw new Error('A reason is required to continue without the security check.');
  }
  const boundedReason = normalizedReason.slice(0, 1000);
  const bypassedAt = new Date();
  return (await deps.prisma.$transaction(async (transaction) => {
    const binding = await transaction.captcha_challenges.findUnique({
      where: { id },
      select: { server_id: true, verification_event_id: true },
    });
    if (!binding) return null;
    await lockCaseRows(transaction, binding.server_id, binding.verification_event_id);
    const eligible = await transaction.$queryRaw<
      Array<{
        delivery_error_code: string | null;
        id: string;
        status: CaptchaChallengeStatus;
      }>
    >`
        select challenge.id::text, challenge.status, challenge.delivery_error_code
        from captcha_challenges as challenge
        join verification_events as verification
          on verification.id = challenge.verification_event_id
        join servers as server
          on server.guild_id = challenge.server_id
        where challenge.id = ${id}::uuid
          and challenge.server_id = ${binding.server_id}
          and challenge.verification_event_id = ${binding.verification_event_id}::uuid
          and challenge.generation = ${generation}
          and challenge.status in (
            ${CaptchaChallengeStatus.PENDING}::captcha_challenge_status,
            ${CaptchaChallengeStatus.FAILED}::captcha_challenge_status,
            ${CaptchaChallengeStatus.EXPIRED}::captcha_challenge_status
          )
          and verification.status = ${VerificationStatus.PENDING}::verification_status
          and verification.case_kind = ${CaseKind.STANDARD}::case_kind
          and (${expectedCaseRevision ?? null}::int is null or verification.case_revision = ${expectedCaseRevision ?? null}::int)
        for update of challenge
      `;
    if (!eligible[0]) {
      return null;
    }
    const attentionReason =
      eligible[0].status === CaptchaChallengeStatus.FAILED
        ? 'submission-limit'
        : eligible[0].status === CaptchaChallengeStatus.EXPIRED
          ? 'expired'
          : eligible[0].delivery_error_code
            ? 'delivery-failed'
            : null;
    if (attentionReason) {
      const activeAttention = await transaction.$queryRaw<Array<{ id: string }>>`
          select request.id::text
          from moderation_action_requests as request
          where request.idempotency_key = ${`captcha:attention:${id}:${generation}:${attentionReason}`}
            and request.status in (
              ${ModerationActionRequestStatus.QUEUED}::moderation_action_request_status,
              ${ModerationActionRequestStatus.PROCESSING}::moderation_action_request_status
            )
          for update
        `;
      if (activeAttention[0]) {
        return null;
      }
    }
    const result = await transaction.captcha_challenges.updateMany({
      where: {
        id,
        generation,
        status: {
          in: [
            CaptchaChallengeStatus.PENDING,
            CaptchaChallengeStatus.FAILED,
            CaptchaChallengeStatus.EXPIRED,
          ],
        },
      },
      data: {
        status: CaptchaChallengeStatus.BYPASSED,
        bypassed_by: moderatorId,
        bypassed_at: bypassedAt,
        bypass_reason: boundedReason,
        updated_at: bypassedAt,
      },
    });
    if (result.count !== 1) {
      return null;
    }
    await transaction.captcha_challenge_bypasses.create({
      data: {
        captcha_challenge_id: id,
        generation,
        moderator_id: moderatorId,
        reason: boundedReason,
        bypassed_at: bypassedAt,
      },
    });
    await persistMutationReceipt(transaction, actionRequestId, {
      challenge_id: id,
      generation,
      operation: 'bypass',
    });
    return await transaction.captcha_challenges.findUnique({ where: { id } });
  })) as CaptchaChallenge | null;
}
