import type { AdminAction } from './moderation';

export enum DetectionType {
  MESSAGE_FREQUENCY = 'message_frequency',
  SUSPICIOUS_CONTENT = 'suspicious_content',
  GPT_ANALYSIS = 'gpt_analysis',
  NEW_ACCOUNT = 'new_account',
  REJOIN_AFTER_KICK = 'rejoin_after_kick',
  PATTERN_MATCH = 'pattern_match',
  USER_REPORT = 'user_report',
  ADMIN_CASE = 'admin_case',
  ADMIN_FLAG = 'admin_flag',
  ROLE_INTAKE = 'role_intake',
  HONEYPOT_ROLE = 'honeypot_role',
}

/**
 * Represents a spam detection event
 */
export interface DetectionEvent {
  id: string; // UUID for the event
  server_id: string | null; // Discord server ID, null for user-installed app reports
  user_id: string; // Discord user ID
  thread_id: string | null; // Discord thread ID if applicable
  message_id: string | null; // Discord message ID
  channel_id: string | null; // Discord channel ID where the message was sent
  detection_type: DetectionType;
  confidence: number; // 0.0 to 1.0
  reasons: string[];
  detected_at: string | Date;
  latest_verification_event_id: string | null;
  metadata?: Record<string, unknown>;
  admin_actions?: AdminAction[];
}

export interface MessageContext {
  id: string;
  server_id: string;
  user_id: string;
  message_id: string;
  channel_id: string | null;
  content_preview: string;
  content_features: Record<string, unknown>;
  created_at: Date;
  observed_at: Date;
  expires_at: Date;
}

export interface MessageContextCreate {
  serverId: string;
  userId: string;
  messageId: string;
  channelId?: string | null;
  contentPreview: string;
  contentFeatures?: Record<string, unknown>;
  createdAt: Date;
  observedAt?: Date;
  expiresAt: Date;
}
