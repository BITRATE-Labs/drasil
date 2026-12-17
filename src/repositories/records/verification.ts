import { Prisma } from '../../db/prisma';
import type { CaptchaChallenge } from './captcha';
import type { AdminAction } from './moderation';

export enum VerificationStatus {
  PENDING = 'pending',
  VERIFIED = 'verified',
  BANNED = 'banned',
  KICKED = 'kicked',
  CLOSED_NO_ACTION = 'closed_no_action',
}

export enum CaseKind {
  STANDARD = 'standard',
  COMPROMISED_ACCOUNT = 'compromised_account',
}

export enum CaseAttentionState {
  REVIEW_REQUIRED = 'review_required',
  PARKED = 'parked',
}

export enum CaseContainmentStatus {
  NOT_APPLICABLE = 'not_applicable',
  IN_PROGRESS = 'in_progress',
  CONTAINED = 'contained',
  INCOMPLETE = 'incomplete',
}

export enum RoleQuarantineSnapshotStatus {
  ACTIVE = 'active',
  RESTORED = 'restored',
  ABANDONED = 'abandoned',
}

export enum RoleQuarantineSnapshotPurpose {
  STANDARD_CASE = 'standard_case',
  COMPROMISED_ACCOUNT = 'compromised_account',
}

export interface RoleQuarantineRoleDetail {
  role_id: string;
  role_name?: string;
  reason: string;
}

export interface RoleQuarantineSnapshot {
  id: string;
  server_id: string;
  user_id: string;
  verification_event_id: string | null;
  status: RoleQuarantineSnapshotStatus;
  mode: string;
  purpose?: RoleQuarantineSnapshotPurpose;
  original_role_ids: string[];
  planned_role_ids: string[];
  removed_role_ids: string[];
  restored_role_ids: string[];
  skipped_roles: Prisma.JsonValue | null;
  failed_removals: Prisma.JsonValue | null;
  failed_restores: Prisma.JsonValue | null;
  created_at: Date | null;
  updated_at: Date | null;
  restored_at: Date | null;
  restored_by: string | null;
  metadata: Prisma.JsonValue | null;
}

export interface RoleQuarantineSnapshotCreate {
  serverId: string;
  userId: string;
  verificationEventId?: string | null;
  mode: string;
  purpose?: RoleQuarantineSnapshotPurpose;
  originalRoleIds: string[];
  plannedRoleIds: string[];
  removedRoleIds?: string[];
  restoredRoleIds?: string[];
  skippedRoles?: Prisma.JsonValue | null;
  failedRemovals?: Prisma.JsonValue | null;
  failedRestores?: Prisma.JsonValue | null;
  metadata?: Prisma.JsonValue | null;
}

export interface RoleQuarantineSnapshotUpdate {
  /** Compare the completed restoration workset under the snapshot row lock. */
  expectedRestorationRoleIds?: readonly string[];
  verificationEventId?: string | null;
  status?: RoleQuarantineSnapshotStatus;
  purpose?: RoleQuarantineSnapshotPurpose;
  originalRoleIds?: string[];
  plannedRoleIds?: string[];
  removedRoleIds?: string[];
  restoredRoleIds?: string[];
  skippedRoles?: Prisma.JsonValue | null;
  failedRemovals?: Prisma.JsonValue | null;
  failedRestores?: Prisma.JsonValue | null;
  restoredAt?: Date | null;
  restoredBy?: string | null;
  metadata?: Prisma.JsonValue | null;
}

export interface VerificationEvent {
  /** The current delivery state is projected only for staff review snapshots. */
  captcha_challenges?: Pick<
    CaptchaChallenge,
    | 'id'
    | 'generation'
    | 'status'
    | 'request_source'
    | 'pass_effect'
    | 'delivered_at'
    | 'delivery_error_code'
  > | null;
  id: string;
  server_id: string;
  user_id: string;
  detection_event_id: string | null;
  thread_id: string | null;
  private_evidence_thread_id: string | null;
  notification_channel_id: string | null;
  notification_message_id: string | null;
  status: VerificationStatus;
  case_revision: number;
  case_kind?: CaseKind;
  attention_state?: CaseAttentionState;
  containment_status?: CaseContainmentStatus;
  quarantine_attempt_id?: string | null;
  quarantine_lease_renewed_at?: Date | null;
  quarantine_case_role_id?: string | null;
  parked_at?: Date | null;
  parked_by?: string | null;
  review_after?: Date | null;
  created_at: Date; // Use Date type
  updated_at: Date; // Use Date type
  resolved_at: Date | null; // Use Date type
  resolved_by: string | null;
  notes: string | null;
  metadata: Prisma.JsonValue | null; // Align with Prisma JSON type
}

export interface VerificationEventWithActions extends VerificationEvent {
  actions: AdminAction[];
}
