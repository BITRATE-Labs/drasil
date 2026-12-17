import type { IRoleQuarantineSnapshotRepository } from '../../repositories/RoleQuarantineSnapshotRepository';
import {
  RoleQuarantineSnapshot,
  RoleQuarantineSnapshotCreate,
  RoleQuarantineSnapshotPurpose,
  RoleQuarantineSnapshotStatus,
  RoleQuarantineSnapshotUpdate,
} from '../../repositories/types';
import { toTimestamp } from './eventTimestamp';

export class InMemoryRoleQuarantineSnapshotRepository implements IRoleQuarantineSnapshotRepository {
  async appendRestrictionRepairRoles(): Promise<RoleQuarantineSnapshot | null> {
    throw new Error('Repair ownership requires the real database fixture.');
  }
  async recordRestrictionRepairOutcome(): Promise<RoleQuarantineSnapshot | null> {
    throw new Error('Repair ownership requires the real database fixture.');
  }
  private snapshots: RoleQuarantineSnapshot[] = [];
  private idCounter = 0;

  private nextId(): string {
    this.idCounter += 1;
    return `role-quarantine-${this.idCounter}`;
  }

  async create(data: RoleQuarantineSnapshotCreate): Promise<RoleQuarantineSnapshot> {
    const now = new Date();
    const snapshot: RoleQuarantineSnapshot = {
      id: this.nextId(),
      server_id: data.serverId,
      user_id: data.userId,
      verification_event_id: data.verificationEventId ?? null,
      status: RoleQuarantineSnapshotStatus.ACTIVE,
      mode: data.mode,
      purpose: data.purpose ?? RoleQuarantineSnapshotPurpose.STANDARD_CASE,
      original_role_ids: [...data.originalRoleIds],
      planned_role_ids: [...data.plannedRoleIds],
      removed_role_ids: [...(data.removedRoleIds ?? [])],
      restored_role_ids: [...(data.restoredRoleIds ?? [])],
      skipped_roles: data.skippedRoles ?? [],
      failed_removals: data.failedRemovals ?? [],
      failed_restores: data.failedRestores ?? [],
      created_at: now,
      updated_at: now,
      restored_at: null,
      restored_by: null,
      metadata: data.metadata ?? {},
    };
    this.snapshots.push(snapshot);
    return this.clone(snapshot);
  }

  async createForQuarantineAttempt(
    data: RoleQuarantineSnapshotCreate,
    verificationEventId: string,
    attemptId: string
  ): Promise<RoleQuarantineSnapshot | null> {
    void verificationEventId;
    void attemptId;
    return this.create(data);
  }

  async findActiveByServerAndUser(
    serverId: string,
    userId: string
  ): Promise<RoleQuarantineSnapshot | null> {
    const snapshots = this.snapshots
      .filter(
        (item) =>
          item.server_id === serverId &&
          item.user_id === userId &&
          item.status === RoleQuarantineSnapshotStatus.ACTIVE
      )
      .sort((a, b) => toTimestamp(b.created_at) - toTimestamp(a.created_at));
    if (snapshots.length === 0) {
      return null;
    }

    return this.clone(snapshots[0]);
  }

  async findActiveCompletedForRestoration(): Promise<RoleQuarantineSnapshot[]> {
    return [];
  }

  async update(
    id: string,
    data: RoleQuarantineSnapshotUpdate
  ): Promise<RoleQuarantineSnapshot | null> {
    const index = this.snapshots.findIndex((snapshot) => snapshot.id === id);
    if (index === -1) {
      return null;
    }

    const existing = this.snapshots[index];
    const updated: RoleQuarantineSnapshot = {
      ...existing,
      verification_event_id:
        data.verificationEventId === undefined
          ? existing.verification_event_id
          : data.verificationEventId,
      status: data.status ?? existing.status,
      purpose: data.purpose ?? existing.purpose,
      original_role_ids: data.originalRoleIds
        ? [...data.originalRoleIds]
        : existing.original_role_ids,
      planned_role_ids: data.plannedRoleIds ? [...data.plannedRoleIds] : existing.planned_role_ids,
      removed_role_ids: data.removedRoleIds ? [...data.removedRoleIds] : existing.removed_role_ids,
      restored_role_ids: data.restoredRoleIds
        ? [...data.restoredRoleIds]
        : existing.restored_role_ids,
      skipped_roles: data.skippedRoles === undefined ? existing.skipped_roles : data.skippedRoles,
      failed_removals:
        data.failedRemovals === undefined ? existing.failed_removals : data.failedRemovals,
      failed_restores:
        data.failedRestores === undefined ? existing.failed_restores : data.failedRestores,
      restored_at: data.restoredAt === undefined ? existing.restored_at : data.restoredAt,
      restored_by: data.restoredBy === undefined ? existing.restored_by : data.restoredBy,
      metadata: data.metadata === undefined ? existing.metadata : data.metadata,
      updated_at: new Date(),
    };
    this.snapshots[index] = updated;
    return this.clone(updated);
  }

  async updateForQuarantineAttempt(
    id: string,
    data: RoleQuarantineSnapshotUpdate,
    verificationEventId: string,
    attemptId: string
  ): Promise<RoleQuarantineSnapshot | null> {
    void verificationEventId;
    void attemptId;
    return this.update(id, data);
  }

  private clone(snapshot: RoleQuarantineSnapshot): RoleQuarantineSnapshot {
    return {
      ...snapshot,
      original_role_ids: [...snapshot.original_role_ids],
      planned_role_ids: [...snapshot.planned_role_ids],
      removed_role_ids: [...snapshot.removed_role_ids],
      restored_role_ids: [...snapshot.restored_role_ids],
    };
  }
}
