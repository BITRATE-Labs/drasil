import type { VerificationStatus } from './verification';

/**
 * Server/Guild configuration entity
 */
export interface Server {
  guild_id: string; // Discord guild/server ID (primary key)
  case_role_id: string | null; // ID of role applied while a user has an active case
  admin_channel_id: string | null; // ID of admin notification channel
  verification_channel_id: string | null; // ID of verification channel
  admin_notification_role_id: string | null; // ID of role to ping for notifications
  heuristic_message_threshold: number; // Number of messages before triggering frequency detection
  heuristic_message_timeframe_seconds: number; // Timeframe in seconds for message threshold
  heuristic_suspicious_keywords: string[]; // Keywords that trigger suspicious content detection
  created_at: string | null; // Creation timestamp
  updated_at: string | null; // Last update timestamp
  updated_by: string | null; // Discord ID of who last updated the record
  settings: ServerSettings; // JSON blob for flexible settings
  is_active: boolean; // Whether the bot is active in this server
}

/**
 * Flexible server settings stored as JSON
 */
export interface ServerSettings {
  captcha_method?: 'none' | 'discord_image' | 'turnstile';
  captcha_method_revision?: number;
  captcha_mode?: 'off' | 'manual' | 'suspicious_join';
  captcha_pass_action?: 'evidence_only' | 'verify_join_only';
  captcha_challenge_lifetime_hours?: number;
  captcha_max_submissions?: number;
  account_quarantine_enabled?: boolean;
  min_confidence_threshold?: number; // Minimum confidence for GPT detection
  use_gpt_on_join?: boolean; // Whether to use GPT for join verification
  gpt_message_check_count?: number; // Number of messages to check with GPT
  message_retention_days?: number; // Days to retain message history
  detection_retention_days?: number; // Days to retain detection history
  verification_prompt_template?: string | null; // Custom verification thread prompt template
  server_about?: string | null; // Short description of the server/community for GPT context
  verification_context?: string | null; // Moderator-provided guidance for what legitimate users know
  expected_topics?: string[]; // Topics, keywords, or links expected from legitimate users
  verification_ai_thread_analysis_enabled?: boolean; // Whether to analyze replies in verification threads
  verification_ai_thread_analysis_message_limit?: number; // Max flagged-user thread messages to analyze
  verification_ai_max_action?: 'off' | 'hints' | 'restrict';
  verification_ai_restrict_threshold?: number;
  detection_response_mode?: 'off' | 'record_only' | 'notify_only' | 'restrict';
  message_detection_response_mode?: 'off' | 'record_only' | 'notify_only' | 'restrict' | null;
  join_detection_response_mode?: 'off' | 'record_only' | 'notify_only' | 'restrict' | null;
  observed_detection_notification_channel_id?: string | null;
  observed_detection_min_confidence_threshold?: number;
  observed_detection_notification_window_minutes?: number;
  automatic_detection_exempt_moderators?: boolean;
  admin_case_open_requires_reason?: boolean;
  moderator_ban_action_requires_reason?: boolean;
  moderator_kick_action_requires_reason?: boolean;
  moderator_ban_action_enabled?: boolean;
  moderator_kick_action_enabled?: boolean;
  observed_action_kick_enabled?: boolean;
  message_detection_auto_kick_enabled?: boolean;
  join_detection_auto_kick_enabled?: boolean;
  report_intake_auto_kick_enabled?: boolean;
  auto_kick_min_confidence_threshold?: number;
  user_report_reason_required?: boolean;
  user_report_external_response_mode?: 'off' | 'notify_only' | 'open_case';
  analytics_consent_level?: 'off' | 'anonymous' | 'full';
  case_responder_role_ids?: string[];
  case_responder_routing_mode?: 'off' | 'ping_only' | 'ping_and_add_members';
  case_responder_thread_member_cap?: number;
  report_ai_triage_enabled?: boolean;
  report_ai_analyze_text?: boolean;
  report_ai_analyze_images?: boolean;
  report_ai_max_action?: 'off' | 'hints' | 'open_case';
  report_ai_open_case_threshold?: number;
  report_ai_max_images?: number;
  report_ai_max_image_bytes?: number;
  report_intake_staged_enabled?: boolean;
  report_intake_agent_enabled?: boolean;
  report_intake_agent_debounce_ms?: number;
  report_intake_agent_min_interval_ms?: number;
  report_intake_confirmed_response_mode?: 'observed_alert' | 'open_case' | 'kick';
  manual_intake_enabled?: boolean;
  manual_intake_role_id?: string | null;
  manual_intake_grace_period_seconds?: number;
  report_instructions_channel_id?: string | null;
  report_instructions_message_channel_id?: string | null;
  report_instructions_message_id?: string | null;
  report_instructions_cleanup_channel_id?: string | null;
  report_instructions_cleanup_message_id?: string | null;
  report_instructions_pending_publication?: {
    channel_id: string;
    after_message_id: string | null;
  } | null;
  case_role_lockdown_enabled?: boolean;
  case_role_lockdown_allowed_channel_ids?: string[];
  case_role_lockdown_allowed_category_ids?: string[];
  role_quarantine_mode?: 'off' | 'on' | 'audit_only';
  role_quarantine_exempt_role_ids?: string[];
  role_gate_enabled?: boolean;
  honeypot_role_id?: string | null;
  member_access_role_id?: string | null;
  honeypot_role_response_mode?: 'off' | 'record_only' | 'notify_only' | 'restrict';
  case_review_reminders_enabled?: boolean;
  case_review_reminder_stale_hours?: number;
  case_review_reminder_repeat_hours?: number;
  case_review_very_stale_days?: number;
  case_auto_dismiss_enabled?: boolean;
  case_auto_dismiss_inactivity_days?: number;
  // Bot-written policy stamps; not editable through setup sections.
  case_auto_dismiss_policy_seen?: string;
  case_auto_dismiss_policy_since?: string;
  case_auto_dismiss_report_last_sent_at?: string;
  case_review_digest_last_sent_at?: string | null;
  admin_reminder_digest_last_sent_at?: string | null;
  pending_screening_alerts_enabled?: boolean;
  pending_screening_long_pending_days?: number;
  moderation_queue_channel_id?: string | null;
  welcome_cleanup_enabled?: boolean;
  welcome_cleanup_bot_id?: string | null;
  welcome_cleanup_channel_id?: string | null;
  message_deletion_enabled?: boolean;
  message_deletion_source_message_enabled?: boolean;
  message_deletion_watchlist_enabled?: boolean;
  message_deletion_watchlist_disabled_default_ids?: string[];
  message_deletion_watchlist_custom_terms?: string[];
  setup_nudge_last_attempt_at?: string | null;
  setup_nudge_last_recipient_id?: string | null;
  setup_nudge_last_result?: 'sent' | 'dm_failed' | 'no_recipient' | null;
  setup_nudge_last_source?: 'audit_log_installer' | 'owner' | null;
  setup_warning_last_fingerprint?: string | null;
  verification_channel_permission_sync?: VerificationChannelPermissionSyncState;
}

export interface VerificationChannelPermissionSyncState {
  readonly channel_id: string;
  readonly managed_overwrites: readonly VerificationChannelManagedOverwriteState[];
}

export interface VerificationChannelManagedOverwriteState {
  readonly id: string;
  readonly type: 0 | 1;
  readonly managed_bits: string;
  readonly original_overwrite: {
    readonly existed: boolean;
    readonly allow: string;
    readonly deny: string;
  };
}

export interface GlobalMessageWatchlistEntry {
  id: string;
  label: string;
  term: string;
  requiresLinkOrVideo: boolean;
}

/**
 * User entity across servers
 */
export interface User {
  discord_id: string; // Discord user ID (primary key)
  username: string | null; // Discord username
  created_at: string | null; // Creation timestamp
  updated_at: string | null; // Last update timestamp
  created_by: string | null; // Discord ID of who created the record
  updated_by: string | null; // Discord ID of who last updated the record
  global_reputation_score?: number; // Cross-server reputation score (-1.0 to 1.0)
  account_created_at: string | null; // When the Discord account was created
  metadata?: Record<string, unknown>; // Additional metadata
  suspicious_server_count?: number; // Number of servers where the user has been flagged
  first_flagged_at: string | null; // When the user was first flagged in any server
}

/**
 * Server member (user in a specific server)
 */
export interface ServerMember {
  server_id: string; // Discord server ID (primary key with user_id)
  user_id: string; // Discord user ID (primary key with server_id)
  join_date: Date | null; // When the user joined the server (Use Date type)
  reputation_score?: number; // Server-specific reputation score (-1.0 to 1.0)
  case_role_active?: boolean; // Whether the user currently has the case role
  last_verified_at: string | null; // Last time user was verified
  last_message_at: string | null; // Last time user sent a message
  message_count?: number; // Total message count in server
  verification_status?: VerificationStatus; // Add missing status field (use enum from below)
  last_status_change: Date | null; // When the status was last changed (Use Date type)
  discord_member_pending: boolean; // Discord membership screening/onboarding pending state
  discord_member_pending_since: Date | null; // When Discord pending screening was first observed
  discord_member_pending_cleared_at: Date | null; // Last time Discord pending screening cleared
  discord_member_pending_last_checked_at: Date | null; // Last time Discord pending state was observed
  discord_member_pending_digest_sent_at: Date | null; // Last one-time digest notification for this pending episode
  // Remove fields not present in the database schema
  // case_role_reason: string | null;
  // moderator_id: string | null;
  created_by: string | null; // Discord ID of who created the record
  updated_by: string | null; // Discord ID of who last updated the record
}
