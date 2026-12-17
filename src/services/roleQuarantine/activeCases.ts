import { metadataToRecord } from '../../utils/metadataRecord';
import { type Role, GuildMember, PartialGuildMember } from 'discord.js';
import { Prisma } from '../../db/prisma';
import {
  CaseKind,
  RoleQuarantineRoleDetail,
  RoleQuarantineSnapshot,
  RoleQuarantineSnapshotPurpose,
  RoleQuarantineSnapshotStatus,
  VerificationEvent,
} from '../../repositories/types';
import { getRoleQuarantineSettings, RoleQuarantineMode } from '../../utils/roleQuarantineSettings';
import { isCaseRoleReleaseLeaseActive } from '../../utils/caseRoleRelease';
import type { RoleQuarantineDependencies } from './dependencies';
import type {
  QuarantinePolicy,
  RoleQuarantineActiveCaseUpdateResult,
  RoleQuarantineAbandonResult,
  RoleQuarantineActiveCaseUpdateStatus,
  ActiveCaseRoleUpdateMetadata,
} from './contracts';
import { partitionRoles, buildPolicy, getAddedRoles, classifyRoles, toRoleDetail } from './roles';
import { formatError, appendMetadataEntry } from './snapshots';

async function restoreCaseRole(
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
  activeCaseRoleId: string,
  verificationEvent: VerificationEvent
): Promise<void> {
  const caseRole =
    oldMember.roles.cache.get(activeCaseRoleId) ??
    newMember.guild.roles.cache.get(activeCaseRoleId) ??
    (await newMember.guild.roles.fetch(activeCaseRoleId));
  if (!caseRole) {
    throw new Error('Assigned case role no longer exists.');
  }
  await newMember.roles.add(
    caseRole,
    `Restore compromised-account quarantine for case ${verificationEvent.id}`
  );
}

interface CaseRoleAssessment {
  purpose: RoleQuarantineSnapshotPurpose;
  mode: RoleQuarantineMode;
  policy: QuarantinePolicy;
  activeCaseRoleId: string | null;
  addedRoles: Role[];
  addedRoleIds: string[];
  caseRoleRemoved: boolean;
  authorizedCaseRoleRelease: boolean;
  caseRoleRestored: boolean;
  caseRoleRestoreError: string | null;
}

async function assessCaseRole(
  deps: RoleQuarantineDependencies,
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
  verificationEvent: VerificationEvent
): Promise<CaseRoleAssessment> {
  const serverConfig = await deps.configService.getServerConfig(newMember.guild.id);
  const settings = getRoleQuarantineSettings(serverConfig.settings);
  const purpose =
    verificationEvent.case_kind === CaseKind.COMPROMISED_ACCOUNT
      ? RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT
      : RoleQuarantineSnapshotPurpose.STANDARD_CASE;
  const mode: RoleQuarantineMode =
    purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT ? 'on' : settings.mode;
  const policy = buildPolicy(purpose, serverConfig.settings);
  const activeCaseRoleId =
    purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT
      ? (verificationEvent.quarantine_case_role_id ?? serverConfig.case_role_id)
      : serverConfig.case_role_id;
  const addedRoles = getAddedRoles(oldMember, newMember, activeCaseRoleId);
  const addedRoleIds = addedRoles.map((role) => role.id);
  const caseRoleRemoved =
    purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT &&
    activeCaseRoleId !== null &&
    oldMember.roles.cache.has(activeCaseRoleId) &&
    !newMember.roles.cache.has(activeCaseRoleId);
  const authorizedCaseRoleRelease =
    caseRoleRemoved &&
    isCaseRoleReleaseLeaseActive(
      verificationEvent.quarantine_attempt_id,
      verificationEvent.quarantine_lease_renewed_at
    );
  let caseRoleRestored = false;
  let caseRoleRestoreError: string | null = null;

  if (caseRoleRemoved && !authorizedCaseRoleRelease && activeCaseRoleId) {
    try {
      await restoreCaseRole(oldMember, newMember, activeCaseRoleId, verificationEvent);
      caseRoleRestored = true;
    } catch (error) {
      caseRoleRestoreError = formatError(error);
    }
  }
  return {
    purpose,
    mode,
    policy,
    activeCaseRoleId,
    addedRoles,
    addedRoleIds,
    caseRoleRemoved,
    authorizedCaseRoleRelease,
    caseRoleRestored,
    caseRoleRestoreError,
  };
}

async function removeAddedRoles(
  newMember: GuildMember,
  verificationEvent: VerificationEvent,
  mode: RoleQuarantineMode,
  removableRoles: Role[]
): Promise<{
  plannedRoleIds: string[];
  removedRoleIds: string[];
  failedRemovals: RoleQuarantineRoleDetail[];
}> {
  const plannedRoleIds = removableRoles.map((role) => role.id);
  const removedRoleIds: string[] = [];
  const failedRemovals: RoleQuarantineRoleDetail[] = [];

  if (mode === 'on') {
    for (const role of removableRoles) {
      try {
        await newMember.roles.remove(
          role,
          `Drasil active-case role quarantine for case ${verificationEvent.id}`
        );
        removedRoleIds.push(role.id);
      } catch (error) {
        failedRemovals.push(toRoleDetail(role, formatError(error)));
      }
    }
  }
  return { plannedRoleIds, removedRoleIds, failedRemovals };
}

async function skippedRolesBlockContainment(
  deps: RoleQuarantineDependencies,
  newMember: GuildMember,
  verificationEvent: VerificationEvent,
  activeCaseRoleId: string | null
): Promise<boolean> {
  if (!deps.caseRoleLockdownService) return true;
  try {
    const memberAudit = await deps.caseRoleLockdownService.auditMemberBypasses(
      newMember,
      new Set(),
      verificationEvent.thread_id,
      activeCaseRoleId
    );
    return (
      memberAudit.bypasses.length > 0 ||
      memberAudit.retainedPrivilegedRoleIds.length > 0 ||
      memberAudit.unremovablePrivilegeReasons.length > 0
    );
  } catch (error) {
    console.warn(
      `Failed to audit skipped role(s) for compromised-account quarantine ${verificationEvent.id}:`,
      error
    );
    return true;
  }
}

export async function enforceActiveCaseRoleUpdate(
  deps: RoleQuarantineDependencies,
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
  verificationEvent: VerificationEvent
): Promise<RoleQuarantineActiveCaseUpdateResult> {
  const {
    purpose,
    mode,
    policy,
    activeCaseRoleId,
    addedRoles,
    addedRoleIds,
    caseRoleRemoved,
    authorizedCaseRoleRelease,
    caseRoleRestored,
    caseRoleRestoreError,
  } = await assessCaseRole(deps, oldMember, newMember, verificationEvent);
  if (mode === 'off') {
    return activeCaseUpdateResult(mode, 'off', null, addedRoleIds);
  }

  if (addedRoles.length === 0 && (!caseRoleRemoved || authorizedCaseRoleRelease)) {
    return activeCaseUpdateResult(mode, 'no_new_roles', null, addedRoleIds);
  }

  const activeSnapshot = await deps.snapshotRepository.findActiveByServerAndUser(
    newMember.guild.id,
    newMember.id
  );
  const classifiedRoles = await classifyRoles(newMember, addedRoles, policy);
  const { removableRoles, skippedRoles } = partitionRoles(classifiedRoles);
  const { plannedRoleIds, removedRoleIds, failedRemovals } = await removeAddedRoles(
    newMember,
    verificationEvent,
    mode,
    removableRoles
  );
  await recordActiveCaseRoleUpdate(deps, activeSnapshot, verificationEvent, {
    at: new Date().toISOString(),
    verification_event_id: verificationEvent.id,
    mode,
    added_role_ids: addedRoleIds,
    planned_role_ids: plannedRoleIds,
    removed_role_ids: removedRoleIds,
    skipped_roles: skippedRoles,
    failed_removals: failedRemovals,
    case_role_removed: caseRoleRemoved,
    case_role_restored: caseRoleRestored,
    case_role_restore_error: caseRoleRestoreError,
  });

  let containmentBlocked = caseRoleRestoreError !== null || failedRemovals.length > 0;
  if (
    purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT &&
    skippedRoles.length > 0 &&
    !containmentBlocked
  ) {
    containmentBlocked = await skippedRolesBlockContainment(
      deps,
      newMember,
      verificationEvent,
      activeCaseRoleId
    );
  }

  if (
    purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT &&
    containmentBlocked &&
    deps.verificationEventRepository
  ) {
    await deps.verificationEventRepository.markParkedContainmentIncomplete(
      verificationEvent.id,
      {}
    );
  }

  return activeCaseUpdateResult(
    mode,
    mode === 'audit_only' ? 'audit_only' : 'enforced',
    activeSnapshot?.id ?? null,
    addedRoleIds,
    plannedRoleIds,
    removedRoleIds,
    skippedRoles,
    failedRemovals,
    containmentBlocked
  );
}

export async function abandonActiveSnapshot(
  deps: RoleQuarantineDependencies,
  serverId: string,
  userId: string,
  reason: string,
  actorId?: string | null
): Promise<RoleQuarantineAbandonResult> {
  const snapshot = await deps.snapshotRepository.findActiveByServerAndUser(serverId, userId);
  if (!snapshot) {
    return { status: 'no_active_snapshot', snapshotId: null };
  }

  await deps.snapshotRepository.update(snapshot.id, {
    status: RoleQuarantineSnapshotStatus.ABANDONED,
    metadata: {
      ...metadataToRecord(snapshot.metadata),
      abandoned_at: new Date().toISOString(),
      abandoned_by: actorId ?? null,
      abandon_reason: reason,
    } as unknown as Prisma.JsonValue,
  });

  return { status: 'abandoned', snapshotId: snapshot.id };
}

function activeCaseUpdateResult(
  mode: RoleQuarantineMode,
  status: RoleQuarantineActiveCaseUpdateStatus,
  snapshotId: string | null,
  addedRoleIds: readonly string[],
  plannedRoleIds: readonly string[] = [],
  removedRoleIds: readonly string[] = [],
  skippedRoles: readonly RoleQuarantineRoleDetail[] = [],
  failedRemovals: readonly RoleQuarantineRoleDetail[] = [],
  containmentRegressed = false
): RoleQuarantineActiveCaseUpdateResult {
  return {
    status,
    mode,
    snapshotId,
    addedRoleIds,
    plannedRoleIds,
    removedRoleIds,
    skippedRoles,
    failedRemovals,
    containmentRegressed,
  };
}

async function recordActiveCaseRoleUpdate(
  deps: RoleQuarantineDependencies,
  snapshot: RoleQuarantineSnapshot | null,
  verificationEvent: VerificationEvent,
  entry: ActiveCaseRoleUpdateMetadata
): Promise<void> {
  const activeCaseUpdatesKey = 'active_case_role_updates';

  if (snapshot) {
    const snapshotMetadata = appendMetadataEntry(snapshot.metadata, activeCaseUpdatesKey, entry);
    try {
      await deps.snapshotRepository.update(snapshot.id, {
        metadata: snapshotMetadata as unknown as Prisma.JsonValue,
      });
    } catch (error) {
      console.warn(`Failed to record active-case role update on snapshot ${snapshot.id}:`, error);
    }
  }

  if (!deps.verificationEventRepository) {
    return;
  }

  const verificationMetadata = appendMetadataEntry(
    verificationEvent.metadata,
    activeCaseUpdatesKey,
    entry
  );
  try {
    await deps.verificationEventRepository.patchMetadata(
      verificationEvent.id,
      { [activeCaseUpdatesKey]: verificationMetadata[activeCaseUpdatesKey] },
      { touchUpdatedAt: false }
    );
  } catch (error) {
    console.warn(
      `Failed to record active-case role update on verification event ${verificationEvent.id}:`,
      error
    );
  }
}
