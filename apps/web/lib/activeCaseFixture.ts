import { vi } from 'vitest';
import type { CaseSummaryRow } from './activeCaseRows';

export const persistence = { query: vi.fn() };

vi.mock('./setupDataAdapter', () => ({ getPostgresPool: () => persistence }));

export const baseRow = {
  id: 'ver-1',
  server_id: 'guild-1',
  user_id: 'user-1',
  detection_event_id: 'det-1',
  thread_id: 'thread-1',
  private_evidence_thread_id: 'evidence-thread-1',
  notification_channel_id: 'notification-channel-1',
  notification_message_id: 'admin-message-1',
  status: 'pending',
  created_at: new Date('2026-06-01T00:00:00.000Z'),
  updated_at: new Date('2026-06-02T00:00:00.000Z'),
  notes: null,
  metadata: {
    source_channel_id: 'source-channel-1',
    source_message_id: 'source-message-1',
  },
  admin_channel_id: 'admin-channel-1',
  latest_detection_type: 'gpt_analysis',
  latest_confidence: 0.91,
  latest_detection_at: new Date('2026-06-01T00:00:00.000Z'),
  latest_detection_metadata: {},
  source_channel_id: null,
  source_message_id: null,
  last_action_type: null,
  last_action_at: null,
  latest_outcome_type: null,
  latest_outcome_source: null,
  user_username: 'stored-username',
  user_metadata: {},
  member_user_id: 'user-1',
  captcha_id: '11111111-1111-4111-8111-111111111111',
};

export function manualChallengeRow(): CaseSummaryRow {
  return {
    ...baseRow,
    server_settings: { captcha_mode: 'manual' },
    captcha_request_source: 'moderator',
    captcha_pass_effect: 'evidence_only',
    captcha_generation: 1,
    captcha_expires_at: new Date('2026-06-04T00:00:00.000Z'),
    captcha_requested_at: new Date('2026-06-03T00:00:00.000Z'),
    captcha_delivery_error_code: null,
    captcha_bypassed_by: null,
    captcha_bypass_reason: null,
  };
}
