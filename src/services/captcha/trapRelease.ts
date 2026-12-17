import type { GuildMember, User } from 'discord.js';
import type { ICaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { trapReleaseMarker, type TrapCheckBinding } from '../../repositories/trapCheck';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
  type VerificationEvent,
} from '../../repositories/types';
import type { IRoleManager } from '../RoleManager';
import type {
  IRoleGateService,
  RoleGateResolutionPreview,
  RoleGateResolutionResult,
} from '../RoleGateService';
import { isBotCaptchaMethodConfigured } from './readiness';
import { checkTrapMember } from './trapMember';

interface TrapRelease {
  trap: TrapCheckBinding;
  challengeId: string;
  generation: number;
  actorId: string;
  events: IVerificationEventRepository;
  releaseAttemptId: string;
  member: GuildMember;
  roles: IRoleManager;
  gate: IRoleGateService;
  challenges: ICaptchaChallengeRepository;
}

export type TrapReleaseHold = 'trap_check_held' | 'trap_role_review' | 'trap_compensation_failed';

function memberAccessUnchanged(
  preview: RoleGateResolutionPreview,
  trap: TrapCheckBinding
): boolean {
  return !(
    (preview.memberAccessRole?.roleId ?? null) !== trap.memberAccessRoleId ||
    (preview.memberAccessRole &&
      (!preview.memberAccessRole.current || !preview.memberAccessRole.exists))
  );
}

function previewAllowsCleanup(preview: RoleGateResolutionPreview, trap: TrapCheckBinding): boolean {
  return !(
    !preview.enabled ||
    preview.warnings.length ||
    preview.shouldAddMemberAccess ||
    !preview.shouldRemoveHoneypot ||
    !preview.honeypotRole?.exists ||
    preview.honeypotRole.roleId !== trap.roleId ||
    preview.honeypotRole.current !== !trap.snapshotId ||
    preview.honeypotRole.quarantined !== !!trap.snapshotId ||
    preview.activeSnapshotId !== trap.snapshotId ||
    !memberAccessUnchanged(preview, trap)
  );
}

function cleanupMatchedTrap(cleanup: RoleGateResolutionResult, trap: TrapCheckBinding): boolean {
  const [effect] = cleanup.results;
  return !(
    !cleanup.applied ||
    cleanup.warnings.length ||
    cleanup.results.length !== 1 ||
    effect.operation !== 'remove_honeypot' ||
    effect.roleId !== trap.roleId ||
    effect.status !== (trap.snapshotId ? 'kept_removed_by_quarantine' : 'removed')
  );
}

/** Gate cleanup may only remove the role that triggered the case. No grants or role restoration. */
export async function prepareTrapRelease(
  input: TrapRelease
): Promise<GuildMember | TrapReleaseHold> {
  const { trap, roles, gate, challenges, challengeId, generation, actorId } = input;
  const { events, releaseAttemptId } = input;
  const current = async (): Promise<boolean> =>
    isBotCaptchaMethodConfigured(trap.method) &&
    (
      await challenges.reviewTrapCheck(
        { ...trap, challengeId, generation, phase: 'pass', releaseAttemptId },
        trap
      )
    ).outcome === 'restore';
  const member = await checkTrapMember(input.member, trap, roles, 'pass');
  if (!member) return 'trap_role_review';
  const preview = await gate.previewResolution(member);
  if (!previewAllowsCleanup(preview, trap)) return 'trap_role_review';
  // A lost worker leaves a durable warning. Only its private attempt can pass
  // the subsequent policy checks and commit the matching release receipt.
  const saved = await events.patchMetadata(
    trap.verificationEventId,
    { trap_release: trapReleaseMarker(trap, challengeId, generation, releaseAttemptId) },
    {
      expectedTrapHold: null,
      expectedTrapRelease: null,
      expectedCaseRevision: trap.caseRevision,
      expectedTrapPass: { id: challengeId, generation },
      touchUpdatedAt: false,
    }
  );
  if (!saved || !(await current())) return 'trap_check_held';
  const cleanup = await gate.applyResolution(member, { id: actorId } as User, 'verify', preview);
  if (!cleanupMatchedTrap(cleanup, trap)) return 'trap_role_review';
  const checked = await checkTrapMember(member, trap, roles, 'cleaned');
  if (!checked) return 'trap_role_review';
  return (await current()) ? checked : 'trap_check_held';
}

async function sameMembership(
  member: GuildMember,
  trap: Pick<TrapCheckBinding, 'serverId' | 'userId' | 'joinedAt'>
): Promise<GuildMember | null> {
  const fresh = await member.guild.members
    .fetch({ user: trap.userId, force: true })
    .catch(() => null);
  return fresh?.guild.id === trap.serverId &&
    fresh.id === trap.userId &&
    fresh.joinedAt?.toISOString() === trap.joinedAt
    ? fresh
    : null;
}

export async function trapReleaseConfirmed(
  member: GuildMember,
  trap: TrapCheckBinding
): Promise<boolean> {
  const fresh = await sameMembership(member, trap);
  return (
    !!fresh &&
    !fresh.roles.cache.has(trap.roleId) &&
    !fresh.roles.cache.has(trap.caseRoleId) &&
    (!trap.memberAccessRoleId || fresh.roles.cache.has(trap.memberAccessRoleId))
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

interface TrapRepair {
  hold: Record<string, unknown>;
  release: Record<string, unknown> | null;
  joinedAt: string;
}

function readTrapRepair(event: VerificationEvent, roleId: string): TrapRepair | null {
  const metadata = record(event.metadata);
  const hold = record(metadata?.trap_check_hold);
  const release = record(metadata?.trap_release);
  const joinedAt = record(metadata?.user_snapshot)?.joined_at;
  if (
    !hold ||
    metadata?.trap_case_role_id !== roleId ||
    typeof joinedAt !== 'string' ||
    (release && release.joined_at !== joinedAt)
  )
    return null;
  return { hold, release, joinedAt };
}

/** Only acknowledge a repair confirmed on the original membership, under the original hold. */
export async function confirmTrapRepair(
  event: VerificationEvent,
  member: GuildMember,
  roleId: string,
  events: IVerificationEventRepository
): Promise<void> {
  const repair = readTrapRepair(event, roleId);
  if (!repair) return;
  const { hold, release, joinedAt } = repair;
  const fresh = await sameMembership(member, {
    serverId: event.server_id,
    userId: event.user_id,
    joinedAt,
  });
  if (!fresh?.roles.cache.has(roleId)) return;
  await events.patchMetadata(
    event.id,
    {
      trap_restriction_confirmed: {
        case_role_id: roleId,
        joined_at: joinedAt,
        attempt_id: release?.attempt_id ?? null,
        challenge_id: hold.challenge_id ?? null,
        generation: hold.generation ?? null,
      },
    },
    {
      expectedCaseRevision: event.case_revision,
      expectedTrapHold: hold,
      expectedTrapRelease: release,
      ...(typeof hold.challenge_id === 'string' && typeof hold.generation === 'number'
        ? { expectedTrapPass: { id: hold.challenge_id, generation: hold.generation } }
        : {}),
      touchUpdatedAt: false,
    }
  );
}

function ownsCompensation(current: VerificationEvent | null, trap: TrapCheckBinding): boolean {
  const metadata = record(current?.metadata);
  const snapshot = record(metadata?.user_snapshot);
  return !(
    !current ||
    current.server_id !== trap.serverId ||
    current.user_id !== trap.userId ||
    current.detection_event_id !== trap.detectionId ||
    current.case_kind !== CaseKind.STANDARD ||
    current.containment_status !== CaseContainmentStatus.NOT_APPLICABLE ||
    current.quarantine_attempt_id !== null ||
    !metadata ||
    'active_moderation_operation' in metadata ||
    metadata.trap_case_role_id !== trap.caseRoleId ||
    snapshot?.id !== trap.userId ||
    snapshot.joined_at !== trap.joinedAt
  );
}

/** Pin compensation to the restriction that was actually removed and never cross a rejoin. */
export async function compensateTrapRelease(
  member: GuildMember,
  trap: TrapCheckBinding,
  events: IVerificationEventRepository,
  roles: IRoleManager,
  marker: ReturnType<typeof trapReleaseMarker>
): Promise<TrapReleaseHold> {
  const cases = await events.findByUserAndServer(trap.userId, trap.serverId).catch(() => null);
  if (!cases) return 'trap_compensation_failed';
  const pending = cases.find(
    (event) => event.id === trap.verificationEventId && event.status === VerificationStatus.PENDING
  );
  if (!pending) return 'trap_check_held';
  if (cases.some((event) => event.id !== pending.id && event.status === VerificationStatus.PENDING))
    return 'trap_compensation_failed';
  const fresh = await sameMembership(member, trap);
  if (!fresh) return 'trap_compensation_failed';
  if (fresh.roles.cache.has(trap.caseRoleId)) return 'trap_role_review';
  const current = await events
    .patchMetadata(
      pending.id,
      {},
      {
        // Linking new evidence advances the case revision and vetoes verification.
        // Only compensation may use the latest revision, under the original attempt.
        expectedCaseRevision: pending.case_revision,
        expectedPendingThreadId: trap.threadId,
        expectedTrapHold: null,
        expectedTrapConfirmation: null,
        expectedTrapRelease: marker,
        expectedTrapPass: { id: marker.challenge_id, generation: marker.generation },
        touchUpdatedAt: false,
      }
    )
    .catch(() => null);
  if (!ownsCompensation(current, trap)) return 'trap_compensation_failed';
  if (
    !(await roles
      .assignCaseRole(fresh, trap.caseRoleId, { verificationChannelId: trap.verificationChannelId })
      .catch(() => false))
  )
    return 'trap_compensation_failed';
  const restored = await sameMembership(member, trap);
  return restored?.roles.cache.has(trap.caseRoleId)
    ? 'trap_check_held'
    : 'trap_compensation_failed';
}
