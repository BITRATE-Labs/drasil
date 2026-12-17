import { isDeepStrictEqual } from 'node:util';
import {
  currentProtocol,
  evaluateTrapRole,
  serverSettingsSchema,
  readAutomaticModerationResponse,
} from '@drasil/application';
import { loadPublishedProtocol } from '@drasil/application/postgres';
import { createBotQueryClient } from '../application/adapters/delegationDatabase';
import { Prisma } from '../db/prisma';
import { getCaptchaSettings } from '../utils/captchaSettings';
import { getRoleGateSettings } from '../utils/roleGateSettings';
import { CaptchaChallengePassEffect, AdminActionType } from './types';

interface TrapCase {
  serverId: string;
  userId: string;
  verificationEventId: string;
  caseRevision: number;
}

export type TrapCheckTarget = TrapCase & { releaseAttemptId?: string } & (
    { phase: 'issue' } | { phase: 'delivery' | 'pass'; challengeId: string; generation: number }
  );

// Stored on the original request generation. A moderator retry starts an independent generation.
export interface TrapCheckBinding extends TrapCase {
  revision: number;
  detectionId: string;
  roleId: string;
  caseRoleId: string;
  memberAccessRoleId: string | null;
  adminChannelId: string;
  verificationChannelId: string;
  threadId: string;
  joinedAt: string;
  snapshotId: string | null;
  method: 'turnstile' | 'discord_image';
  methodRevision: number;
  passEffect: CaptchaChallengePassEffect;
}

export type TrapCheckReview =
  | { outcome: 'staff'; reason: string }
  | { outcome: 'send_check' | 'restore'; reason: string; binding: TrapCheckBinding };

const unavailable: TrapCheckReview = {
  outcome: 'staff',
  reason: 'Check the current case, role and rule before restoring access.',
};

export async function trapProtocolRevision(
  tx: Prisma.TransactionClient,
  serverId: string
): Promise<number | null> {
  const policy = currentProtocol(await loadPublishedProtocol(createBotQueryClient(tx), serverId));
  return policy.rule.trap === 'manual' ? null : policy.revision;
}

// Match report-ban admission, then setup and CAPTCHA completion. Read the evidence again
// after waiting for locks. No transaction spans a network operation.
async function lockTrapCheck(
  tx: Prisma.TransactionClient,
  target: TrapCheckTarget
): Promise<boolean> {
  const { serverId, userId, verificationEventId } = target;
  await tx.$queryRaw`SELECT id FROM moderation_action_requests
    WHERE server_id=${serverId} AND target_user_id=${userId} AND action_type='ban_observed_detection'
    ORDER BY id FOR UPDATE`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['report-ban-case-admission', serverId, userId])},0))`;
  // Opening an observed case locks its intake before its detection. Queue writers also
  // hold the intake while taking a server FK lock. Wait here before locking either row.
  const candidate = Prisma.sql`server_id=${serverId}
    AND (confirmed_target_user_id=${userId} OR status IN ('collecting_evidence','needs_reporter_confirmation','needs_admin_confirmation','submitted'))`;
  const intakes = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM report_intakes WHERE ${candidate} ORDER BY id FOR SHARE`;
  await tx.$queryRaw`SELECT guild_id FROM servers WHERE guild_id=${serverId} FOR UPDATE`;
  // The server lock fences inserts. Refuse an intake admitted during the wait without
  // taking another intake lock in the reverse order, even if its target is still unset.
  const admitted = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM report_intakes WHERE ${candidate}
      AND NOT (id::text = ANY(${intakes.map(({ id }) => id)}::text[])) LIMIT 1`;
  if (admitted.length) return false;
  await tx.$queryRaw`SELECT id FROM verification_events WHERE server_id=${serverId} AND user_id=${userId}
    ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM captcha_challenges WHERE verification_event_id=${verificationEventId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT server_id FROM moderation_protocols WHERE server_id=${serverId} FOR SHARE`;
  await tx.$queryRaw`SELECT user_id FROM server_members WHERE server_id=${serverId} AND user_id=${userId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM detection_events WHERE (server_id=${serverId} AND user_id=${userId})
    OR latest_verification_event_id=${verificationEventId}::uuid ORDER BY id FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM role_quarantine_snapshots WHERE server_id=${serverId} AND user_id=${userId}
    AND status='active' FOR UPDATE`;
  if (target.phase !== 'issue') {
    await tx.$queryRaw`SELECT id FROM captcha_challenge_requests WHERE captcha_challenge_id=${target.challengeId}::uuid FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM captcha_challenge_attempts WHERE captcha_challenge_id=${target.challengeId}::uuid FOR SHARE`;
  }
  return true;
}

interface TrapEvidence {
  settings: unknown;
  case_role_id: string;
  admin_channel_id: string;
  verification_channel_id: string;
  thread_id: string;
  role_id: string;
  detection_id: string;
  joined_at: Date;
  revision: unknown;
  identity_current: boolean;
  other_case: boolean;
  release: unknown;
  other_report: boolean;
  other_signal: boolean;
  snapshot_id: string | null;
}

// Only terminal observed dispositions can retire an unlinked signal. A malformed
// response or a reference to an open case is not evidence of resolution.
function resolvedAlert(
  metadata: Prisma.JsonValue | null,
  kicks: readonly { admin_id: string; action_at: Date | null }[]
): boolean {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  if (
    'automatic_moderation_response' in metadata &&
    readAutomaticModerationResponse(metadata)?.attention !== 'resolved'
  )
    return false;
  if (!('observed_action' in metadata))
    return readAutomaticModerationResponse(metadata)?.attention === 'resolved';
  // A direct kick claims the alert before Discord responds. An unknown result
  // keeps the claim, but only an acknowledged kick can write its audit record.
  if (metadata.observed_action === AdminActionType.KICK) {
    const actor = metadata.observed_action_by;
    const at = metadata.observed_action_at;
    if (typeof actor !== 'string' || !actor || typeof at !== 'string') return false;
    const claimedAt = Date.parse(at);
    return kicks.some(
      ({ admin_id, action_at }) =>
        admin_id === actor && action_at !== null && action_at.getTime() >= claimedAt
    );
  }
  return [AdminActionType.FALSE_POSITIVE, AdminActionType.DISMISS, AdminActionType.BAN].some(
    (action) => action === metadata.observed_action
  );
}

async function readEvidence(
  tx: Prisma.TransactionClient,
  target: TrapCase
): Promise<TrapEvidence | undefined> {
  const { serverId, userId, verificationEventId, caseRevision } = target;
  const rows = await tx.$queryRaw<TrapEvidence[]>`
    WITH competing AS (
      SELECT d.detection_type FROM detection_events d
      WHERE d.latest_verification_event_id=${verificationEventId}::uuid
      AND d.id IS DISTINCT FROM (SELECT detection_event_id FROM verification_events WHERE id=${verificationEventId}::uuid)
    )
    SELECT s.settings,s.case_role_id,s.admin_channel_id,s.verification_channel_id,v.thread_id,
      v.metadata->'trap_release' AS release,
      d.metadata->>'roleId' AS role_id,d.id::text AS detection_id,m.join_date AS joined_at,
      v.metadata->'trap_protocol_revision' AS revision,q.id::text AS snapshot_id,
      (v.metadata->'user_snapshot'->>'id'=v.user_id AND
        v.metadata->'user_snapshot'->>'joined_at'=to_char(m.join_date AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) IS TRUE
        AS identity_current,
      EXISTS(SELECT 1 FROM verification_events other WHERE other.server_id=v.server_id
        AND other.user_id=v.user_id AND other.status='pending' AND other.id<>v.id) AS other_case,
      (EXISTS(SELECT 1 FROM competing WHERE detection_type='user_report') OR
       EXISTS(SELECT 1 FROM report_intakes r WHERE r.server_id=v.server_id AND r.confirmed_target_user_id=v.user_id
         AND r.status IN ('collecting_evidence','needs_reporter_confirmation','needs_admin_confirmation','submitted'))) AS other_report,
      (EXISTS(SELECT 1 FROM competing WHERE detection_type<>'user_report') OR
       EXISTS(SELECT 1 FROM moderation_action_requests a WHERE a.server_id=v.server_id
         AND a.target_user_id=v.user_id AND a.action_type NOT IN ('apply_captcha_pass','notify_captcha_attention')
         AND (a.status IN ('queued','processing') OR a.metadata->>'report_ban_phase' IN
           ('preparing','enforcement_started','discord_confirmed','reconciliation_required')))) AS other_signal
    FROM verification_events v
    JOIN servers s ON s.guild_id=v.server_id AND s.is_active IS TRUE
    JOIN server_members m ON m.server_id=v.server_id AND m.user_id=v.user_id
    JOIN detection_events d ON d.id=v.detection_event_id AND d.latest_verification_event_id=v.id
      AND d.server_id=v.server_id AND d.user_id=v.user_id
    LEFT JOIN role_quarantine_snapshots q ON q.server_id=v.server_id AND q.user_id=v.user_id AND q.status='active'
    WHERE v.id=${verificationEventId}::uuid AND v.server_id=${serverId} AND v.user_id=${userId}
      AND v.status='pending' AND v.case_kind='standard' AND v.case_revision=${caseRevision}
      AND v.containment_status='not_applicable' AND v.quarantine_attempt_id IS NULL
      AND v.attention_state='review_required' AND v.review_after IS NULL
      AND v.metadata->>'thread_type'='verification' AND v.thread_id IS NOT NULL
      AND v.notification_channel_id=s.admin_channel_id AND v.notification_message_id IS NOT NULL
      AND v.metadata->>'trap_case_role_id'=s.case_role_id AND s.verification_channel_id IS NOT NULL
      AND coalesce(v.metadata->'action_failures','[]'::jsonb)='[]'::jsonb
      AND NOT (v.metadata ? 'active_moderation_operation') AND NOT (v.metadata ? 'trap_check_hold')
      AND m.case_role_active IS TRUE AND m.verification_status='pending' AND NOT m.discord_member_pending
      AND m.join_date IS NOT NULL
      AND d.detection_type='honeypot_role' AND d.metadata->>'type'='honeypot_role'
      AND d.metadata->>'responseMode'='restrict' AND d.admin_action IS NULL
      AND NOT(d.metadata ? 'observed_action') AND coalesce(d.metadata->>'test_mode','false')='false'
      AND (q.id IS NULL OR (q.verification_event_id=v.id AND q.purpose='standard_case'
        AND q.created_at>=m.join_date AND q.mode='on' AND NOT (coalesce(q.metadata,'{}'::jsonb) ? 'restriction_role_owners')
        AND q.original_role_ids @> ARRAY[d.metadata->>'roleId']
        AND q.planned_role_ids=ARRAY[d.metadata->>'roleId'] AND q.removed_role_ids=q.planned_role_ids
        AND cardinality(q.restored_role_ids)=0 AND q.failed_removals='[]' AND q.failed_restores='[]'))
  `;
  const row = rows.at(0);
  if (!row) return;
  const unlinked = await tx.detection_events.findMany({
    where: { server_id: serverId, user_id: userId, latest_verification_event_id: null },
    select: {
      detection_type: true,
      metadata: true,
      admin_actions: {
        where: { server_id: serverId, user_id: userId, action_type: AdminActionType.KICK },
        select: { admin_id: true, action_at: true },
      },
    },
  });
  for (const alert of unlinked) {
    if (resolvedAlert(alert.metadata, alert.admin_actions)) continue;
    if (alert.detection_type === 'user_report') row.other_report = true;
    else row.other_signal = true;
    if (row.other_report && row.other_signal) break;
  }
  return row;
}

// Commit the membership and the exact quarantine with the case. The sweep and a receipt
// retry must never see a verified case that still needs role or member changes.
export async function settleTrapRelease(
  tx: Prisma.TransactionClient,
  binding: TrapCheckBinding,
  actorId: string
): Promise<void> {
  const verified = await tx.$executeRaw`
    UPDATE server_members SET case_role_active=false,verification_status='verified',
      last_verified_at=now(),last_status_change=now(),updated_by=${actorId}
    WHERE server_id=${binding.serverId} AND user_id=${binding.userId}
      AND join_date=${new Date(binding.joinedAt)}::timestamptz
      AND case_role_active IS TRUE AND verification_status='pending' AND NOT discord_member_pending
      AND NOT EXISTS(SELECT 1 FROM verification_events WHERE server_id=${binding.serverId}
        AND user_id=${binding.userId} AND status='pending')
  `;
  if (verified !== 1) throw new Error('The trap case membership changed before verification.');
  if (!binding.snapshotId) return;
  const updated = await tx.$executeRaw`
    UPDATE role_quarantine_snapshots SET status='restored',updated_at=now(),restored_at=now(),restored_by=${actorId},
      metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object('restore_skipped_roles',
        jsonb_build_array(jsonb_build_object('role_id',${binding.roleId}::text,'reason','policy-managed role gate role')))
    WHERE id=${binding.snapshotId}::uuid AND verification_event_id=${binding.verificationEventId}::uuid
      AND server_id=${binding.serverId} AND user_id=${binding.userId} AND status='active'
      AND removed_role_ids=ARRAY[${binding.roleId}::text] AND planned_role_ids=removed_role_ids
      AND cardinality(restored_role_ids)=0 AND NOT(coalesce(metadata,'{}'::jsonb) ? 'restriction_role_owners')
  `;
  if (updated !== 1) throw new Error('Trap role quarantine changed before verification.');
}

async function generationMatches(
  tx: Prisma.TransactionClient,
  target: TrapCheckTarget,
  binding: TrapCheckBinding
): Promise<boolean> {
  if (target.phase === 'issue') {
    return !(await tx.captcha_challenges.findUnique({
      where: { verification_event_id: target.verificationEventId },
      select: { id: true },
    }));
  }
  if (target.generation !== 1) return false;
  const phase =
    target.phase === 'delivery'
      ? Prisma.sql`
    AND c.status='pending' AND c.delivered_at IS NULL AND c.passed_at IS NULL
    AND c.expires_at>clock_timestamp()
    AND NOT EXISTS (SELECT 1 FROM captcha_challenge_attempts WHERE captcha_challenge_id=c.id)
  `
      : Prisma.sql`
    AND c.status='passed' AND c.delivered_at>=c.requested_at AND c.passed_at>=c.delivered_at
    AND c.passed_at<c.expires_at AND c.passed_at<=clock_timestamp()
    AND (SELECT count(*) FROM captcha_challenge_attempts WHERE captcha_challenge_id=c.id)=1
    AND EXISTS(SELECT 1 FROM captcha_challenge_attempts a
      WHERE a.captcha_challenge_id=c.id AND a.generation=c.generation AND a.discord_user_id=c.user_id
        AND a.submission_number=1 AND a.validation_state='passed' AND a.provider_success IS TRUE
        AND cardinality(a.provider_error_codes)=0 AND NOT a.consumes_submission
        AND a.created_at>=c.delivered_at AND a.validated_at=c.passed_at AND a.validated_at>=a.created_at)
  `;
  const [found] = await tx.$queryRaw<{ id: string }[]>`
    SELECT c.id FROM captcha_challenges c
    JOIN captcha_challenge_requests r ON r.captcha_challenge_id=c.id AND r.generation=c.generation
    WHERE c.id=${target.challengeId}::uuid AND c.verification_event_id=${target.verificationEventId}::uuid
      AND c.server_id=${target.serverId} AND c.user_id=${target.userId} AND c.generation=${target.generation}
      AND c.request_source='automatic_trap_role' AND c.pass_effect::text=${binding.passEffect}
      AND c.provider::text=${binding.method} AND c.method_revision=${binding.methodRevision}
      AND c.case_revision_at_issue=${target.caseRevision} AND c.requested_by IS NULL
      AND c.submission_count=0 AND c.delivery_error_code IS NULL AND c.cancelled_at IS NULL AND c.bypassed_at IS NULL
      AND r.request_source=c.request_source AND r.pass_effect=c.pass_effect AND r.provider=c.provider
      AND r.case_revision_at_issue=c.case_revision_at_issue AND r.method_revision=c.method_revision
      AND r.requested_by IS NULL AND r.requested_at=c.requested_at AND r.delivery_error_code IS NULL AND r.outcome IS NULL
      AND r.trap_binding=${JSON.stringify(binding)}::jsonb
      ${phase}`;
  return Boolean(found);
}

interface TrapReleaseMarker extends Record<string, unknown> {
  attempt_id: string;
  challenge_id: string;
  generation: number;
  case_revision: number;
  joined_at: string;
  case_role_id: string;
  user_id: string;
  server_id: string;
  case_id: string;
}

export function trapReleaseMarker(
  trap: TrapCheckBinding,
  challengeId: string,
  generation: number,
  attemptId: string
): TrapReleaseMarker {
  return {
    attempt_id: attemptId,
    challenge_id: challengeId,
    generation,
    case_revision: trap.caseRevision,
    joined_at: trap.joinedAt,
    case_role_id: trap.caseRoleId,
    user_id: trap.userId,
    server_id: trap.serverId,
    case_id: trap.verificationEventId,
  };
}

function isRestrictedTrapCase(
  gate: ReturnType<typeof getRoleGateSettings>,
  row: TrapEvidence,
  serverId: string
): boolean {
  const roles = [
    row.case_role_id,
    row.role_id,
    ...(gate.memberAccessRoleId ? [gate.memberAccessRoleId] : []),
  ];
  return (
    gate.enabled &&
    gate.honeypotResponseMode === 'restrict' &&
    row.role_id === gate.honeypotRoleId &&
    !roles.includes(serverId) &&
    new Set(roles).size === roles.length
  );
}

interface TrapCheckConfiguration {
  gate: ReturnType<typeof getRoleGateSettings>;
  check: ReturnType<typeof getCaptchaSettings>;
  binding: TrapCheckBinding;
}

function bindTrapCheck(
  target: TrapCheckTarget,
  row: TrapEvidence,
  restore: boolean
): TrapCheckConfiguration | null {
  if (typeof row.revision !== 'number') return null;
  const settings = serverSettingsSchema.safeParse(row.settings);
  if (!settings.success) return null;
  const gate = getRoleGateSettings(settings.data);
  const check = getCaptchaSettings(settings.data);
  if (
    check.method === 'none' ||
    !gate.honeypotRoleId ||
    (settings.data.member_access_role_id != null && !gate.memberAccessRoleId)
  )
    return null;
  const binding: TrapCheckBinding = {
    serverId: target.serverId,
    userId: target.userId,
    verificationEventId: target.verificationEventId,
    caseRevision: target.caseRevision,
    revision: row.revision,
    detectionId: row.detection_id,
    roleId: row.role_id,
    caseRoleId: row.case_role_id,
    memberAccessRoleId: gate.memberAccessRoleId,
    adminChannelId: row.admin_channel_id,
    verificationChannelId: row.verification_channel_id,
    threadId: row.thread_id,
    joinedAt: row.joined_at.toISOString(),
    snapshotId: row.snapshot_id,
    method: check.method,
    methodRevision: check.methodRevision,
    passEffect: restore
      ? CaptchaChallengePassEffect.VERIFY_TRAP_ONLY
      : CaptchaChallengePassEffect.EVIDENCE_ONLY,
  };
  return { binding, gate, check };
}

function hasExpectedRelease(
  target: TrapCheckTarget,
  binding: TrapCheckBinding,
  row: TrapEvidence
): boolean {
  const marker =
    target.phase === 'pass' && target.releaseAttemptId
      ? trapReleaseMarker(binding, target.challengeId, target.generation, target.releaseAttemptId)
      : null;
  return isDeepStrictEqual(row.release, marker);
}

export async function reviewTrapCheck(
  tx: Prisma.TransactionClient,
  target: TrapCheckTarget,
  expected?: TrapCheckBinding
): Promise<TrapCheckReview> {
  if (target.caseRevision !== 0) return unavailable;
  if (!(await lockTrapCheck(tx, target))) return unavailable;
  const state = await loadPublishedProtocol(createBotQueryClient(tx), target.serverId);
  const active = currentProtocol(state);
  if (active.rule.trap === 'manual') return unavailable;
  const row = await readEvidence(tx, target);
  if (!row) return unavailable;
  const config = bindTrapCheck(target, row, active.rule.trap === 'restore');
  if (!config) return unavailable;
  const { gate, check, binding } = config;
  if (expected && !isDeepStrictEqual(binding, expected)) return unavailable;
  if (!hasExpectedRelease(target, binding, row)) return unavailable;
  const generationCurrent = await generationMatches(tx, target, binding);
  const decision = evaluateTrapRole(state, {
    guildId: target.serverId,
    revision: binding.revision,
    identityCurrent: row.identity_current,
    evidenceCurrent: generationCurrent,
    trapRoleCase: isRestrictedTrapCase(gate, row, target.serverId),
    checkReady: check.mode !== 'off',
    otherCase: row.other_case,
    otherSignal: row.other_signal,
    otherReport: row.other_report,
    delivery:
      target.phase === 'pass' ? (generationCurrent ? 'delivered' : 'unconfirmed') : 'not_sent',
    response: target.phase === 'pass' && generationCurrent ? 'passed' : 'none',
  });
  if (decision.outcome === 'send_check' || decision.outcome === 'restore')
    return { outcome: decision.outcome, binding, reason: decision.reason };
  return { outcome: 'staff', reason: decision.reason };
}
