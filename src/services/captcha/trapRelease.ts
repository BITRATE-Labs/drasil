import type { GuildMember, User } from 'discord.js';
import type { ICaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import type { TrapCheckBinding } from '../../repositories/trapCheck';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { VerificationStatus } from '../../repositories/types';
import type { IRoleManager } from '../RoleManager';
import type { IRoleGateService } from '../RoleGateService';
import { isBotCaptchaMethodConfigured } from './readiness';
import { checkTrapMember } from './trapMember';

interface TrapRelease {
  trap: TrapCheckBinding;
  challengeId: string;
  generation: number;
  actorId: string;
  member: GuildMember;
  roles: IRoleManager;
  gate: IRoleGateService;
  challenges: ICaptchaChallengeRepository;
}

export type TrapReleaseHold = 'trap_check_held' | 'trap_role_review' | 'trap_compensation_failed';

/** Gate cleanup may only remove the role that triggered the case. No grants or role restoration. */
export async function prepareTrapRelease(
  input: TrapRelease
): Promise<GuildMember | TrapReleaseHold> {
  const { trap, roles, gate, challenges, challengeId, generation, actorId } = input;
  const current = async (): Promise<boolean> =>
    isBotCaptchaMethodConfigured(trap.method) &&
    (await challenges.reviewTrapCheck({ ...trap, challengeId, generation, phase: 'pass' }, trap))
      .outcome === 'restore';
  const member = await checkTrapMember(input.member, trap, roles, 'pass');
  if (!member) return 'trap_role_review';
  const preview = await gate.previewResolution(member);
  if (
    !preview.enabled ||
    preview.warnings.length ||
    preview.shouldAddMemberAccess ||
    !preview.shouldRemoveHoneypot ||
    !preview.honeypotRole?.exists ||
    preview.honeypotRole.roleId !== trap.roleId ||
    preview.honeypotRole.current !== !trap.snapshotId ||
    preview.honeypotRole.quarantined !== !!trap.snapshotId ||
    preview.activeSnapshotId !== trap.snapshotId ||
    (preview.memberAccessRole?.roleId ?? null) !== trap.memberAccessRoleId ||
    (preview.memberAccessRole &&
      (!preview.memberAccessRole.current || !preview.memberAccessRole.exists))
  )
    return 'trap_role_review';
  if (!(await current())) return 'trap_check_held';
  const cleanup = await gate.applyResolution(member, { id: actorId } as User, 'verify', preview);
  const [effect] = cleanup.results;
  if (
    !cleanup.applied ||
    cleanup.warnings.length ||
    cleanup.results.length !== 1 ||
    effect.operation !== 'remove_honeypot' ||
    effect.roleId !== trap.roleId ||
    effect.status !== (trap.snapshotId ? 'kept_removed_by_quarantine' : 'removed')
  )
    return 'trap_role_review';
  const checked = await checkTrapMember(member, trap, roles, 'cleaned');
  if (!checked) return 'trap_role_review';
  return (await current()) ? checked : 'trap_check_held';
}

async function sameMembership(
  member: GuildMember,
  trap: TrapCheckBinding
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

/** Pin compensation to the restriction that was actually removed and never cross a rejoin. */
export async function compensateTrapRelease(
  member: GuildMember,
  trap: TrapCheckBinding,
  events: IVerificationEventRepository,
  roles: IRoleManager
): Promise<TrapReleaseHold> {
  const cases = await events.findByUserAndServer(trap.userId, trap.serverId).catch(() => null);
  if (cases && !cases.some((event) => event.status === VerificationStatus.PENDING))
    return 'trap_check_held';
  const fresh = await sameMembership(member, trap);
  if (!fresh) return 'trap_compensation_failed';
  if (fresh.roles.cache.has(trap.caseRoleId)) return 'trap_role_review';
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
