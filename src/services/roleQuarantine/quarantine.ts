import { metadataToRecord } from '../../utils/metadataRecord';
import { GuildMember, User } from 'discord.js';
import { Prisma } from '../../db/prisma';
import {
  RoleQuarantineRoleDetail,
  RoleQuarantineSnapshot,
  RoleQuarantineSnapshotPurpose,
  RoleQuarantineSnapshotStatus,
  VerificationEvent,
} from '../../repositories/types';
import { getRoleQuarantineSettings, RoleQuarantineMode } from '../../utils/roleQuarantineSettings';
import type { RoleQuarantineDependencies } from './dependencies';
import {
  type RoleQuarantineApplyResult,
  type RoleQuarantinePreviewResult,
  type QuarantineAttemptFence,
  RoleQuarantineApplyError,
} from './contracts';
import {
  partitionRoles,
  buildPolicy,
  classifyMemberRoles,
  getSnapshotRoleIds,
  toRoleDetail,
  hasPrivilegedPermissions,
} from './roles';
import {
  persistSnapshotUpdate,
  uniqueStrings,
  readStringArray,
  persistSnapshotCreate,
  formatError,
  readRoleDetails,
} from './snapshots';

export async function quarantineMember(
  deps: RoleQuarantineDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  moderator?: User
): Promise<RoleQuarantineApplyResult> {
  return applyQuarantine(
    deps,
    member,
    verificationEvent,
    moderator,
    RoleQuarantineSnapshotPurpose.STANDARD_CASE
  );
}

export async function previewCompromisedAccount(
  deps: RoleQuarantineDependencies,
  member: GuildMember
): Promise<RoleQuarantinePreviewResult> {
  const serverConfig = await deps.configService.getServerConfig(member.guild.id);
  const policy = buildPolicy(
    RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT,
    serverConfig.settings
  );
  const classifiedRoles = await classifyMemberRoles(member, serverConfig.case_role_id, policy);
  const removableRoles = classifiedRoles.filter((role) => role.skipReason === undefined);

  return {
    purpose: policy.purpose,
    originalRoleIds: getSnapshotRoleIds(member, serverConfig.case_role_id),
    plannedRoleIds: removableRoles.map(({ role }) => role.id),
    skippedRoles: classifiedRoles
      .filter((role) => role.skipReason !== undefined)
      .map(({ role, skipReason }) => toRoleDetail(role, skipReason ?? 'skipped')),
    privilegedRoleIds: removableRoles
      .filter(({ role }) => hasPrivilegedPermissions(role, policy.privilegedPermissions))
      .map(({ role }) => role.id),
  };
}

export async function quarantineCompromisedAccount(
  deps: RoleQuarantineDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  moderator: User,
  attemptFence: QuarantineAttemptFence
): Promise<RoleQuarantineApplyResult> {
  return applyQuarantine(
    deps,
    member,
    verificationEvent,
    moderator,
    RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT,
    attemptFence
  );
}

interface QuarantineRequest {
  member: GuildMember;
  verificationEvent: VerificationEvent;
  moderator: User | undefined;
  purpose: RoleQuarantineSnapshotPurpose;
  attemptFence?: QuarantineAttemptFence;
}

async function loadCurrentSnapshot(
  deps: RoleQuarantineDependencies,
  request: QuarantineRequest
): Promise<RoleQuarantineSnapshot | null> {
  const { member, purpose, moderator, verificationEvent, attemptFence } = request;
  let activeSnapshot = await deps.snapshotRepository.findActiveByServerAndUser(
    member.guild.id,
    member.id
  );

  if (
    activeSnapshot &&
    purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT &&
    activeSnapshot.created_at &&
    member.joinedAt &&
    member.joinedAt.getTime() > activeSnapshot.created_at.getTime()
  ) {
    await attemptFence?.assertOwner();
    const abandonedSnapshot = await persistSnapshotUpdate(
      deps,
      activeSnapshot.id,
      {
        status: RoleQuarantineSnapshotStatus.ABANDONED,
        metadata: {
          ...metadataToRecord(activeSnapshot.metadata),
          abandoned_at: new Date().toISOString(),
          abandoned_by: moderator?.id ?? null,
          abandon_reason: 'membership_replaced_before_new_quarantine',
          replacement_membership_joined_at: member.joinedAt.toISOString(),
        } as unknown as Prisma.JsonValue,
      },
      verificationEvent.id,
      attemptFence
    );
    if (!abandonedSnapshot) {
      throw new Error(
        `Failed to abandon stale role quarantine snapshot for case ${verificationEvent.id}`
      );
    }
    activeSnapshot = null;
  }
  return activeSnapshot;
}

interface QuarantinePlan extends ReturnType<typeof partitionRoles> {
  activeSnapshot: RoleQuarantineSnapshot | null;
  continuingCompromisedSnapshot: RoleQuarantineSnapshot | null;
  newlyPlannedRoleIds: string[];
  originalRoleIds: string[];
  plannedRoleIds: string[];
}

function planQuarantineRoles(
  activeSnapshot: RoleQuarantineSnapshot | null,
  currentRoleIds: string[],
  classifiedRoles: Awaited<ReturnType<typeof classifyMemberRoles>>
): QuarantinePlan {
  const { removableRoles, skippedRoles } = partitionRoles(classifiedRoles);
  const newlyPlannedRoleIds = removableRoles.map((role) => role.id);
  const continuingCompromisedSnapshot =
    activeSnapshot?.purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT
      ? activeSnapshot
      : null;
  const originalRoleIds = continuingCompromisedSnapshot
    ? continuingCompromisedSnapshot.original_role_ids
    : uniqueStrings([...(activeSnapshot?.original_role_ids ?? []), ...currentRoleIds]);
  const plannedRoleIds = uniqueStrings([
    ...(activeSnapshot?.planned_role_ids ?? []),
    ...newlyPlannedRoleIds,
  ]);
  return {
    activeSnapshot,
    removableRoles,
    skippedRoles,
    newlyPlannedRoleIds,
    continuingCompromisedSnapshot,
    originalRoleIds,
    plannedRoleIds,
  };
}

function buildSnapshotMetadata(
  plan: QuarantinePlan,
  request: QuarantineRequest,
  policy: ReturnType<typeof buildPolicy>
): Prisma.JsonValue {
  const { purpose, moderator } = request;
  const { continuingCompromisedSnapshot, removableRoles, activeSnapshot } = plan;
  const privilegedRoleIds = continuingCompromisedSnapshot
    ? readStringArray(
        metadataToRecord(continuingCompromisedSnapshot.metadata).privileged_role_ids_at_snapshot
      )
    : removableRoles
        .filter((role) => hasPrivilegedPermissions(role, policy.privilegedPermissions))
        .map((role) => role.id);
  const snapshotMetadata = {
    ...metadataToRecord(activeSnapshot?.metadata),
    created_by: metadataToRecord(activeSnapshot?.metadata).created_by ?? moderator?.id ?? null,
    upgraded_by:
      activeSnapshot && purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT
        ? (moderator?.id ?? null)
        : undefined,
    privileged_role_ids_at_snapshot: privilegedRoleIds,
  } as unknown as Prisma.JsonValue;
  return snapshotMetadata;
}

async function persistRecoverySnapshot(
  deps: RoleQuarantineDependencies,
  request: QuarantineRequest,
  plan: QuarantinePlan,
  mode: RoleQuarantineMode,
  snapshotMetadata: Prisma.JsonValue
): Promise<{ snapshot: RoleQuarantineSnapshot; previouslyRemovedRoleIds: string[] }> {
  const { member, purpose, verificationEvent, attemptFence } = request;
  const { activeSnapshot, newlyPlannedRoleIds, originalRoleIds, plannedRoleIds, skippedRoles } =
    plan;
  const previouslyRemovedRoleIds = activeSnapshot?.removed_role_ids ?? [];
  const recoveryRoleIds = uniqueStrings([...previouslyRemovedRoleIds, ...newlyPlannedRoleIds]);
  await attemptFence?.assertOwner();
  const snapshot = activeSnapshot
    ? await persistSnapshotUpdate(
        deps,
        activeSnapshot.id,
        {
          verificationEventId: verificationEvent.id,
          purpose,
          originalRoleIds,
          plannedRoleIds,
          removedRoleIds: recoveryRoleIds,
          skippedRoles: skippedRoles as unknown as Prisma.JsonValue,
          metadata: snapshotMetadata,
        },
        verificationEvent.id,
        attemptFence
      )
    : await persistSnapshotCreate(
        deps,
        {
          serverId: member.guild.id,
          userId: member.id,
          verificationEventId: verificationEvent.id,
          mode,
          purpose,
          originalRoleIds,
          plannedRoleIds,
          removedRoleIds: recoveryRoleIds,
          skippedRoles: skippedRoles as unknown as Prisma.JsonValue,
          metadata: snapshotMetadata,
        },
        verificationEvent.id,
        attemptFence
      );

  if (!snapshot) {
    throw new Error(`Failed to persist role quarantine snapshot for case ${verificationEvent.id}`);
  }
  return { snapshot, previouslyRemovedRoleIds };
}

async function enforceRemovalPlan(
  deps: RoleQuarantineDependencies,
  request: QuarantineRequest,
  plan: QuarantinePlan,
  mode: RoleQuarantineMode,
  policy: ReturnType<typeof buildPolicy>
): Promise<RoleQuarantineApplyResult> {
  const { member, purpose, verificationEvent, attemptFence } = request;
  const { removableRoles, skippedRoles, originalRoleIds, plannedRoleIds } = plan;
  const snapshotMetadata = buildSnapshotMetadata(plan, request, policy);
  const { snapshot, previouslyRemovedRoleIds } = await persistRecoverySnapshot(
    deps,
    request,
    plan,
    mode,
    snapshotMetadata
  );
  const removedRoleIds: string[] = [];
  const failedRemovals: RoleQuarantineRoleDetail[] = [];
  for (const role of removableRoles) {
    await attemptFence?.assertOwner();
    try {
      await member.roles.remove(role, `Drasil role quarantine for case ${verificationEvent.id}`);
      removedRoleIds.push(role.id);
    } catch (error) {
      failedRemovals.push(toRoleDetail(role, formatError(error)));
    }
  }

  const allRemovedRoleIds = uniqueStrings([...previouslyRemovedRoleIds, ...removedRoleIds]);
  const allFailedRemovals = failedRemovals;
  const partialResult: RoleQuarantineApplyResult = {
    status: 'quarantined',
    mode,
    purpose,
    snapshotId: snapshot.id,
    appliedEffects: { snapshot, removedRoleIds },
    originalRoleIds,
    plannedRoleIds,
    removedRoleIds: allRemovedRoleIds,
    skippedRoles,
    failedRemovals: allFailedRemovals,
  };
  try {
    await attemptFence?.assertOwner();
    const updatedSnapshot = await persistSnapshotUpdate(
      deps,
      snapshot.id,
      {
        purpose,
        originalRoleIds,
        plannedRoleIds,
        removedRoleIds: allRemovedRoleIds,
        failedRemovals: allFailedRemovals as unknown as Prisma.JsonValue,
        metadata: snapshotMetadata,
      },
      verificationEvent.id,
      attemptFence
    );
    if (!updatedSnapshot) {
      throw new Error(`Role quarantine snapshot ${snapshot.id} no longer exists.`);
    }
    return { ...partialResult, snapshotId: updatedSnapshot.id };
  } catch (error) {
    throw new RoleQuarantineApplyError(
      `Failed to finalize role quarantine snapshot for case ${verificationEvent.id}: ${formatError(error)}`,
      partialResult,
      error
    );
  }
}

async function applyQuarantine(
  deps: RoleQuarantineDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  moderator: User | undefined,
  purpose: RoleQuarantineSnapshotPurpose,
  attemptFence?: QuarantineAttemptFence
): Promise<RoleQuarantineApplyResult> {
  const serverConfig = await deps.configService.getServerConfig(member.guild.id);
  const settings = getRoleQuarantineSettings(serverConfig.settings);
  const mode: RoleQuarantineMode =
    purpose === RoleQuarantineSnapshotPurpose.COMPROMISED_ACCOUNT ? 'on' : settings.mode;
  const currentRoleIds = getSnapshotRoleIds(member, serverConfig.case_role_id);
  const request = { member, verificationEvent, moderator, purpose, attemptFence };
  const activeSnapshot = await loadCurrentSnapshot(deps, request);
  if (mode === 'off') {
    return emptyApplyResult('off', mode, purpose, currentRoleIds);
  }

  const policy = buildPolicy(purpose, serverConfig.settings);
  const classifiedRoles = await classifyMemberRoles(member, serverConfig.case_role_id, policy);
  const plan = planQuarantineRoles(activeSnapshot, currentRoleIds, classifiedRoles);
  const { removableRoles, originalRoleIds, plannedRoleIds, skippedRoles } = plan;
  if (
    activeSnapshot &&
    purpose === RoleQuarantineSnapshotPurpose.STANDARD_CASE &&
    removableRoles.length === 0
  ) {
    return resultFromActiveSnapshot(activeSnapshot, mode, currentRoleIds);
  }
  if (mode === 'audit_only') {
    return {
      status: 'audit_only',
      mode,
      purpose,
      snapshotId: null,
      originalRoleIds,
      plannedRoleIds,
      removedRoleIds: [],
      skippedRoles,
      failedRemovals: [],
    };
  }
  return enforceRemovalPlan(deps, request, plan, mode, policy);
}

function resultFromActiveSnapshot(
  snapshot: RoleQuarantineSnapshot,
  mode: RoleQuarantineMode,
  originalRoleIds: readonly string[]
): RoleQuarantineApplyResult {
  return {
    status: 'already_active',
    mode,
    purpose: snapshot.purpose ?? RoleQuarantineSnapshotPurpose.STANDARD_CASE,
    snapshotId: snapshot.id,
    originalRoleIds,
    plannedRoleIds: snapshot.planned_role_ids,
    removedRoleIds: snapshot.removed_role_ids,
    skippedRoles: readRoleDetails(snapshot.skipped_roles),
    failedRemovals: readRoleDetails(snapshot.failed_removals),
  };
}

function emptyApplyResult(
  status: 'off',
  mode: RoleQuarantineMode,
  purpose: RoleQuarantineSnapshotPurpose,
  originalRoleIds: readonly string[]
): RoleQuarantineApplyResult {
  return {
    status,
    mode,
    purpose,
    snapshotId: null,
    originalRoleIds,
    plannedRoleIds: [],
    removedRoleIds: [],
    skippedRoles: [],
    failedRemovals: [],
  };
}
