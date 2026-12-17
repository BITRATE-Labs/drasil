export function unconfiguredGuildRecord() {
  return {
    guild_id: 'guild',
    settings: {},
    case_role_id: null,
    admin_channel_id: null,
    verification_channel_id: null,
    admin_notification_role_id: null,
    heuristic_message_threshold: 5,
    heuristic_message_timeframe_seconds: 60,
    heuristic_suspicious_keywords: [],
    created_at: null,
    updated_at: null,
    updated_by: null,
    is_active: true,
  };
}
