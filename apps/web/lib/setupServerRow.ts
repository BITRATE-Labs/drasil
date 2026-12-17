import {
  serverSettingsSchema,
  setupServerRecordSchema,
  type SetupServerRecord,
} from '@drasil/contracts';

function toIsoString(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return null;
}

// Ordinary dashboard reads tolerate malformed settings. Approved writes validate
// the locked row against the approved state with parseSetupStoredRecord.
export function parseServerRow(row: Record<string, unknown>): SetupServerRecord {
  const settings = serverSettingsSchema.safeParse(row.settings ?? {});
  return setupServerRecordSchema.parse({
    guild_id: row.guild_id,
    case_role_id: row.case_role_id ?? null,
    admin_channel_id: row.admin_channel_id ?? null,
    verification_channel_id: row.verification_channel_id ?? null,
    admin_notification_role_id: row.admin_notification_role_id ?? null,
    heuristic_message_threshold: row.heuristic_message_threshold,
    heuristic_message_timeframe_seconds: row.heuristic_message_timeframe_seconds,
    heuristic_suspicious_keywords: row.heuristic_suspicious_keywords ?? [],
    created_at: toIsoString(row.created_at),
    updated_at: toIsoString(row.updated_at),
    updated_by: typeof row.updated_by === 'string' ? row.updated_by : null,
    settings: settings.success ? settings.data : {},
    is_active: row.is_active ?? true,
  });
}
