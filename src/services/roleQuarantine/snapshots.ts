import { metadataToRecord } from '../../utils/metadataRecord';
import { IRoleQuarantineSnapshotRepository } from '../../repositories/RoleQuarantineSnapshotRepository';
import { RoleQuarantineRoleDetail, RoleQuarantineSnapshot } from '../../repositories/types';
import type { RoleQuarantineDependencies } from './dependencies';
import type { QuarantineAttemptFence, ActiveCaseRoleUpdateMetadata } from './contracts';

export async function persistSnapshotCreate(
  deps: RoleQuarantineDependencies,
  data: Parameters<IRoleQuarantineSnapshotRepository['create']>[0],
  verificationEventId: string,
  attemptFence?: QuarantineAttemptFence
): Promise<RoleQuarantineSnapshot | null> {
  return attemptFence
    ? deps.snapshotRepository.createForQuarantineAttempt(
        data,
        verificationEventId,
        attemptFence.attemptId
      )
    : deps.snapshotRepository.create(data);
}

export async function persistSnapshotUpdate(
  deps: RoleQuarantineDependencies,
  id: string,
  data: Parameters<IRoleQuarantineSnapshotRepository['update']>[1],
  verificationEventId: string,
  attemptFence?: QuarantineAttemptFence
): Promise<RoleQuarantineSnapshot | null> {
  return attemptFence
    ? deps.snapshotRepository.updateForQuarantineAttempt(
        id,
        data,
        verificationEventId,
        attemptFence.attemptId
      )
    : deps.snapshotRepository.update(id, data);
}

export function appendMetadataEntry(
  metadata: unknown,
  key: string,
  entry: ActiveCaseRoleUpdateMetadata
): Record<string, unknown> {
  const record = metadataToRecord(metadata);
  const existing = record[key];
  const entries = Array.isArray(existing) ? existing : [];
  return {
    ...record,
    [key]: [...entries, entry],
  };
}

export function readRoleDetails(value: unknown): RoleQuarantineRoleDetail[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((item): item is RoleQuarantineRoleDetail => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return false;
    }

    const detail = item as Record<string, unknown>;
    return typeof detail.role_id === 'string' && typeof detail.reason === 'string';
  });
}

export function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

export function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

export function formatError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  return String(error || 'Unknown error');
}
