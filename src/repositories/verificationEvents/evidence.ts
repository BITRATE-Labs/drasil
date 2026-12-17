import { Prisma } from '../../db/prisma';
import {
  CaptchaChallengeStatus,
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../types';
import type { VerificationEventDependencies } from './dependencies';
import { handleRepositoryError as handleError } from '../repositoryErrors';
import type { VerificationMetadataPatchOptions } from './contracts';

export const SUBJECT_EVIDENCE_MESSAGE_ID_LIMIT = 100;

export async function reopen(
  deps: VerificationEventDependencies,
  id: string
): Promise<VerificationEvent | null> {
  try {
    return (await deps.prisma.$transaction(async (transaction) => {
      const candidates = await transaction.$queryRaw<Array<{ id: string }>>`
          select verification.id::text
          from verification_events as verification
          where verification.id = ${id}::uuid
            and verification.status <> ${VerificationStatus.PENDING}::verification_status
            and verification.containment_status <> ${CaseContainmentStatus.IN_PROGRESS}::case_containment_status
          for update of verification
        `;
      if (!candidates[0]) {
        return null;
      }
      const reopenedAt = new Date();
      // Keep the original challenge and evidence immutable. A reopened case has a
      // new episode, even when the challenge row and its passed generation survive.
      await transaction.$executeRaw`
          WITH retired AS (
            SELECT v.id, c.id AS challenge_id, c.generation,
              ARRAY['trap_check','trap_check_hold','trap_release','trap_restriction_confirmed',
                'trap_protocol_revision','trap_case_role_id','captcha_resolution'] AS keys
            FROM verification_events v LEFT JOIN captcha_challenges c ON c.verification_event_id=v.id
            WHERE v.id=${id}::uuid AND (v.metadata ?| ARRAY['trap_check','trap_check_hold','trap_protocol_revision','trap_release']
              OR c.request_source='automatic_trap_role')
          )
          UPDATE verification_events v SET metadata=(v.metadata - r.keys) || jsonb_build_object(
            'trap_review_history',coalesce(v.metadata->'trap_review_history','[]'::jsonb) ||
              jsonb_build_array(jsonb_build_object('challenge_id',r.challenge_id,'generation',r.generation,
                'case_revision',v.case_revision) ||
                coalesce((SELECT jsonb_object_agg(key,value) FROM jsonb_each(v.metadata)
                  WHERE key=ANY(r.keys)),'{}'::jsonb)))
          FROM retired r WHERE v.id=r.id
        `;
      await transaction.$executeRaw`
          UPDATE verification_events
          SET review_after = NULL,
              metadata = CASE WHEN jsonb_typeof(metadata) = 'object'
                THEN (metadata - 'review_owner_id') || '{"review_activity":null}'::jsonb
                ELSE metadata END
          WHERE id = ${id}::uuid
            AND (review_after IS NOT NULL OR metadata ? 'review_activity' OR metadata ? 'support_thread_reminder')
        `;
      await transaction.captcha_challenges.updateMany({
        where: {
          verification_event_id: id,
          status: CaptchaChallengeStatus.PENDING,
        },
        data: {
          status: CaptchaChallengeStatus.CANCELLED,
          cancelled_at: reopenedAt,
          updated_at: reopenedAt,
        },
      });
      return await transaction.verification_events.update({
        where: { id },
        data: {
          status: VerificationStatus.PENDING,
          case_revision: { increment: 1 },
          case_kind: CaseKind.STANDARD,
          attention_state: CaseAttentionState.REVIEW_REQUIRED,
          containment_status: CaseContainmentStatus.NOT_APPLICABLE,
          quarantine_attempt_id: null,
          quarantine_lease_renewed_at: null,
          quarantine_case_role_id: null,
          parked_at: null,
          parked_by: null,
          resolved_at: null,
          resolved_by: null,
          updated_at: reopenedAt,
        },
      });
    })) as VerificationEvent | null;
  } catch (error) {
    handleError(error, 'reopenVerification');
  }
}

export async function recordSubjectCaseEvidence(
  deps: VerificationEventDependencies,
  id: string,
  messageId: string,
  replyAt?: Date
): Promise<VerificationEvent | null> {
  try {
    const activity = {
      kind: replyAt ? 'reply' : 'evidence',
      at: (replyAt ?? new Date()).toISOString(),
    };
    const rows = await deps.prisma.$queryRaw<VerificationEvent[]>`
        WITH candidate AS (
          SELECT
            target.id,
            CASE
              WHEN jsonb_typeof(target.metadata) = 'object'
                AND jsonb_typeof(target.metadata->'subject_evidence_message_ids') = 'array'
                THEN target.metadata->'subject_evidence_message_ids'
              ELSE '[]'::jsonb
            END AS message_ids
          FROM verification_events AS target
          WHERE target.id = ${id}::uuid
            AND target.status = ${VerificationStatus.PENDING}::verification_status
          FOR UPDATE OF target
        )
        UPDATE verification_events AS target
        SET
          case_revision = target.case_revision + 1,
          metadata = jsonb_set(
            CASE
              WHEN jsonb_typeof(target.metadata) = 'object' THEN target.metadata
              ELSE '{}'::jsonb
            END,
            '{subject_evidence_message_ids}',
            (
              SELECT COALESCE(jsonb_agg(entry.value ORDER BY entry.ordinality), '[]'::jsonb)
              FROM jsonb_array_elements(
                candidate.message_ids || jsonb_build_array(${messageId}::text)
              ) WITH ORDINALITY AS entry(value, ordinality)
              WHERE entry.ordinality > GREATEST(
                jsonb_array_length(candidate.message_ids) + 1
                  - ${SUBJECT_EVIDENCE_MESSAGE_ID_LIMIT}::integer,
                0
              )
            ),
            true
          ) || jsonb_build_object('review_activity', ${JSON.stringify(activity)}::jsonb),
          updated_at = now()
        FROM candidate
        WHERE target.id = candidate.id
          AND NOT candidate.message_ids @> jsonb_build_array(${messageId}::text)
        RETURNING target.*
      `;
    return rows[0] ?? null;
  } catch (error) {
    handleError(error, 'recordSubjectCaseEvidence');
  }
}

export async function setThreadIdentity(
  deps: VerificationEventDependencies,
  id: string,
  threadId: string,
  threadType: 'verification' | 'report_review',
  metadataPatch: Record<string, unknown> = {},
  expectedPendingThreadId?: string | null
): Promise<VerificationEvent | null> {
  try {
    const rows = await deps.prisma.$queryRaw<VerificationEvent[]>`
        UPDATE verification_events
        SET thread_id = ${threadId},
        metadata = CASE
          WHEN jsonb_typeof(metadata) = 'object' THEN metadata
          ELSE '{}'::jsonb
        END || ${JSON.stringify({ ...metadataPatch, thread_type: threadType })}::jsonb,
        updated_at = now()
        WHERE id = ${id}::uuid AND (${expectedPendingThreadId === undefined} OR (status = 'pending' AND thread_id IS NOT DISTINCT FROM ${expectedPendingThreadId ?? null}))
        RETURNING *
      `;
    return rows[0] ?? null;
  } catch (error) {
    handleError(error, 'setThreadIdentity');
  }
}

export async function patchMetadata(
  deps: VerificationEventDependencies,
  id: string,
  patch: Record<string, unknown>,
  options: VerificationMetadataPatchOptions = {}
): Promise<VerificationEvent | null> {
  try {
    const pass = options.expectedTrapPass;
    const write = (tx: Prisma.TransactionClient): Promise<VerificationEvent[]> => tx.$queryRaw<
      VerificationEvent[]
    >`
        UPDATE verification_events
        SET metadata = CASE
          WHEN jsonb_typeof(metadata) = 'object' THEN metadata
          ELSE '{}'::jsonb
        END || ${JSON.stringify(patch)}::jsonb,
        updated_at = CASE WHEN ${options.touchUpdatedAt !== false} THEN now() ELSE updated_at END
        WHERE id = ${id}::uuid AND (${options.expectedPendingThreadId === undefined} OR (status = 'pending' AND thread_id = ${options.expectedPendingThreadId ?? null}))
          AND (${options.expectedCaseRevision === undefined} OR (
            status='pending' AND resolved_at IS NULL AND case_revision=${options.expectedCaseRevision ?? null}))
          AND (${options.expectedTrapConfirmation === undefined} OR
            COALESCE(metadata->'trap_restriction_confirmed','null'::jsonb)=${JSON.stringify(options.expectedTrapConfirmation ?? null)}::jsonb)
          AND (${options.expectedTrapRelease === undefined} OR (
            status='pending' AND resolved_at IS NULL AND
            COALESCE(metadata->'trap_release','null'::jsonb)=${JSON.stringify(options.expectedTrapRelease ?? null)}::jsonb))
          ${
            pass
              ? Prisma.sql`AND EXISTS(SELECT 1 FROM captcha_challenges c
            WHERE c.id=${pass.id}::uuid AND c.generation=${pass.generation} AND c.status='passed'
              AND c.request_source='automatic_trap_role' AND c.verification_event_id=verification_events.id
              AND c.server_id=verification_events.server_id AND c.user_id=verification_events.user_id
              AND NOT (coalesce(verification_events.metadata->'trap_review_history','[]'::jsonb) @>
                ${JSON.stringify([{ challenge_id: pass.id, generation: pass.generation }])}::jsonb))`
              : Prisma.empty
          }
          AND (${options.expectedTrapHold === undefined} OR (
            status = 'pending' AND resolved_at IS NULL
            AND COALESCE(metadata->'trap_check_hold', 'null'::jsonb) = ${JSON.stringify(options.expectedTrapHold ?? null)}::jsonb))
          AND (${options.expectedRepairState === undefined} OR (
            COALESCE(metadata->'automatic_moderation_response', 'null'::jsonb) = COALESCE(${JSON.stringify(options.expectedRepairState ?? null)}::jsonb->'automatic_moderation_response', 'null'::jsonb)
            AND COALESCE(metadata->'action_failures', 'null'::jsonb) = COALESCE(${JSON.stringify(options.expectedRepairState ?? null)}::jsonb->'action_failures', 'null'::jsonb)))
        RETURNING *
      `;
    // A retry can reuse the same challenge id. Wait on the parent first, then
    // evaluate the current generation and prior decision in a fresh snapshot.
    const rows = pass
      ? await deps.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM verification_events WHERE id=${id}::uuid FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM captcha_challenges WHERE verification_event_id=${id}::uuid FOR SHARE`;
          return write(tx);
        })
      : await write(deps.prisma);
    return rows[0] ?? null;
  } catch (error) {
    handleError(error, 'patchMetadata');
  }
}
