import { Prisma } from '../../db/prisma';
import type { VerificationStatus } from './verification';

export enum AdminActionType {
  VERIFY = 'verify',
  REJECT = 'reject',
  BAN = 'ban',
  KICK = 'kick',
  CLOSE_NO_ACTION = 'close_no_action',
  REOPEN = 'reopen',
  CREATE_THREAD = 'create_thread',
  OPEN_CASE = 'open_case',
  RESTRICT = 'restrict',
  LIFT_RESTRICTION = 'lift_restriction',
  DISMISS = 'dismiss',
  FALSE_POSITIVE = 'false_positive',
  UNDO_OBSERVED_ACTION = 'undo_observed_action',
  ROLE_GATE_CLEANUP = 'role_gate_cleanup',
  QUARANTINE_COMPROMISED_ACCOUNT = 'quarantine_compromised_account',
}

export enum ModerationOutcomeSource {
  DRASIL = 'drasil',
  NATIVE_DISCORD = 'native_discord',
  EXTERNAL_BOT = 'external_bot',
  UNKNOWN_EXTERNAL = 'unknown_external',
  MIGRATION_OR_SYNC = 'migration_or_sync',
}

export enum ModerationOutcomeType {
  RESTRICTED = 'restricted',
  VERIFIED = 'verified',
  BANNED = 'banned',
  KICKED = 'kicked',
  CLOSED_NO_ACTION = 'closed_no_action',
  MEMBER_LEFT = 'member_left',
  ACCOUNT_QUARANTINED = 'account_quarantined',
}

export enum ModerationQueueItemType {
  CASE_MIRROR = 'case_mirror',
  OBSERVED_ALERT_MIRROR = 'observed_alert_mirror',
  SUPPORT_THREAD_ATTENTION = 'support_thread_attention',
  QUARANTINE_BREACH_ATTENTION = 'quarantine_breach_attention',
  REPORT_THREAD_ATTENTION = 'report_thread_attention',
  PENDING_SCREENING_MEMBER = 'pending_screening_member',
}

export enum ModerationActionRequestType {
  AUDIT_INTEGRITY = 'audit_integrity',
  UPDATE_SETTINGS = 'update_settings',
  UPDATE_HEURISTICS = 'update_heuristics',
  RESET_HEURISTICS = 'reset_heuristics',
  LOCKDOWN_ALLOW_ADD = 'lockdown_allow_add',
  LOCKDOWN_ALLOW_REMOVE = 'lockdown_allow_remove',
  DISABLE_LOCKDOWN = 'disable_lockdown',
  CLEAR_REPORT_INSTRUCTIONS = 'clear_report_instructions',
  BAN_USER = 'ban_user',
  KICK_USER = 'kick_user',
  OPEN_CASE_FROM_OBSERVED_DETECTION = 'open_case_from_observed_detection',
  OPEN_ADMIN_CASE = 'open_admin_case',
  MANUAL_FLAG_USER = 'manual_flag_user',
  SUBMIT_MESSAGE_REPORT = 'submit_message_report',
  CONFIRM_INTAKE_CANDIDATE = 'confirm_intake_candidate',
  REJECT_INTAKE_CANDIDATES = 'reject_intake_candidates',
  PREPARE_REPORT_BAN_REVIEW = 'prepare_report_ban_review',
  REVIEW_UNCERTAIN_REPORT_BAN = 'review_uncertain_report_ban',
  SUBMIT_USER_REPORT = 'submit_user_report',
  START_REPORT_INTAKE = 'start_report_intake',
  CLOSE_REPORT_INTAKE = 'close_report_intake',
  DISMISS_OBSERVED_DETECTION = 'dismiss_observed_detection',
  MARK_OBSERVED_DETECTION_FALSE_POSITIVE = 'mark_observed_detection_false_positive',
  UNDO_OBSERVED_DETECTION_ACTION = 'undo_observed_detection_action',
  KICK_OBSERVED_DETECTION = 'kick_observed_detection',
  BAN_OBSERVED_DETECTION = 'ban_observed_detection',
  IGNORE_DETECTION_ACCOUNTING = 'ignore_detection_accounting',
  RESTORE_DETECTION_ACCOUNTING = 'restore_detection_accounting',
  VERIFY_CASE_USER = 'verify_case_user',
  PREVIEW_ACCOUNT_QUARANTINE = 'preview_account_quarantine',
  QUARANTINE_COMPROMISED_ACCOUNT = 'quarantine_compromised_account',
  CLOSE_CASE_NO_ACTION = 'close_case_no_action',
  KICK_CASE_USER = 'kick_case_user',
  BAN_CASE_USER = 'ban_case_user',
  BAN_CASE_USER_BY_ID = 'ban_case_user_by_id',
  REPAIR_ACTIVE_CASE = 'repair_active_case',
  REOPEN_CASE = 'reopen_case',
  REFRESH_CASE_NOTIFICATION = 'refresh_case_notification',
  SYNC_MODERATION_QUEUE = 'sync_moderation_queue',
  CLEAR_MODERATION_QUEUE = 'clear_moderation_queue',
  CLOSE_RESOLVED_CASE_THREADS = 'close_resolved_case_threads',
  AUDIT_CASE_ROLE_LOCKDOWN = 'audit_case_role_lockdown',
  APPLY_CASE_ROLE_LOCKDOWN = 'apply_case_role_lockdown',
  INTAKE_ROLE_MEMBERS = 'intake_role_members',
  SYNC_EXISTING_BAN = 'sync_existing_ban',
  COMPLETE_SETUP_VERIFICATION = 'complete_setup_verification',
  UPSERT_REPORT_INSTRUCTIONS = 'upsert_report_instructions',
  PREVIEW_CASE_MESSAGE_DELETION = 'preview_case_message_deletion',
  EXECUTE_CASE_MESSAGE_DELETION = 'execute_case_message_deletion',
  BAN_CASE_USER_WITH_MESSAGE_CLEANUP = 'ban_case_user_with_message_cleanup',
  REQUEST_CAPTCHA_CHALLENGE = 'request_captcha_challenge',
  RETRY_CAPTCHA_CHALLENGE = 'retry_captcha_challenge',
  BYPASS_CAPTCHA_CHALLENGE = 'bypass_captcha_challenge',
  APPLY_CAPTCHA_PASS = 'apply_captcha_pass',
  NOTIFY_CAPTCHA_ATTENTION = 'notify_captcha_attention',
}

export enum ModerationActionRequestStatus {
  QUEUED = 'queued',
  PROCESSING = 'processing',
  COMPLETED = 'completed',
  FAILED = 'failed',
}

export interface AdminAction {
  id: string;
  server_id: string | null;
  user_id: string | null;
  admin_id: string;
  verification_event_id: string | null;
  detection_event_id: string | null;
  action_type: AdminActionType;
  action_at: Date; // Use Date type
  previous_status: VerificationStatus | null;
  new_status: VerificationStatus | null;
  notes: string | null;
  metadata: Prisma.JsonValue | null; // Align with Prisma JSON type
}

export interface ModerationOutcome {
  id: string;
  server_id: string;
  user_id: string;
  detection_event_id: string | null;
  verification_event_id: string | null;
  outcome_type: ModerationOutcomeType;
  source: ModerationOutcomeSource;
  actor_id: string | null;
  reason: string | null;
  occurred_at: Date | null;
  created_at: Date | null;
  metadata: Prisma.JsonValue | null;
}

export interface ModerationQueueItem {
  attention_cleanup_pending?: boolean;
  id: string;
  server_id: string;
  user_id: string;
  item_type: ModerationQueueItemType;
  verification_event_id: string | null;
  detection_event_id: string | null;
  report_intake_id: string | null;
  source_thread_id: string | null;
  queue_channel_id: string | null;
  queue_message_id: string | null;
  last_source_message_id: string | null;
  last_notified_at: Date | null;
  created_at: Date | null;
  updated_at: Date | null;
  metadata: Prisma.JsonValue | null;
}

export interface ModerationQueueItemUpsert {
  serverId: string;
  userId: string;
  itemType: ModerationQueueItemType;
  verificationEventId?: string | null;
  detectionEventId?: string | null;
  reportIntakeId?: string | null;
  sourceThreadId?: string | null;
  queueChannelId?: string | null;
  queueMessageId?: string | null;
  lastSourceMessageId?: string | null;
  lastNotifiedAt?: Date | null;
  metadata?: Prisma.JsonValue | null;
}

export interface ModerationActionRequest {
  id: string;
  server_id: string;
  action_type: ModerationActionRequestType;
  status: ModerationActionRequestStatus;
  actor_id: string;
  actor_surface: string;
  target_user_id: string | null;
  detection_event_id: string | null;
  report_intake_id: string | null;
  verification_event_id: string | null;
  message_deletion_job_id: string | null;
  idempotency_key: string;
  requested_at: Date | null;
  updated_at: Date | null;
  started_at: Date | null;
  completed_at: Date | null;
  failed_at: Date | null;
  attempts: number;
  last_error: string | null;
  metadata: Prisma.JsonValue | null;
  result: Prisma.JsonValue | null;
}

export interface ModerationActionRequestCreate {
  serverId: string;
  actionType: ModerationActionRequestType;
  actorId: string;
  actorSurface: string;
  targetUserId?: string | null;
  detectionEventId?: string | null;
  reportIntakeId?: string | null;
  verificationEventId?: string | null;
  messageDeletionJobId?: string | null;
  idempotencyKey: string;
  metadata?: Prisma.JsonValue | null;
}

export interface AdminActionCreate extends Omit<
  AdminAction,
  'id' | 'action_at' | 'metadata' | 'detection_event_id'
> {
  // Omit fields handled automatically or differently on create
  detection_event_id?: string | null; // Add optional field
  metadata?: Prisma.JsonValue | null; // Allow metadata on create
}

export interface ModerationOutcomeCreate extends Omit<
  ModerationOutcome,
  'id' | 'created_at' | 'metadata' | 'occurred_at'
> {
  occurred_at?: Date | null;
  metadata?: Prisma.JsonValue | null;
}
