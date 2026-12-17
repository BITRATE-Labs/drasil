import { getGuildRole, getBotMember } from '../../utils/discordRoleLookup';
import { metadataToRecord } from '../../utils/metadataRecord';
import { GuildMember, Role, User } from 'discord.js';
import { Prisma } from '../../db/prisma';
import { unsettledRestrictionRoleIds } from '../../repositories/RoleQuarantineSnapshotRepository';
import {
  RoleQuarantineRoleDetail,
  RoleQuarantineSnapshot,
  RoleQuarantineSnapshotPurpose,
  RoleQuarantineSnapshotStatus,
  RoleQuarantineSnapshotUpdate,
} from '../../repositories/types';
import { getManualIntakeSettings } from '../../utils/manualIntakeSettings';
import { getRoleGateSettings } from '../../utils/roleGateSettings';
import {
  COMPROMISED_ACCOUNT_PRIVILEGED_ROLE_PERMISSIONS,
  STANDARD_QUARANTINE_PRIVILEGED_ROLE_PERMISSIONS,
} from '../../utils/privilegedRolePermissions';
import type { RoleQuarantineDependencies } from './dependencies';
import type {
  RoleRestorationFence,
  RoleQuarantineAppliedEffects,
  RoleQuarantineRestoreResult,
  RoleQuarantineRestoreStatus,
} from './contracts';
import { readStringArray, formatError } from './snapshots';
import { toRoleDetail, isBotRole, hasPrivilegedPermissions } from './roles';

type SnapshotUpdater = (
  data: RoleQuarantineSnapshotUpdate
) => Promise<RoleQuarantineSnapshot | null>;

interface RestorationPlan {
  botMember: GuildMember | null;
  policyManagedRestoreSkips: Set<string>;
  privilegedRoleIdsAtSnapshot: Set<string>;
  privilegedPermissions: readonly bigint[];
  attemptedRoleIds: string[];
  unsettledRoles: string[];
  restoredRoleIds: string[];
  skippedRoles: RoleQuarantineRoleDetail[];
  failedRestores: RoleQuarantineRoleDetail[];
}

async function restorationPlan(
  deps: RoleQuarantineDependencies,
  member: GuildMember,
  snapshot: RoleQuarantineSnapshot
): Promise<RestorationPlan> {
  const serverConfig = await deps.configService.getServerConfig(member.guild.id);
  const roleGateSettings = getRoleGateSettings(serverConfig.settings);
  const manualIntakeSettings = getManualIntakeSettings(serverConfig.settings);
  const policyManagedRestoreSkips = new Set<string>();
  if (roleGateSettings.enabled && roleGateSettings.honeypotRoleId) {
    policyManagedRestoreSkips.add(roleGateSettings.honeypotRoleId);
  }
  if (manualIntakeSettings.enabled && manualIntakeSettings.roleId) {
    policyManagedRestoreSkips.add(manualIntakeSettings.roleId);
  }

  const botMember = await getBotMember(member);
  const privilegedRoleIdsAtSnapshot = new Set(
    readStringArray(metadataToRecord(snapshot.metadata).privileged_role_ids_at_snapshot)
  );
  const privilegedPermissions =
    snapshot.purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT
      ? COMPROMISED_ACCOUNT_PRIVILEGED_ROLE_PERMISSIONS
      : STANDARD_QUARANTINE_PRIVILEGED_ROLE_PERMISSIONS;
  const originalRoleIds = new Set(snapshot.original_role_ids);
  const unsettledRoles = unsettledRestrictionRoleIds(snapshot);
  const attemptedRoleIds = [...new Set([...snapshot.removed_role_ids, ...unsettledRoles])].filter(
    (roleId) => originalRoleIds.has(roleId)
  );
  const restoredRoleIds: string[] = [];
  const skippedRoles: RoleQuarantineRoleDetail[] = [];
  const failedRestores: RoleQuarantineRoleDetail[] = [];
  return {
    botMember,
    policyManagedRestoreSkips,
    privilegedRoleIdsAtSnapshot,
    privilegedPermissions,
    attemptedRoleIds,
    unsettledRoles,
    restoredRoleIds,
    skippedRoles,
    failedRestores,
  };
}

interface Restoration {
  snapshot: RoleQuarantineSnapshot;
  updateSnapshot: SnapshotUpdater;
  member: GuildMember;
  moderator?: User;
  fence?: RoleRestorationFence;
  appliedEffects?: RoleQuarantineAppliedEffects;
  joinedAt: Date | null;
  plan: RestorationPlan;
}

async function holdForPendingCase(context: Restoration): Promise<RoleQuarantineRestoreResult> {
  const {
    snapshot,
    updateSnapshot,
    plan: { attemptedRoleIds, restoredRoleIds, skippedRoles, failedRestores },
  } = context;
  await updateSnapshot({
    status: RoleQuarantineSnapshotStatus.ACTIVE,
    restoredRoleIds,
    failedRestores: failedRestores as unknown as Prisma.JsonValue,
    metadata: {
      ...metadataToRecord(snapshot.metadata),
      restore_skipped_roles: skippedRoles,
      restore_held_pending_case_at: new Date().toISOString(),
    } as unknown as Prisma.JsonValue,
  });
  return {
    status: 'held_pending_case',
    snapshotId: snapshot.id,
    attemptedRoleIds,
    restoredRoleIds,
    skippedRoles,
    failedRestores,
  };
}

async function checkRestoredRole(
  context: Restoration,
  role: Role
): Promise<RoleQuarantineRestoreResult | null> {
  const {
    member,
    joinedAt,
    appliedEffects,
    fence,
    plan: { restoredRoleIds, failedRestores },
  } = context;
  let postRestoreFenceError: unknown = null;
  let canKeepRestoredRole = true;
  if (fence) {
    try {
      canKeepRestoredRole = await fence.canRestoreRole();
    } catch (error) {
      postRestoreFenceError = error;
      canKeepRestoredRole = false;
    }
  }
  if (!canKeepRestoredRole) {
    try {
      // A later membership must not inherit compensation for this operation.
      const sameMembership =
        !appliedEffects ||
        (joinedAt &&
          (
            await member.guild.members.fetch({ user: member.id, force: true })
          ).joinedAt?.getTime() === joinedAt.getTime());
      if (sameMembership)
        await member.roles.remove(role, 'Drasil role quarantine restore halted by pending case');
    } catch (error) {
      restoredRoleIds.push(role.id);
      failedRestores.push(
        toRoleDetail(role, `pending-case compensation failed: ${formatError(error)}`)
      );
    }
    const held = await holdForPendingCase(context);
    if (postRestoreFenceError) {
      throw postRestoreFenceError;
    }
    return held;
  }
  return null;
}

async function restoreEligibleRoles(context: Restoration): Promise<RoleQuarantineRestoreResult> {
  const {
    member,
    moderator,
    fence,
    plan: {
      attemptedRoleIds,
      restoredRoleIds,
      skippedRoles,
      failedRestores,
      botMember,
      policyManagedRestoreSkips,
      privilegedRoleIdsAtSnapshot,
      privilegedPermissions,
    },
  } = context;
  for (const roleId of attemptedRoleIds) {
    const role = await getGuildRole(member, roleId);
    if (!role) {
      skippedRoles.push({ role_id: roleId, reason: 'role no longer exists' });
      continue;
    }

    const restoreSkipReason = getRestoreSkipReason(
      role,
      botMember,
      policyManagedRestoreSkips,
      privilegedRoleIdsAtSnapshot,
      privilegedPermissions
    );
    if (restoreSkipReason) {
      skippedRoles.push(toRoleDetail(role, restoreSkipReason));
      continue;
    }

    if (member.roles.cache.has(role.id)) {
      restoredRoleIds.push(role.id);
      continue;
    }

    if (fence && !(await fence.canRestoreRole())) {
      return holdForPendingCase(context);
    }

    try {
      await member.roles.add(role, formatRestoreReason(moderator));
    } catch (error) {
      failedRestores.push(toRoleDetail(role, formatError(error)));
      continue;
    }

    const held = await checkRestoredRole(context, role);
    if (held) return held;
    restoredRoleIds.push(role.id);
  }
  return finalizeRestoration(context);
}

async function finalizeRestoration(context: Restoration): Promise<RoleQuarantineRestoreResult> {
  const {
    snapshot,
    updateSnapshot,
    moderator,
    plan: { attemptedRoleIds, restoredRoleIds, skippedRoles, failedRestores, unsettledRoles },
  } = context;
  const retryableSkippedRoles = skippedRoles.filter((role) =>
    isRetryableRestoreSkipReason(role.reason)
  );
  const restoreStatus: RoleQuarantineRestoreStatus =
    failedRestores.length > 0 || retryableSkippedRoles.length > 0 || unsettledRoles.length > 0
      ? 'partially_restored'
      : 'restored';
  const restoreCompleted = restoreStatus === 'restored';

  const updated = await updateSnapshot({
    expectedRestorationRoleIds: attemptedRoleIds,
    status: restoreCompleted
      ? RoleQuarantineSnapshotStatus.RESTORED
      : RoleQuarantineSnapshotStatus.ACTIVE,
    restoredRoleIds,
    failedRestores: failedRestores as unknown as Prisma.JsonValue,
    metadata: {
      ...metadataToRecord(snapshot.metadata),
      restore_skipped_roles: skippedRoles,
      restore_retryable_skipped_roles: retryableSkippedRoles,
    } as unknown as Prisma.JsonValue,
    restoredAt: restoreCompleted ? new Date() : undefined,
    restoredBy: restoreCompleted ? (moderator?.id ?? null) : undefined,
  });

  return {
    status:
      updated?.status === RoleQuarantineSnapshotStatus.ACTIVE
        ? 'partially_restored'
        : restoreStatus,
    snapshotId: snapshot.id,
    attemptedRoleIds,
    restoredRoleIds,
    skippedRoles,
    failedRestores,
  };
}

export async function restoreMemberRoles(
  deps: RoleQuarantineDependencies,
  member: GuildMember,
  moderator?: User,
  fence?: RoleRestorationFence,
  appliedEffects?: RoleQuarantineAppliedEffects
): Promise<RoleQuarantineRestoreResult> {
  const snapshot = appliedEffects
    ? { ...appliedEffects.snapshot, removed_role_ids: [...appliedEffects.removedRoleIds] }
    : await deps.snapshotRepository.findActiveByServerAndUser(member.guild.id, member.id);
  if (snapshot && (snapshot.server_id !== member.guild.id || snapshot.user_id !== member.id))
    throw new Error('Quarantine effects belong to a different member');
  if (!snapshot) {
    return {
      status: 'no_active_snapshot',
      snapshotId: null,
      attemptedRoleIds: [],
      restoredRoleIds: [],
      skippedRoles: [],
      failedRestores: [],
    };
  }

  // Exact late effects can outlive a restored snapshot. Never reopen or overwrite it.
  const updateSnapshot = async (
    data: RoleQuarantineSnapshotUpdate
  ): Promise<RoleQuarantineSnapshot | null> => {
    return appliedEffects ? null : deps.snapshotRepository.update(snapshot.id, data);
  };
  const joinedAt = member.joinedAt;

  if (
    snapshot.created_at &&
    member.joinedAt &&
    member.joinedAt.getTime() > snapshot.created_at.getTime()
  ) {
    await updateSnapshot({
      status: RoleQuarantineSnapshotStatus.ABANDONED,
      metadata: {
        ...metadataToRecord(snapshot.metadata),
        abandoned_at: new Date().toISOString(),
        abandoned_by: moderator?.id ?? null,
        abandon_reason: 'membership_replaced_before_role_restoration',
        replacement_membership_joined_at: member.joinedAt.toISOString(),
      } as unknown as Prisma.JsonValue,
    });
    return {
      status: 'abandoned_membership_changed',
      snapshotId: snapshot.id,
      attemptedRoleIds: [],
      restoredRoleIds: [],
      skippedRoles: [],
      failedRestores: [],
    };
  }

  const plan = await restorationPlan(deps, member, snapshot);
  const { attemptedRoleIds, unsettledRoles } = plan;
  if (
    unsettledRoles.length &&
    (!deps.verificationEventRepository ||
      (await deps.verificationEventRepository.findActiveByUserAndServer(
        member.id,
        member.guild.id
      )))
  ) {
    return {
      status: 'held_pending_case',
      snapshotId: snapshot.id,
      attemptedRoleIds,
      restoredRoleIds: [],
      skippedRoles: [],
      failedRestores: [],
    };
  }
  return restoreEligibleRoles({
    member,
    moderator,
    fence,
    appliedEffects,
    joinedAt,
    snapshot,
    updateSnapshot,
    plan,
  });
}

function getRestoreSkipReason(
  role: Role,
  botMember: GuildMember | null,
  policyManagedRestoreSkips: ReadonlySet<string>,
  privilegedRoleIdsAtSnapshot: ReadonlySet<string>,
  privilegedPermissions: readonly bigint[]
): string | undefined {
  if (policyManagedRestoreSkips.has(role.id)) {
    return 'policy-managed role gate role';
  }
  if (isBotRole(role)) {
    return 'bot-managed role';
  }
  if (role.managed) {
    return 'managed role';
  }
  if (
    hasPrivilegedPermissions(role, privilegedPermissions) &&
    !privilegedRoleIdsAtSnapshot.has(role.id)
  ) {
    return 'role became privileged';
  }
  if (!botMember) {
    return 'Drasil member could not be loaded';
  }
  if (botMember.roles.highest.comparePositionTo(role) <= 0) {
    return 'role is at or above Drasil role';
  }

  return undefined;
}

function isRetryableRestoreSkipReason(reason: string): boolean {
  return (
    reason === 'Drasil member could not be loaded' || reason === 'role is at or above Drasil role'
  );
}

function formatRestoreReason(moderator?: User): string {
  return moderator
    ? `Drasil role quarantine restore by ${moderator.id}`
    : 'Drasil role quarantine restore rollback';
}
