import { getBotMember } from '../../utils/discordRoleLookup';
import { restrictionRoleFact } from '../../utils/restrictionRoleFact';
import { classifyRestrictionRoles } from '@drasil/application';
import { GuildMember, PartialGuildMember, Role } from 'discord.js';
import {
  RoleQuarantineRoleDetail,
  RoleQuarantineSnapshotPurpose,
  ServerSettings,
} from '../../repositories/types';
import { getManualIntakeSettings } from '../../utils/manualIntakeSettings';
import { getRoleQuarantineSettings } from '../../utils/roleQuarantineSettings';
import {
  COMPROMISED_ACCOUNT_PRIVILEGED_ROLE_PERMISSIONS,
  STANDARD_QUARANTINE_PRIVILEGED_ROLE_PERMISSIONS,
} from '../../utils/privilegedRolePermissions';
import type { QuarantinePolicy, ClassifiedRole } from './contracts';

export function buildPolicy(
  purpose: RoleQuarantineSnapshotPurpose,
  settings: ServerSettings
): QuarantinePolicy {
  if (purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT) {
    return {
      purpose,
      exemptRoleIds: new Set(),
      privilegedPermissions: COMPROMISED_ACCOUNT_PRIVILEGED_ROLE_PERMISSIONS,
    };
  }

  const quarantineSettings = getRoleQuarantineSettings(settings);
  const manualIntakeSettings = getManualIntakeSettings(settings);
  const exemptRoleIds = new Set(quarantineSettings.exemptRoleIds);
  if (manualIntakeSettings.enabled && manualIntakeSettings.roleId) {
    exemptRoleIds.add(manualIntakeSettings.roleId);
  }
  return {
    purpose,
    exemptRoleIds,
    privilegedPermissions: STANDARD_QUARANTINE_PRIVILEGED_ROLE_PERMISSIONS,
  };
}

export async function classifyMemberRoles(
  member: GuildMember,
  caseRoleId: string | null,
  policy: QuarantinePolicy
): Promise<ClassifiedRole[]> {
  return classifyRoles(member, getMemberRoles(member, caseRoleId), policy);
}

export async function classifyRoles(
  member: GuildMember,
  roles: readonly Role[],
  policy: QuarantinePolicy
): Promise<ClassifiedRole[]> {
  const botMember = await getBotMember(member);
  const dispositions = classifyRestrictionRoles({
    guildId: member.guild.id,
    caseRoleId: null,
    purpose: policy.purpose,
    quarantineMode: 'on',
    exemptRoleIds: [...policy.exemptRoleIds],
    manualIntakeRoleId: null,
    botHighestPosition: botMember?.roles.highest.position ?? null,
    roles: roles.map((role) => restrictionRoleFact(role, botMember)),
  });
  return roles.map((role, index) => ({
    role,
    skipReason: dispositions[index].skipReason ?? undefined,
  }));
}

export function partitionRoles(classifiedRoles: readonly ClassifiedRole[]): {
  removableRoles: Role[];
  skippedRoles: RoleQuarantineRoleDetail[];
} {
  const removableRoles = classifiedRoles
    .filter((classifiedRole) => classifiedRole.skipReason === undefined)
    .map((classifiedRole) => classifiedRole.role);
  const skippedRoles = classifiedRoles
    .filter((classifiedRole) => classifiedRole.skipReason !== undefined)
    .map((classifiedRole) =>
      toRoleDetail(classifiedRole.role, classifiedRole.skipReason ?? 'skipped')
    );
  return { removableRoles, skippedRoles };
}

export function getSnapshotRoleIds(member: GuildMember, caseRoleId: string | null): string[] {
  return getMemberRoles(member, caseRoleId).map((role) => role.id);
}

function getMemberRoles(member: GuildMember, caseRoleId: string | null): Role[] {
  return [...member.roles.cache.values()].filter(
    (role) => role.id !== member.guild.id && role.id !== caseRoleId
  );
}

export function getAddedRoles(
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
  caseRoleId: string | null
): Role[] {
  return [...newMember.roles.cache.values()].filter(
    (role) =>
      role.id !== newMember.guild.id &&
      role.id !== caseRoleId &&
      !oldMember.roles.cache.has(role.id)
  );
}

export function hasPrivilegedPermissions(role: Role, permissions: readonly bigint[]): boolean {
  return permissions.some((permission) => role.permissions.has(permission));
}

export function isBotRole(role: Role): boolean {
  const tags = role.tags as { botId?: string | null } | null;
  return typeof tags?.botId === 'string';
}

export function toRoleDetail(role: Role, reason: string): RoleQuarantineRoleDetail {
  return {
    role_id: role.id,
    role_name: role.name,
    reason,
  };
}
