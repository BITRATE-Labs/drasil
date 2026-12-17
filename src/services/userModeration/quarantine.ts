import { metadataToRecord } from '../../utils/metadataRecord';
import { GuildMember, User } from 'discord.js';
import { VerificationEvent } from '../../repositories/types';
import {
  RoleQuarantineApplyResult,
  RoleQuarantineAppliedEffects,
  RoleQuarantineApplyError,
  RoleRestorationFence,
  RoleQuarantineRestoreResult,
} from '../RoleQuarantineService';
import { appendVerificationActionFailure } from '../../utils/verificationActionFailures';

import type { UserModerationDependencies } from './dependencies';
import { formatError } from './outcomes';

function buildRoleQuarantineApplyMetadata(
  result: RoleQuarantineApplyResult
): Record<string, unknown> | null {
  if (result.status === 'off') {
    return null;
  }

  return {
    status: result.status,
    mode: result.mode,
    snapshot_id: result.snapshotId,
    original_role_count: result.originalRoleIds.length,
    planned_role_count: result.plannedRoleIds.length,
    removed_role_count: result.removedRoleIds.length,
    skipped_role_count: result.skippedRoles.length,
    failed_removal_count: result.failedRemovals.length,
    removed_role_ids: result.removedRoleIds,
    skipped_roles: result.skippedRoles,
    failed_removals: result.failedRemovals,
    at: new Date().toISOString(),
  };
}

function buildRoleQuarantineRestoreMetadata(
  result: RoleQuarantineRestoreResult
): Record<string, unknown> | null {
  if (result.status === 'no_active_snapshot') {
    return null;
  }

  return {
    status: result.status,
    snapshot_id: result.snapshotId,
    attempted_role_count: result.attemptedRoleIds.length,
    restored_role_count: result.restoredRoleIds.length,
    skipped_role_count: result.skippedRoles.length,
    failed_restore_count: result.failedRestores.length,
    restored_role_ids: result.restoredRoleIds,
    skipped_roles: result.skippedRoles,
    failed_restores: result.failedRestores,
    at: new Date().toISOString(),
  };
}

function withRoleQuarantineMetadata(
  metadata: VerificationEvent['metadata'],
  phase: 'restriction' | 'restore',
  details: Record<string, unknown>
): VerificationEvent['metadata'] {
  const record = metadataToRecord(metadata);
  const existing = record.role_quarantine;
  const existingRecord =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};

  return {
    ...record,
    role_quarantine: {
      ...existingRecord,
      [phase]: details,
    },
  } as VerificationEvent['metadata'];
}

async function updateRoleQuarantineMetadata(
  deps: UserModerationDependencies,
  verificationEvent: VerificationEvent,
  phase: 'restriction' | 'restore',
  details: Record<string, unknown>
): Promise<VerificationEvent> {
  const metadata = withRoleQuarantineMetadata(verificationEvent.metadata, phase, details);
  const fallbackEvent = {
    ...verificationEvent,
    metadata,
  };

  try {
    return (
      (await deps.verificationEventRepository.patchMetadata(verificationEvent.id, {
        role_quarantine: metadataToRecord(metadata).role_quarantine,
      })) ?? fallbackEvent
    );
  } catch (error) {
    console.warn(
      `Failed to record role quarantine metadata for verification event ${verificationEvent.id}:`,
      error
    );
    return fallbackEvent;
  }
}

async function recordRoleQuarantineFailure(
  deps: UserModerationDependencies,
  verificationEvent: VerificationEvent,
  error: unknown
): Promise<VerificationEvent> {
  const metadata = appendVerificationActionFailure(verificationEvent.metadata, {
    action: 'role_quarantine',
    message: formatError(error),
    at: new Date().toISOString(),
  });
  const fallbackEvent = {
    ...verificationEvent,
    metadata: metadata as VerificationEvent['metadata'],
  };

  try {
    return (
      (await deps.verificationEventRepository.patchMetadata(verificationEvent.id, {
        action_failures: metadata.action_failures ?? [],
      })) ?? fallbackEvent
    );
  } catch (recordError) {
    console.warn(
      `Failed to record role quarantine failure for verification event ${verificationEvent.id}:`,
      recordError
    );
    return fallbackEvent;
  }
}

export async function tryApplyRoleQuarantine(
  deps: UserModerationDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  moderator?: User
): Promise<{
  verificationEvent: VerificationEvent;
  metadata: Record<string, unknown> | null;
  appliedEffects?: RoleQuarantineAppliedEffects;
}> {
  if (!deps.roleQuarantineService) {
    return { verificationEvent, metadata: null };
  }

  try {
    const result = await deps.roleQuarantineService.quarantineMember(
      member,
      verificationEvent,
      moderator
    );
    const metadata = buildRoleQuarantineApplyMetadata(result);
    if (!metadata) {
      return { verificationEvent, metadata: null };
    }

    return {
      verificationEvent: await updateRoleQuarantineMetadata(
        deps,
        verificationEvent,
        'restriction',
        metadata
      ),
      metadata,
      appliedEffects: result.appliedEffects,
    };
  } catch (error) {
    console.error(
      `Failed to quarantine roles for ${member.user.tag}; continuing case-role application:`,
      error
    );
    return {
      verificationEvent: await recordRoleQuarantineFailure(deps, verificationEvent, error),
      appliedEffects:
        error instanceof RoleQuarantineApplyError ? error.result.appliedEffects : undefined,
      metadata: {
        status: 'failed',
        message: formatError(error),
        at: new Date().toISOString(),
      },
    };
  }
}

export async function tryRestoreRoleQuarantine(
  deps: UserModerationDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent | null,
  moderator?: User,
  fence?: RoleRestorationFence,
  appliedEffects?: RoleQuarantineAppliedEffects
): Promise<{
  verificationEvent: VerificationEvent | null;
  metadata: Record<string, unknown> | null;
}> {
  if (!deps.roleQuarantineService) {
    return { verificationEvent, metadata: null };
  }

  try {
    const result = appliedEffects
      ? await deps.roleQuarantineService.restoreMemberRoles(
          member,
          moderator,
          fence,
          appliedEffects
        )
      : fence
        ? await deps.roleQuarantineService.restoreMemberRoles(member, moderator, fence)
        : await deps.roleQuarantineService.restoreMemberRoles(member, moderator);
    const metadata = buildRoleQuarantineRestoreMetadata(result);
    if (!metadata || !verificationEvent) {
      return { verificationEvent, metadata };
    }

    return {
      verificationEvent: await updateRoleQuarantineMetadata(
        deps,
        verificationEvent,
        'restore',
        metadata
      ),
      metadata,
    };
  } catch (error) {
    console.error(`Failed to restore quarantined roles for ${member.user.tag}; continuing:`, error);
    if (!verificationEvent) {
      return {
        verificationEvent,
        metadata: {
          status: 'failed',
          message: formatError(error),
          at: new Date().toISOString(),
        },
      };
    }

    return {
      verificationEvent: await recordRoleQuarantineFailure(deps, verificationEvent, error),
      metadata: {
        status: 'failed',
        message: formatError(error),
        at: new Date().toISOString(),
      },
    };
  }
}

export async function reapplyRoleQuarantineForPendingCase(
  deps: UserModerationDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  actorId: string
): Promise<void> {
  if (!deps.roleQuarantineService) {
    return;
  }

  const result = await deps.roleQuarantineService.quarantineMember(member, verificationEvent, {
    id: actorId,
  } as User);
  if (result.failedRemovals.length > 0) {
    throw new Error(
      `Failed to restore containment after CAPTCHA resolution raced with case ${verificationEvent.id}`
    );
  }
}

export async function tryAbandonRoleQuarantine(
  deps: UserModerationDependencies,
  guildId: string,
  userId: string,
  reason: string,
  actorId?: string | null
): Promise<void> {
  if (!deps.roleQuarantineService) {
    return;
  }

  try {
    await deps.roleQuarantineService.abandonActiveSnapshot(guildId, userId, reason, actorId);
  } catch (error) {
    console.warn(`Failed to abandon role quarantine snapshot for ${userId}:`, error);
  }
}

export function shouldRollbackRoleQuarantine(metadata: Record<string, unknown> | null): boolean {
  return (
    metadata !== null &&
    metadata.status === 'quarantined' &&
    typeof metadata.snapshot_id === 'string'
  );
}
