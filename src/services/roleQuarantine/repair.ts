import { restrictionRoleFact } from '../../utils/restrictionRoleFact';
import { classifyRestrictionRoles, restrictionMemberHasProtectedRole } from '@drasil/application';
import { GuildMember, type Role, User } from 'discord.js';
import {
  RoleQuarantineSnapshot,
  RoleQuarantineSnapshotPurpose,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { getManualIntakeSettings } from '../../utils/manualIntakeSettings';
import { getRoleGateSettings } from '../../utils/roleGateSettings';
import { getRoleQuarantineSettings } from '../../utils/roleQuarantineSettings';
import type { RoleQuarantineDependencies } from './dependencies';
import {
  type RestrictionRepairFence,
  type RoleQuarantineApplyResult,
  RoleQuarantineApplyError,
} from './contracts';

type ActiveCases = NonNullable<RoleQuarantineDependencies['verificationEventRepository']>;

function repairCaseStillCurrent(
  current: VerificationEvent | null,
  member: GuildMember,
  fence: RestrictionRepairFence,
  joinedAt: number
): current is VerificationEvent {
  return !(
    !current ||
    current.server_id !== member.guild.id ||
    current.user_id !== member.id ||
    current.status !== VerificationStatus.PENDING ||
    current.case_revision !== fence.caseRevision ||
    current.quarantine_attempt_id ||
    member.joinedAt?.getTime() !== joinedAt ||
    member.guild.ownerId === member.id
  );
}

async function checkRepairRole(
  deps: RoleQuarantineDependencies,
  cases: ActiveCases,
  member: GuildMember,
  caseRecord: VerificationEvent,
  fence: RestrictionRepairFence,
  joinedAt: number,
  roleId: string
): Promise<{ member: GuildMember; role: Role; current: VerificationEvent }> {
  await fence.assertOwner();
  const current = await cases.findById(caseRecord.id);
  member = await member.guild.members.fetch({ user: member.id, force: true });
  await member.guild.roles.fetch();
  const config = await deps.configService.getServerConfig(member.guild.id, {
    forceRefresh: true,
    failOnReadError: true,
  });
  const caseRoleId = current?.quarantine_case_role_id ?? config.case_role_id;
  const role = member.guild.roles.cache.get(roleId);
  const bot = await member.guild.members.fetchMe({ force: true });
  const policy = getRoleQuarantineSettings(config.settings);
  const intake = getManualIntakeSettings(config.settings);
  const gate = getRoleGateSettings(config.settings);
  const disposition =
    role &&
    classifyRestrictionRoles({
      guildId: member.guild.id,
      caseRoleId,
      purpose: 'standard_case',
      quarantineMode: policy.mode,
      exemptRoleIds: [...policy.exemptRoleIds],
      manualIntakeRoleId: intake.enabled ? intake.roleId : null,
      botHighestPosition: bot.roles.highest.position,
      roles: [restrictionRoleFact(role, bot)],
    })[0];
  if (
    !repairCaseStillCurrent(current, member, fence, joinedAt) ||
    !role ||
    !member.roles.cache.has(roleId) ||
    roleId === config.case_role_id ||
    !disposition?.removable ||
    restrictionMemberHasProtectedRole(
      [...member.roles.cache.values()].map((r) => ({
        id: r.id,
        permissions: r.permissions.bitfield.toString(),
      })),
      caseRoleId
    ) ||
    (gate.enabled && roleId === gate.honeypotRoleId)
  )
    throw new Error('Restriction repair precondition changed');
  return { member, role, current };
}

async function removeAndObserve(
  member: GuildMember,
  role: Role,
  roleId: string,
  actor: User,
  joinedAt: number
): Promise<{ member: GuildMember; absent: boolean; writeError: unknown }> {
  let writeError: unknown;
  try {
    await member.roles.remove(role, `Drasil selected restriction repair by ${actor.id}`);
  } catch (error) {
    writeError = error;
  }
  let absent = false;
  try {
    const observed = await member.guild.members.fetch({ user: member.id, force: true });
    absent = observed.joinedAt?.getTime() === joinedAt && !observed.roles.cache.has(roleId);
    member = observed;
  } catch {
    /* An unavailable read cannot prove removal. */
  }
  return { member, absent, writeError };
}

async function recordRepairOutcome(
  deps: RoleQuarantineDependencies,
  snapshot: RoleQuarantineSnapshot,
  fence: RestrictionRepairFence,
  roleId: string,
  absent: boolean
): Promise<RoleQuarantineSnapshot | null> {
  let recorded: RoleQuarantineSnapshot | null = null;
  try {
    recorded = await deps.snapshotRepository.recordRestrictionRepairOutcome({
      snapshotId: snapshot.id,
      requestId: fence.requestId,
      attemptToken: fence.attemptToken,
      roleId,
      state: absent ? 'applied' : 'unknown',
    });
  } catch {
    /* Preserve exact local effects for closure reconciliation after a lost outcome write. */
  }
  return recorded;
}

function validateRepair(
  deps: RoleQuarantineDependencies,
  member: GuildMember,
  roleIds: readonly string[],
  fence: RestrictionRepairFence
): { cases: ActiveCases; joinedAt: number } {
  if (
    !deps.verificationEventRepository ||
    !roleIds.length ||
    new Set(roleIds).size !== roleIds.length
  )
    throw new Error('Invalid restriction repair');
  const cases = deps.verificationEventRepository;
  const joinedAt = Date.parse(fence.joinedAt);
  if (!Number.isFinite(joinedAt) || member.joinedAt?.getTime() !== joinedAt)
    throw new Error('Restriction membership changed');
  return { cases, joinedAt };
}

export async function repairCaseRoles(
  deps: RoleQuarantineDependencies,
  member: GuildMember,
  caseRecord: VerificationEvent,
  roleIds: readonly string[],
  actor: User,
  fence: RestrictionRepairFence
): Promise<RoleQuarantineApplyResult> {
  const { cases, joinedAt } = validateRepair(deps, member, roleIds, fence);
  const removed: string[] = [];
  let snapshot: RoleQuarantineSnapshot | null = null;
  const result = (): RoleQuarantineApplyResult => ({
    status: 'quarantined',
    mode: 'on',
    purpose: snapshot?.purpose ?? RoleQuarantineSnapshotPurpose.STANDARD_CASE,
    snapshotId: snapshot?.id ?? null,
    originalRoleIds: snapshot?.original_role_ids ?? [],
    plannedRoleIds: [...roleIds],
    removedRoleIds: [...removed],
    skippedRoles: [],
    failedRemovals: [],
    ...(snapshot ? { appliedEffects: { snapshot, removedRoleIds: [...removed] } } : {}),
  });
  try {
    for (const roleId of roleIds) {
      const checked = await checkRepairRole(
        deps,
        cases,
        member,
        caseRecord,
        fence,
        joinedAt,
        roleId
      );
      member = checked.member;
      const { role, current } = checked;
      await fence.assertOwner();
      snapshot = await deps.snapshotRepository.appendRestrictionRepairRoles({
        caseId: current.id,
        caseRevision: fence.caseRevision,
        requestId: fence.requestId,
        attemptToken: fence.attemptToken,
        userId: member.id,
        roleIds: [roleId],
      });
      if (!snapshot) throw new Error('Restriction repair ownership lost');
      const observed = await removeAndObserve(member, role, roleId, actor, joinedAt);
      member = observed.member;
      const { absent, writeError } = observed;
      if (absent) removed.push(roleId);
      const recorded = await recordRepairOutcome(deps, snapshot, fence, roleId, absent);
      if (recorded) snapshot = recorded;
      const after = await cases.findById(caseRecord.id);
      if (removed.length && after?.status !== VerificationStatus.PENDING) {
        await deps.actions.restoreMemberRoles(
          member,
          actor,
          {
            canRestoreRole: async () =>
              !(await cases.findActiveByUserAndServer(member.id, member.guild.id)),
          },
          result().appliedEffects
        );
      }
      if (!recorded || writeError || !absent)
        throw new Error('Restriction repair outcome requires reconciliation');
    }
    return result();
  } catch (error) {
    throw new RoleQuarantineApplyError('Restriction repair stopped', result(), error);
  }
}
