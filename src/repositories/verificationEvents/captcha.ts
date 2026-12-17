import { claimLease, expiredLease } from './leases';
import { reviewTrapCheck, settleTrapRelease } from '../trapCheck';
import { RepositoryError } from '../BaseRepository';
import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../types';
import {
  CAPTCHA_FINALIZATION_ATTEMPT_PREFIX,
  CAPTCHA_PRESENTATION_ATTEMPT_PREFIX,
} from '../../utils/caseRoleRelease';
import type { VerificationEventDependencies } from './dependencies';
import type {
  CaptchaVerificationCompletionInput,
  CaptchaPresentationClaimInput,
} from './contracts';
import { handleRepositoryError as handleError } from '../repositoryErrors';

export async function completeCaptchaVerification(
  deps: VerificationEventDependencies,
  input: CaptchaVerificationCompletionInput
): Promise<VerificationEvent | null> {
  try {
    return await deps.prisma.$transaction(async (transaction) => {
      if (input.trap) {
        if (!input.releaseAttemptId) return null;
        const review = await reviewTrapCheck(
          transaction,
          {
            serverId: input.serverId,
            userId: input.userId,
            verificationEventId: input.id,
            caseRevision: input.expectedCaseRevision,
            challengeId: input.challengeId,
            generation: input.generation,
            phase: 'pass',
            releaseAttemptId: input.releaseAttemptId,
          },
          input.trap
        );
        if (review.outcome !== 'restore' || input.resolvedBy !== 'drasil:captcha') return null;
        // The complete trap decision, including independent reports, is locked above.
        const resolved = await transaction.$queryRaw<VerificationEvent[]>`
            UPDATE verification_events AS v SET status='verified',resolved_by=${input.resolvedBy},
              resolved_at=now(),notes='Security check completed.',updated_at=now(),
              metadata=(v.metadata - 'trap_release') || jsonb_build_object('captcha_resolution',jsonb_build_object(
                'release_attempt_id',${input.releaseAttemptId}::text,
                'challenge_id',${input.challengeId}::text,'generation',${input.generation}::integer,
                'resolved_at',to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'protocol_revision',${review.binding.revision}::integer,
                'case_role_id',${review.binding.caseRoleId}::text,
                'trap_role_id',${review.binding.roleId}::text,
                'joined_at',${review.binding.joinedAt}::text,
                'decision','restore','reason',${review.reason}::text))
            WHERE v.id=${input.id}::uuid AND v.server_id=${input.serverId} AND v.user_id=${input.userId}
              AND v.case_revision=${input.expectedCaseRevision} AND v.status='pending'
              AND v.case_kind='standard' AND v.containment_status='not_applicable'
              AND NOT EXISTS(SELECT 1 FROM verification_events other WHERE other.server_id=v.server_id
                AND other.user_id=v.user_id AND other.status='pending' AND other.id<>v.id)
            RETURNING v.*
          `;
        const completed = resolved.at(0);
        if (completed) await settleTrapRelease(transaction, review.binding, input.resolvedBy);
        return completed ?? null;
      }
      // Separate lock statements preserve the parent order and force a fresh snapshot after waits.
      await transaction.$queryRaw`
          SELECT server.guild_id FROM servers AS server
          WHERE server.guild_id = ${input.serverId} FOR UPDATE
        `;
      await transaction.$queryRaw`
          SELECT id FROM verification_events WHERE id = ${input.id}::uuid
            AND server_id = ${input.serverId} FOR UPDATE
        `;
      await transaction.$queryRaw`
          SELECT id FROM captcha_challenges WHERE id = ${input.challengeId}::uuid
            AND verification_event_id = ${input.id}::uuid FOR UPDATE
        `;
      const rows = await transaction.$queryRaw<VerificationEvent[]>`
        UPDATE verification_events AS target
        SET
          status = ${VerificationStatus.VERIFIED}::verification_status,
          resolved_by = ${input.resolvedBy},
          resolved_at = ${input.resolvedAt},
          notes = 'Security check completed.',
          attention_state = ${CaseAttentionState.REVIEW_REQUIRED}::case_attention_state,
          containment_status = ${CaseContainmentStatus.NOT_APPLICABLE}::case_containment_status,
          quarantine_attempt_id = NULL,
          quarantine_lease_renewed_at = NULL,
          parked_at = NULL,
          parked_by = NULL,
          metadata = CASE
            WHEN jsonb_typeof(target.metadata) = 'object' THEN target.metadata
            ELSE '{}'::jsonb
          END || jsonb_build_object(
            'captcha_resolution',
            jsonb_build_object(
              'challenge_id', ${input.challengeId}::text,
              'generation', ${input.generation}::integer,
              'resolved_at', ${input.resolvedAt.toISOString()}::text
            )
          ),
          updated_at = now()
        WHERE target.id = ${input.id}::uuid
          AND target.server_id = ${input.serverId}
          AND target.user_id = ${input.userId}
          AND target.status = ${VerificationStatus.PENDING}::verification_status
          AND target.case_kind = ${CaseKind.STANDARD}::case_kind
          AND target.containment_status <> ${CaseContainmentStatus.IN_PROGRESS}::case_containment_status
          AND target.case_revision = ${input.expectedCaseRevision}
          AND EXISTS (
            SELECT 1
            FROM captcha_challenges AS challenge
            WHERE challenge.id = ${input.challengeId}::uuid
              AND challenge.verification_event_id = target.id
              AND challenge.server_id = target.server_id
              AND challenge.user_id = target.user_id
              AND EXISTS (
                SELECT 1 FROM servers AS server
                WHERE server.guild_id = target.server_id
                  AND server.settings->>'captcha_mode' = 'suspicious_join'
                  AND server.settings->>'captcha_pass_action' = 'verify_join_only'
                  AND case when server.settings ? 'captcha_method' then server.settings->>'captcha_method'
                    when server.settings->>'captcha_mode' in ('manual', 'suspicious_join') then 'turnstile' else 'none' end = challenge.provider::text
                  AND coalesce(server.settings->>'captcha_method_revision', '0') = challenge.method_revision::text
              )
              AND challenge.generation = ${input.generation}
              AND challenge.case_revision_at_issue = ${input.expectedCaseRevision}
              AND challenge.status = ${CaptchaChallengeStatus.PASSED}::captcha_challenge_status
              AND challenge.request_source = ${CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN}::captcha_challenge_request_source
              AND challenge.pass_effect = ${CaptchaChallengePassEffect.VERIFY_JOIN_ONLY}::captcha_challenge_pass_effect
          )
          AND EXISTS (
            SELECT 1 FROM detection_events AS evidence
            WHERE evidence.latest_verification_event_id = target.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM detection_events AS evidence
            WHERE evidence.latest_verification_event_id = target.id
              AND evidence.detection_type NOT IN ('new_account'::detection_type, 'rejoin_after_kick'::detection_type)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM verification_events AS other
            WHERE other.server_id = target.server_id
              AND other.user_id = target.user_id
              AND other.status = ${VerificationStatus.PENDING}::verification_status
              AND other.id <> target.id
          )
        RETURNING target.*
      `;
      return rows[0] ?? null;
    });
  } catch (error) {
    handleError(error, 'completeCaptchaVerification');
  }
}

export async function claimCaptchaPresentation(
  deps: VerificationEventDependencies,
  input: CaptchaPresentationClaimInput
): Promise<VerificationEvent | null> {
  if (!input.attemptId.startsWith(CAPTCHA_PRESENTATION_ATTEMPT_PREFIX)) {
    throw new RepositoryError('CAPTCHA presentation requires a presentation attempt ID.');
  }
  try {
    const rows = await deps.prisma.$queryRaw<VerificationEvent[]>`
        UPDATE verification_events AS target
        SET
          containment_status = ${CaseContainmentStatus.IN_PROGRESS}::case_containment_status,
          quarantine_attempt_id = ${input.attemptId},
          quarantine_lease_renewed_at = now(),
          updated_at = now()
        WHERE target.id = ${input.id}::uuid
          AND target.server_id = ${input.serverId}
          AND target.user_id = ${input.userId}
          AND target.status = ${VerificationStatus.PENDING}::verification_status
          AND target.case_kind = ${CaseKind.STANDARD}::case_kind
          AND (
            (
              target.containment_status <> ${CaseContainmentStatus.IN_PROGRESS}::case_containment_status
              AND target.quarantine_attempt_id IS NULL
            )
            OR (
              target.containment_status = ${CaseContainmentStatus.IN_PROGRESS}::case_containment_status
              AND target.quarantine_attempt_id = ${input.attemptId}
            )
          )
          AND EXISTS (
            SELECT 1
            FROM captcha_challenges AS challenge
            WHERE challenge.id = ${input.challengeId}::uuid
              AND challenge.verification_event_id = target.id
              AND challenge.server_id = target.server_id
              AND challenge.user_id = target.user_id
              AND challenge.generation = ${input.generation}
              AND challenge.status = ${input.expectedStatus}::captcha_challenge_status
              AND (
                ${input.requireDeliveryError ?? false} = false
                OR (
                  challenge.delivered_at IS NULL
                  AND challenge.delivery_error_code IS NOT NULL
                )
              )
          )
        RETURNING target.*
      `;
    return rows[0] ?? null;
  } catch (error) {
    handleError(error, 'claimCaptchaPresentation');
  }
}

export async function claimCaptchaFinalization(
  deps: VerificationEventDependencies,
  input: CaptchaVerificationCompletionInput,
  attemptId: string,
  staleBefore: Date
): Promise<VerificationEvent | null> {
  if (!attemptId.startsWith(CAPTCHA_FINALIZATION_ATTEMPT_PREFIX)) {
    throw new RepositoryError('Invalid CAPTCHA finalization attempt ID.');
  }
  try {
    const claimed = await deps.prisma.verification_events.updateMany({
      where: {
        id: input.id,
        server_id: input.serverId,
        user_id: input.userId,
        status: VerificationStatus.VERIFIED,
        resolved_by: input.resolvedBy,
        case_revision: input.expectedCaseRevision,
        AND: [
          {
            metadata: {
              path: ['captcha_resolution', 'challenge_id'],
              equals: input.challengeId,
            },
          },
          {
            metadata: {
              path: ['captcha_resolution', 'generation'],
              equals: input.generation,
            },
          },
          {
            OR: [
              {
                containment_status: { not: CaseContainmentStatus.IN_PROGRESS },
                quarantine_attempt_id: null,
              },
              {
                containment_status: CaseContainmentStatus.IN_PROGRESS,
                OR: [
                  { quarantine_attempt_id: attemptId },
                  {
                    quarantine_attempt_id: { startsWith: CAPTCHA_FINALIZATION_ATTEMPT_PREFIX },
                    ...expiredLease(staleBefore),
                  },
                ],
              },
            ],
          },
        ],
      },
      data: claimLease(attemptId),
    });
    if (claimed.count !== 1) {
      return null;
    }
    return (await deps.prisma.verification_events.findUnique({
      where: { id: input.id },
    })) as VerificationEvent | null;
  } catch (error) {
    handleError(error, 'claimCaptchaFinalization');
  }
}

export async function releaseCaptchaFinalization(
  deps: VerificationEventDependencies,
  id: string,
  attemptId: string
): Promise<boolean> {
  try {
    const released = await deps.prisma.verification_events.updateMany({
      where: {
        id,
        status: VerificationStatus.VERIFIED,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
      },
      data: {
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        quarantine_attempt_id: null,
        quarantine_lease_renewed_at: null,
        updated_at: new Date(),
      },
    });
    return released.count === 1;
  } catch (error) {
    handleError(error, 'releaseCaptchaFinalization');
  }
}
