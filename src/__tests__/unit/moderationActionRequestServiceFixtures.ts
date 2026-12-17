import {
  MessageDeletionBanStatus,
  MessageDeletionCaseFinalizationStatus,
  MessageDeletionCoverage,
  MessageDeletionJobMode,
  MessageDeletionJobStatus,
  MessageDeletionScope,
  ModerationActionRequest,
  ModerationActionRequestStatus,
  ModerationActionRequestType,
  type MessageDeletionJobWithItems,
} from '../../repositories/types';
import { buildAccountQuarantinePreviewFingerprint } from '../../utils/accountQuarantinePreview';

export const baseRequest: ModerationActionRequest = {
  id: 'request-1',
  server_id: 'guild-1',
  action_type: ModerationActionRequestType.OPEN_CASE_FROM_OBSERVED_DETECTION,
  status: ModerationActionRequestStatus.PROCESSING,
  actor_id: 'moderator-1',
  actor_surface: 'web',
  target_user_id: 'user-1',
  detection_event_id: 'det-1',
  report_intake_id: 'report-1',
  verification_event_id: null,
  message_deletion_job_id: null,
  idempotency_key: 'web:report-open-case:guild-1:report-1:det-1',
  requested_at: new Date('2026-07-08T18:00:00.000Z'),
  updated_at: new Date('2026-07-08T18:00:00.000Z'),
  started_at: null,
  completed_at: null,
  failed_at: null,
  attempts: 1,
  last_error: null,
  metadata: {},
  result: {},
};

export const messageCleanupJob: MessageDeletionJobWithItems = {
  id: 'cleanup-job-1',
  server_id: 'guild-1',
  user_id: 'user-1',
  verification_event_id: 'ver-1',
  requested_by: 'moderator-1',
  actor_surface: 'web',
  mode: MessageDeletionJobMode.DELETE_ONLY,
  ban_status: MessageDeletionBanStatus.NOT_REQUESTED,
  case_finalization_status: MessageDeletionCaseFinalizationStatus.NOT_APPLICABLE,
  scope: MessageDeletionScope.LAST_DAY,
  status: MessageDeletionJobStatus.READY,
  coverage: MessageDeletionCoverage.READY,
  reason: 'Repeated unsolicited links',
  evidence_thread_id: 'evidence-thread-1',
  requested_window_start: new Date('2026-07-07T18:00:00.000Z'),
  requested_window_end: new Date('2026-07-08T18:00:00.000Z'),
  previewed_at: new Date('2026-07-08T18:00:00.000Z'),
  started_at: null,
  completed_at: null,
  failed_at: null,
  created_at: new Date('2026-07-08T18:00:00.000Z'),
  updated_at: new Date('2026-07-08T18:00:00.000Z'),
  candidate_count: 2,
  preserved_count: 0,
  deleted_count: 0,
  already_missing_count: 0,
  changed_count: 0,
  evidence_failed_count: 0,
  delete_failed_count: 0,
  permission_denied_count: 0,
  last_error: null,
  metadata: {},
  items: [],
};

export const previewMessageCleanupRequest: ModerationActionRequest = {
  ...baseRequest,
  id: 'preview-cleanup-request-1',
  action_type: ModerationActionRequestType.PREVIEW_CASE_MESSAGE_DELETION,
  detection_event_id: null,
  report_intake_id: null,
  verification_event_id: 'ver-1',
  message_deletion_job_id: 'cleanup-job-1',
  idempotency_key: 'web:message-cleanup:preview:cleanup-job-1',
};

export const executeMessageCleanupRequest: ModerationActionRequest = {
  ...previewMessageCleanupRequest,
  id: 'execute-cleanup-request-1',
  action_type: ModerationActionRequestType.EXECUTE_CASE_MESSAGE_DELETION,
  idempotency_key: 'web:message-cleanup:execute:cleanup-job-1',
};

export const combinedBanCleanupRequest: ModerationActionRequest = {
  ...previewMessageCleanupRequest,
  id: 'combined-cleanup-request-1',
  action_type: ModerationActionRequestType.BAN_CASE_USER_WITH_MESSAGE_CLEANUP,
  idempotency_key: 'web:message-cleanup:ban:cleanup-job-1',
};

export const verifyRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.VERIFY_CASE_USER,
  detection_event_id: null,
  id: 'verify-request-1',
  idempotency_key: 'web:case-action:verify_user:guild-1:ver-1',
  report_intake_id: null,
  verification_event_id: 'ver-1',
};

export const applyCaptchaPassRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.APPLY_CAPTCHA_PASS,
  actor_id: 'drasil:captcha',
  actor_surface: 'captcha',
  id: 'captcha-pass-request-1',
  idempotency_key: 'captcha:apply:challenge-1:1',
  metadata: {
    challenge_id: 'challenge-1',
    expected_case_revision: 2,
    generation: 1,
  },
};

export const requestCaptchaChallengeRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.REQUEST_CAPTCHA_CHALLENGE,
  id: 'captcha-request-1',
  idempotency_key: 'web:case-action:challenge_user:guild-1:ver-1',
};

export const retryCaptchaChallengeRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.RETRY_CAPTCHA_CHALLENGE,
  id: 'captcha-retry-request-1',
  idempotency_key: 'web:case-action:retry_captcha:guild-1:ver-1:attempt-1',
  metadata: {
    expected_challenge_id: 'challenge-1',
    expected_generation: 4,
  },
};

export const bypassCaptchaChallengeRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.BYPASS_CAPTCHA_CHALLENGE,
  id: 'captcha-bypass-request-1',
  idempotency_key: 'web:case-action:bypass_captcha:guild-1:ver-1',
  metadata: {
    expected_challenge_id: 'challenge-1',
    expected_generation: 1,
    reason: 'Moderator confirmed access another way.',
  },
};

export const notifyCaptchaAttentionRequest: ModerationActionRequest = {
  ...applyCaptchaPassRequest,
  action_type: ModerationActionRequestType.NOTIFY_CAPTCHA_ATTENTION,
  id: 'captcha-attention-request-1',
  idempotency_key: 'captcha:attention:challenge-1:1:submission-limit',
  metadata: {
    challenge_id: 'challenge-1',
    generation: 1,
    reason: 'submission_limit',
  },
};

export const notifyExpiredCaptchaAttentionRequest: ModerationActionRequest = {
  ...notifyCaptchaAttentionRequest,
  id: 'captcha-expired-attention-request-1',
  idempotency_key: 'captcha:attention:challenge-1:1:expired',
  metadata: {
    challenge_id: 'challenge-1',
    generation: 1,
    reason: 'expired',
  },
};

export const notifyDeliveryFailedCaptchaAttentionRequest: ModerationActionRequest = {
  ...notifyCaptchaAttentionRequest,
  id: 'captcha-delivery-attention-request-1',
  idempotency_key: 'captcha:attention:challenge-1:1:delivery-failed',
  metadata: {
    challenge_id: 'challenge-1',
    generation: 1,
    reason: 'delivery_failed',
  },
};

export const updateCancelledCaptchaPresentationRequest: ModerationActionRequest = {
  ...notifyCaptchaAttentionRequest,
  id: 'captcha-cancelled-presentation-request-1',
  idempotency_key: 'captcha:presentation:challenge-1:1:cancelled',
  metadata: {
    challenge_id: 'challenge-1',
    generation: 1,
    reason: 'cancelled',
  },
};

export const updateBypassedCaptchaPresentationRequest: ModerationActionRequest = {
  ...notifyCaptchaAttentionRequest,
  id: 'captcha-bypassed-presentation-request-1',
  idempotency_key: 'captcha:presentation:challenge-1:1:bypassed',
  metadata: {
    challenge_id: 'challenge-1',
    generation: 1,
    reason: 'bypassed',
  },
};

export const accountQuarantinePreviewRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.PREVIEW_ACCOUNT_QUARANTINE,
  id: 'account-quarantine-preview-request-1',
  idempotency_key: 'web:case-action:quarantine_compromised_account:guild-1:ver-1:preview:attempt-1',
  metadata: {
    case_action: 'quarantine_compromised_account',
    quarantine_phase: 'preview',
  },
};

export const defaultAccountQuarantinePreview = {
  canContain: true,
  caseRoleId: 'case-role-1',
  enabled: true,
  lockdown: {
    assessment: {
      status: 'verified',
      scope: 'permissions_and_membership',
      findingCodes: [],
      findings: [],
      coverage: [],
    },
    enabled: true,
    errorCount: 0,
    issues: [],
    plannedActions: [],
  },
  memberAudit: {
    bypasses: [],
    retainedAdministratorRoleIds: [],
    retainedPrivilegedRoleIds: [],
    unremovablePrivilegeReasons: [],
  },
  rolePreview: {
    plannedRoleIds: ['role-1', 'role-privileged'],
    privilegedRoleIds: ['role-privileged'],
    skippedRoles: [],
  },
} as any;

export const completedAccountQuarantinePreviewRequest: ModerationActionRequest = {
  ...accountQuarantinePreviewRequest,
  completed_at: new Date(),
  result: {
    containment_fingerprint: buildAccountQuarantinePreviewFingerprint(
      defaultAccountQuarantinePreview,
      {
        adminNotificationReady: true,
        recoveryThreadId: 'thread-1',
        recoveryThreadReady: true,
      }
    ),
  },
  status: ModerationActionRequestStatus.COMPLETED,
};

export const accountQuarantineExecuteRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.QUARANTINE_COMPROMISED_ACCOUNT,
  id: 'account-quarantine-execute-request-1',
  idempotency_key:
    'web:case-action:quarantine_compromised_account:guild-1:ver-1:execute:account-quarantine-preview-request-1',
  metadata: {
    case_action: 'quarantine_compromised_account',
    preview_request_id: 'account-quarantine-preview-request-1',
    quarantine_phase: 'execute',
    reason: 'Account owner reported compromise.',
  },
};

export const openAdminCaseRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.OPEN_ADMIN_CASE,
  detection_event_id: null,
  id: 'open-admin-case-request-1',
  idempotency_key: 'web:member-open-case:guild-1:user-1:request-1',
  metadata: { reason: 'Manual case reason.' },
  report_intake_id: null,
};

export const manualFlagRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.MANUAL_FLAG_USER,
  detection_event_id: null,
  id: 'manual-flag-request-1',
  idempotency_key: 'web:member-manual-flag:guild-1:user-1:request-1',
  metadata: { reason: 'Manual flag reason.' },
  report_intake_id: null,
};

export const submitUserReportRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.SUBMIT_USER_REPORT,
  detection_event_id: null,
  id: 'submit-user-report-request-1',
  idempotency_key: 'web:report:submit_user_report:guild-1:user-1:request-1',
  metadata: { reason: 'Report reason.', target_label: 'Target User' },
  report_intake_id: null,
};

export const startReportIntakeRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.START_REPORT_INTAKE,
  detection_event_id: null,
  id: 'start-report-intake-request-1',
  idempotency_key: 'web:report:start_report_intake:guild-1:request-1',
  metadata: { channel_id: 'report-channel-1' },
  report_intake_id: null,
  target_user_id: null,
};

export const closeReportIntakeRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.CLOSE_REPORT_INTAKE,
  detection_event_id: null,
  id: 'close-report-intake-request-1',
  idempotency_key: 'web:report:close_report_intake:guild-1:intake-1:request-1',
  report_intake_id: 'intake-1',
  target_user_id: null,
};

export const dismissObservedRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.DISMISS_OBSERVED_DETECTION,
  id: 'dismiss-observed-request-1',
  idempotency_key: 'web:observed-action:dismiss_no_action:guild-1:det-1',
  report_intake_id: null,
};

export const falsePositiveObservedRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.MARK_OBSERVED_DETECTION_FALSE_POSITIVE,
  id: 'false-positive-observed-request-1',
  idempotency_key: 'web:observed-action:mark_false_positive:guild-1:det-1',
  report_intake_id: null,
};

export const undoObservedRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.UNDO_OBSERVED_DETECTION_ACTION,
  id: 'undo-observed-request-1',
  idempotency_key: 'web:observed-action:undo:guild-1:det-1',
  report_intake_id: null,
};

export const ignoreDetectionAccountingRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.IGNORE_DETECTION_ACCOUNTING,
  id: 'ignore-detection-request-1',
  idempotency_key: 'web:detection-accounting:ignore_detection:guild-1:det-1',
  metadata: { reason: 'Accounting ignore reason.' },
  report_intake_id: null,
};

export const restoreDetectionAccountingRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.RESTORE_DETECTION_ACCOUNTING,
  id: 'restore-detection-request-1',
  idempotency_key: 'web:detection-accounting:restore_detection:guild-1:det-1',
  metadata: { reason: 'Accounting restore reason.' },
  report_intake_id: null,
};

export const kickObservedRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.KICK_OBSERVED_DETECTION,
  id: 'kick-observed-request-1',
  idempotency_key: 'web:observed-action:kick_user:guild-1:det-1',
  metadata: { reason: 'Observed kick reason.' },
  report_intake_id: null,
};

export const banObservedRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.BAN_OBSERVED_DETECTION,
  id: 'ban-observed-request-1',
  idempotency_key: 'web:observed-action:ban_user:guild-1:det-1',
  metadata: { reason: 'Observed ban reason.', report_ban_attempt_token: 'attempt-1' },
  report_intake_id: 'report-1',
};

export const closeNoActionRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.CLOSE_CASE_NO_ACTION,
  id: 'close-request-1',
  idempotency_key: 'web:case-action:close_no_action:guild-1:ver-1',
};

export const kickRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.KICK_CASE_USER,
  id: 'kick-request-1',
  idempotency_key: 'web:case-action:kick_user:guild-1:ver-1',
  metadata: { reason: 'Kick reason.', expected_case_revision: 2 },
};

export const banRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.BAN_CASE_USER,
  id: 'ban-request-1',
  idempotency_key: 'web:case-action:ban_user:guild-1:ver-1',
  metadata: { reason: 'Ban reason.', expected_case_revision: 2 },
};

export const banByIdRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.BAN_CASE_USER_BY_ID,
  id: 'ban-id-request-1',
  idempotency_key: 'web:case-action:ban_by_id:guild-1:ver-1',
  metadata: { reason: 'Ban by ID reason.', expected_case_revision: 2 },
};

export const repairRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.REPAIR_ACTIVE_CASE,
  id: 'repair-request-1',
  idempotency_key: 'web:case-action:repair_thread:guild-1:ver-1',
};

export const reopenRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.REOPEN_CASE,
  id: 'reopen-request-1',
  idempotency_key: 'web:case-action:reopen_case:guild-1:ver-1',
};

export const refreshNotificationRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.REFRESH_CASE_NOTIFICATION,
  id: 'refresh-notification-request-1',
  idempotency_key: 'web:case-action:refresh_notification:guild-1:ver-1',
};

export const syncModerationQueueRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.SYNC_MODERATION_QUEUE,
  detection_event_id: null,
  id: 'sync-queue-request-1',
  idempotency_key: 'web:operation:sync_moderation_queue:guild-1:request-1',
  report_intake_id: null,
  target_user_id: null,
  verification_event_id: null,
};

export const clearModerationQueueRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.CLEAR_MODERATION_QUEUE,
  detection_event_id: null,
  id: 'clear-queue-request-1',
  idempotency_key: 'web:operation:clear_moderation_queue:guild-1:request-1',
  report_intake_id: null,
  target_user_id: null,
  verification_event_id: null,
};

export const closeResolvedThreadsRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.CLOSE_RESOLVED_CASE_THREADS,
  detection_event_id: null,
  id: 'close-resolved-threads-request-1',
  idempotency_key: 'web:operation:close_resolved_case_threads:guild-1:request-1',
  metadata: { days: 45, execute: true, limit: 50 },
  report_intake_id: null,
  target_user_id: null,
  verification_event_id: null,
};

export const auditCaseRoleLockdownRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.AUDIT_CASE_ROLE_LOCKDOWN,
  detection_event_id: null,
  id: 'audit-lockdown-request-1',
  idempotency_key: 'web:operation:audit_case_role_lockdown:guild-1:request-1',
  report_intake_id: null,
  target_user_id: null,
  verification_event_id: null,
};

export const applyCaseRoleLockdownRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.APPLY_CASE_ROLE_LOCKDOWN,
  detection_event_id: null,
  id: 'apply-lockdown-request-1',
  idempotency_key: 'web:operation:apply_case_role_lockdown:guild-1:request-1',
  metadata: { unsync_allowed_channels: true },
  report_intake_id: null,
  target_user_id: null,
  verification_event_id: null,
};

export const roleIntakeRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.INTAKE_ROLE_MEMBERS,
  detection_event_id: null,
  id: 'role-intake-request-1',
  idempotency_key: 'web:operation:intake_role_members:guild-1:request-1',
  metadata: { execute: true, limit: 25, reason: 'Bulk intake reason.', role_id: 'role-1' },
  report_intake_id: null,
  target_user_id: null,
  verification_event_id: null,
};

export const syncExistingBanRequest: ModerationActionRequest = {
  ...verifyRequest,
  action_type: ModerationActionRequestType.SYNC_EXISTING_BAN,
  id: 'sync-ban-request-1',
  idempotency_key: 'web:case-action:sync_existing_ban:guild-1:ver-1',
};

export const completeSetupVerificationRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.COMPLETE_SETUP_VERIFICATION,
  detection_event_id: null,
  id: 'setup-verification-request-1',
  idempotency_key: 'web:setup:complete_setup_verification:guild-1:request-1',
  metadata: {
    admin_channel_id: 'admin-channel-1',
    case_role_id: 'role-1',
    onboarding_wizard: true,
    report_instructions_channel_id: 'report-channel-1',
  },
  report_intake_id: null,
  target_user_id: null,
  verification_event_id: null,
};

export const upsertReportInstructionsRequest: ModerationActionRequest = {
  ...baseRequest,
  action_type: ModerationActionRequestType.UPSERT_REPORT_INSTRUCTIONS,
  detection_event_id: null,
  id: 'report-instructions-request-1',
  idempotency_key: 'web:setup:upsert_report_instructions:guild-1:request-1',
  metadata: { channel_id: 'report-channel-1' },
  report_intake_id: null,
  target_user_id: null,
  verification_event_id: null,
};
