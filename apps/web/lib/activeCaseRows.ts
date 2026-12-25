import { metadataToRecord } from './postgresValues';
import { type CaptchaIssuanceConfiguration } from '@drasil/application';
import {
  type CaptchaChallengeSummary,
  type CaseAction,
  type CaseDetail,
  type CaseSummary,
} from '@drasil/contracts';
import type {
  ModerationActionRequestQueueStatus,
  ModerationActionRequestReceipt,
} from './moderationActionRequestQueue';

export type WebCaseAction = Extract<
  CaseAction,
  | 'verify_user'
  | 'quarantine_compromised_account'
  | 'kick_user'
  | 'ban_user'
  | 'ban_by_id'
  | 'close_no_action'
  | 'repair_thread'
  | 'create_thread'
  | 'sync_existing_ban'
  | 'refresh_notification'
  | 'reopen_case'
  | 'challenge_user'
  | 'retry_captcha'
  | 'bypass_captcha'
>;

export type CaseActionQueueStatus =
  'queued' | 'already_handled' | 'case_not_found' | 'not_allowed' | 'failed';

export interface CaseActionQueueResult {
  readonly receipt?: ModerationActionRequestReceipt;
  readonly action: WebCaseAction;
  readonly caseId: string;
  readonly requestId: string | null;
  readonly status: CaseActionQueueStatus;
}

/** An open review has no reviewer yet. */
export interface CaseStaffReview {
  readonly reviewedAt: string | null;
  readonly reviewedBy: string | null;
}

export type WebCaseDetail = CaseDetail & {
  readonly caseRevision?: number;
  readonly staffReview?: CaseStaffReview;
};

export interface QueueCaseActionInput {
  readonly expectedCaseRevision?: number;
  readonly expectedTargetUserId?: string;
  readonly action: WebCaseAction;
  readonly adminId: string;
  readonly attemptId?: string | null;
  readonly caseId: string;
  readonly expectedCaptchaConfiguration?: CaptchaIssuanceConfiguration;
  readonly expectedCaptchaChallengeId?: string | null;
  readonly expectedCaptchaGeneration?: number | null;
  readonly expectedCaptchaMethod?: CaptchaChallengeSummary['method'] | null;
  readonly expectedCaptchaMethodRevision?: number | null;
  readonly guildId: string;
  readonly quarantinePhase?: 'preview' | 'execute' | null;
  readonly previewRequestId?: string | null;
  readonly reason?: string | null;
}

export interface ActiveCaseDataAdapter {
  canQueueCaseActions(): boolean;
  listActiveCases(guildId: string): Promise<CaseSummary[]>;
  listParkedCases(guildId: string): Promise<CaseSummary[]>;
  listCasesById(guildId: string, caseIds: readonly string[]): Promise<CaseSummary[]>;
  listResolvedCases(guildId: string, limit?: number): Promise<CaseSummary[]>;
  listCasesForMember(guildId: string, userId: string, limit?: number): Promise<CaseSummary[]>;
  countResolvedCases(guildId: string): Promise<number>;
  getCaseDetail(guildId: string, caseId: string): Promise<WebCaseDetail | null>;
  queueCaseAction(input: QueueCaseActionInput): Promise<CaseActionQueueResult>;
}

export function resolveCaseActionQueueStatus(
  status: ModerationActionRequestQueueStatus
): CaseActionQueueStatus {
  if (status === 'completed') {
    return 'already_handled';
  }
  return status === 'failed' ? 'failed' : 'queued';
}

export interface CaseSummaryRow {
  id: string;
  server_id: string;
  user_id: string;
  detection_event_id: string | null;
  thread_id: string | null;
  private_evidence_thread_id: string | null;
  notification_channel_id: string | null;
  notification_message_id: string | null;
  status: string;
  case_kind?: 'standard' | 'compromised_account';
  attention_state?: 'review_required' | 'parked';
  containment_status?: 'not_applicable' | 'in_progress' | 'contained' | 'incomplete';
  parked_at?: unknown;
  parked_by?: string | null;
  created_at: unknown;
  updated_at: unknown;
  notes: string | null;
  metadata: unknown;
  admin_channel_id: string | null;
  server_settings?: unknown;
  latest_detection_type: string | null;
  latest_confidence: number | null;
  latest_detection_at: unknown;
  latest_detection_metadata: unknown;
  opening_detection_metadata?: unknown;
  source_channel_id: string | null;
  source_message_id: string | null;
  last_action_type: string | null;
  resolved_by?: string | null;
  last_actor_id?: string | null;
  last_action_at: unknown;
  latest_outcome_type: string | null;
  latest_outcome_source: string | null;
  user_username: string | null;
  user_metadata: unknown;
  member_user_id: string | null;
  case_role_active?: boolean;
  captcha_method?: 'turnstile' | 'discord_image' | null;
  captcha_method_revision?: number | null;
  captcha_id?: string | null;
  captcha_status?: 'pending' | 'passed' | 'failed' | 'expired' | 'bypassed' | 'cancelled' | null;
  captcha_request_source?: CaptchaChallengeSummary['requestSource'] | null;
  captcha_pass_effect?: CaptchaChallengeSummary['passEffect'] | null;
  captcha_generation?: number | null;
  captcha_submission_count?: number | null;
  captcha_expires_at?: unknown;
  captcha_requested_at?: unknown;
  captcha_delivered_at?: unknown;
  captcha_delivery_error_code?: string | null;
  captcha_passed_at?: unknown;
  captcha_bypassed_at?: unknown;
  captcha_bypassed_by?: string | null;
  captcha_bypass_reason?: string | null;
  captcha_history?: unknown;
}

export interface DetectionHistoryRow {
  id: string;
  detection_type: string;
  confidence: number;
  detected_at: unknown;
  reasons: string[] | null;
}

export interface CaseEvidenceRow {
  attachment_id: string | null;
  id: string;
  kind: string;
  source_message_id: string | null;
  source_channel_id: string | null;
  content: string | null;
  metadata: unknown;
  created_at: unknown;
}

export interface MessageContextRow {
  id: string;
  message_id: string;
  channel_id: string | null;
  content_preview: string;
  created_at: unknown;
}

export interface ModerationOutcomeRow {
  id: string;
  outcome_type: string;
  source: string;
  actor_id: string | null;
  reason: string | null;
  occurred_at: unknown;
}

export function readString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

export function readArrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

export function firstString(...values: Array<unknown>): string | null {
  for (const value of values) {
    const stringValue = readString(value);
    if (stringValue) {
      return stringValue;
    }
  }

  return null;
}

export function firstUrlString(...values: Array<unknown>): string | null {
  const value = firstString(...values);
  if (!value) {
    return null;
  }

  try {
    new URL(value);
    return value;
  } catch {
    return null;
  }
}

export function readNestedRecord(
  record: Record<string, unknown>,
  key: string
): Record<string, unknown> {
  return metadataToRecord(record[key]);
}
