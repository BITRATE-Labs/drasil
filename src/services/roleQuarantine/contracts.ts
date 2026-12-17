import { GuildMember, PartialGuildMember, Role, User } from 'discord.js';
import {
  RoleQuarantineRoleDetail,
  RoleQuarantineSnapshot,
  RoleQuarantineSnapshotPurpose,
  VerificationEvent,
} from '../../repositories/types';
import { RoleQuarantineMode } from '../../utils/roleQuarantineSettings';

export type RoleQuarantineApplyStatus = 'off' | 'audit_only' | 'already_active' | 'quarantined';

export type RoleQuarantineRestoreStatus =
  | 'no_active_snapshot'
  | 'abandoned_membership_changed'
  | 'held_pending_case'
  | 'partially_restored'
  | 'restored';

export type RoleQuarantineAbandonStatus = 'no_active_snapshot' | 'abandoned';

export type RoleQuarantineActiveCaseUpdateStatus =
  'off' | 'audit_only' | 'no_new_roles' | 'enforced';

export interface RoleQuarantineAppliedEffects {
  readonly snapshot: RoleQuarantineSnapshot;
  readonly removedRoleIds: readonly string[];
}

export interface RoleQuarantineApplyResult {
  readonly appliedEffects?: RoleQuarantineAppliedEffects;
  readonly status: RoleQuarantineApplyStatus;
  readonly mode: RoleQuarantineMode;
  readonly purpose: RoleQuarantineSnapshotPurpose;
  readonly snapshotId: string | null;
  readonly originalRoleIds: readonly string[];
  readonly plannedRoleIds: readonly string[];
  readonly removedRoleIds: readonly string[];
  readonly skippedRoles: readonly RoleQuarantineRoleDetail[];
  readonly failedRemovals: readonly RoleQuarantineRoleDetail[];
}

export interface QuarantineAttemptFence {
  readonly attemptId: string;
  assertOwner(): Promise<void>;
}

export interface RestrictionRepairFence {
  readonly requestId: string;
  readonly attemptToken: string;
  readonly caseRevision: number;
  readonly joinedAt: string;
  assertOwner(): Promise<void>;
}

export interface RoleRestorationFence {
  canRestoreRole(): Promise<boolean>;
}

export class RoleQuarantineApplyError extends Error {
  public constructor(
    message: string,
    public readonly result: RoleQuarantineApplyResult,
    public readonly originalError?: unknown
  ) {
    super(message);
    this.name = 'RoleQuarantineApplyError';
  }
}

export interface RoleQuarantinePreviewResult {
  readonly purpose: RoleQuarantineSnapshotPurpose;
  readonly originalRoleIds: readonly string[];
  readonly plannedRoleIds: readonly string[];
  readonly skippedRoles: readonly RoleQuarantineRoleDetail[];
  readonly privilegedRoleIds: readonly string[];
}

export interface RoleQuarantineRestoreResult {
  readonly status: RoleQuarantineRestoreStatus;
  readonly snapshotId: string | null;
  readonly attemptedRoleIds: readonly string[];
  readonly restoredRoleIds: readonly string[];
  readonly skippedRoles: readonly RoleQuarantineRoleDetail[];
  readonly failedRestores: readonly RoleQuarantineRoleDetail[];
}

export interface RoleQuarantineAbandonResult {
  readonly status: RoleQuarantineAbandonStatus;
  readonly snapshotId: string | null;
}

export interface RoleQuarantineActiveCaseUpdateResult {
  readonly status: RoleQuarantineActiveCaseUpdateStatus;
  readonly mode: RoleQuarantineMode;
  readonly snapshotId: string | null;
  readonly addedRoleIds: readonly string[];
  readonly plannedRoleIds: readonly string[];
  readonly removedRoleIds: readonly string[];
  readonly skippedRoles: readonly RoleQuarantineRoleDetail[];
  readonly failedRemovals: readonly RoleQuarantineRoleDetail[];
  readonly containmentRegressed?: boolean;
}

export interface ActiveCaseRoleUpdateMetadata {
  readonly at: string;
  readonly verification_event_id: string;
  readonly mode: RoleQuarantineMode;
  readonly added_role_ids: readonly string[];
  readonly planned_role_ids: readonly string[];
  readonly removed_role_ids: readonly string[];
  readonly skipped_roles: readonly RoleQuarantineRoleDetail[];
  readonly failed_removals: readonly RoleQuarantineRoleDetail[];
  readonly case_role_removed?: boolean;
  readonly case_role_restored?: boolean;
  readonly case_role_restore_error?: string | null;
}

export interface IRoleQuarantineService {
  previewCompromisedAccount(member: GuildMember): Promise<RoleQuarantinePreviewResult>;
  quarantineCompromisedAccount(
    member: GuildMember,
    verificationEvent: VerificationEvent,
    moderator: User,
    attemptFence: QuarantineAttemptFence
  ): Promise<RoleQuarantineApplyResult>;
  quarantineMember(
    member: GuildMember,
    verificationEvent: VerificationEvent,
    moderator?: User
  ): Promise<RoleQuarantineApplyResult>;
  repairCaseRoles(
    member: GuildMember,
    caseRecord: VerificationEvent,
    roleIds: readonly string[],
    actor: User,
    fence: RestrictionRepairFence
  ): Promise<RoleQuarantineApplyResult>;
  enforceActiveCaseRoleUpdate(
    oldMember: GuildMember | PartialGuildMember,
    newMember: GuildMember,
    verificationEvent: VerificationEvent
  ): Promise<RoleQuarantineActiveCaseUpdateResult>;
  restoreMemberRoles(
    member: GuildMember,
    moderator?: User,
    fence?: RoleRestorationFence,
    appliedEffects?: RoleQuarantineAppliedEffects
  ): Promise<RoleQuarantineRestoreResult>;
  abandonActiveSnapshot(
    serverId: string,
    userId: string,
    reason: string,
    actorId?: string | null
  ): Promise<RoleQuarantineAbandonResult>;
}

export interface ClassifiedRole {
  readonly role: Role;
  readonly skipReason?: string;
}

export interface QuarantinePolicy {
  readonly purpose: RoleQuarantineSnapshotPurpose;
  readonly exemptRoleIds: ReadonlySet<string>;
  readonly privilegedPermissions: readonly bigint[];
}
