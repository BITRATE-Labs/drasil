import {
  materializeSetupStoredChange,
  setupStateMatches,
  parseSetupStoredRecord,
  type SetupWritePrecondition,
  type SetupStoredChange,
} from '@drasil/application';
import type {
  IServerRepository,
  ServerSetupConfigurationUpdate,
} from '../../repositories/ServerRepository';
import { Server, ServerSettings } from '../../repositories/types';
import { globalConfig } from '../../config/GlobalConfig';
import {
  DEFAULT_VERIFICATION_AI_THREAD_ANALYSIS_ENABLED,
  DEFAULT_VERIFICATION_AI_THREAD_ANALYSIS_MESSAGE_LIMIT,
} from '../../utils/verificationThreadAnalysisSettings';
import {
  AUTOMATIC_DETECTION_EXEMPT_MODERATORS_SETTING_KEY,
  DEFAULT_DETECTION_RESPONSE_MODE,
  DEFAULT_MODERATOR_BAN_ACTION_ENABLED,
  DEFAULT_MODERATOR_BAN_ACTION_REQUIRES_REASON,
  DEFAULT_OBSERVED_DETECTION_MIN_CONFIDENCE_THRESHOLD,
  DEFAULT_OBSERVED_DETECTION_NOTIFICATION_WINDOW_MINUTES,
  MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY,
  MODERATOR_BAN_ACTION_REQUIRES_REASON_SETTING_KEY,
} from '../../utils/detectionResponseSettings';
import {
  DEFAULT_USER_REPORT_EXTERNAL_RESPONSE_MODE,
  DEFAULT_USER_REPORT_REASON_REQUIRED,
  USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY,
  USER_REPORT_REASON_REQUIRED_SETTING_KEY,
} from '../../utils/userReportSettings';
import {
  ANALYTICS_CONSENT_SETTING_KEY,
  DEFAULT_ANALYTICS_CONSENT_LEVEL,
} from '../../utils/analyticsSettings';
import {
  DEFAULT_REPORT_AI_MAX_IMAGE_BYTES,
  DEFAULT_REPORT_AI_MAX_IMAGES,
  DEFAULT_REPORT_AI_OPEN_CASE_THRESHOLD,
  DEFAULT_REPORT_AI_TRIAGE_ENABLED,
  REPORT_AI_ANALYZE_IMAGES_SETTING_KEY,
  REPORT_AI_ANALYZE_TEXT_SETTING_KEY,
  REPORT_AI_MAX_ACTION_SETTING_KEY,
  REPORT_AI_MAX_IMAGE_BYTES_SETTING_KEY,
  REPORT_AI_MAX_IMAGES_SETTING_KEY,
  REPORT_AI_OPEN_CASE_THRESHOLD_SETTING_KEY,
  REPORT_AI_TRIAGE_ENABLED_SETTING_KEY,
} from '../../utils/reportAiSettings';
import {
  DEFAULT_ROLE_QUARANTINE_MODE,
  ROLE_QUARANTINE_EXEMPT_ROLE_IDS_SETTING_KEY,
  ROLE_QUARANTINE_MODE_SETTING_KEY,
} from '../../utils/roleQuarantineSettings';
import {
  DEFAULT_HONEYPOT_ROLE_RESPONSE_MODE,
  DEFAULT_ROLE_GATE_ENABLED,
  HONEYPOT_ROLE_ID_SETTING_KEY,
  HONEYPOT_ROLE_RESPONSE_MODE_SETTING_KEY,
  MEMBER_ACCESS_ROLE_ID_SETTING_KEY,
  ROLE_GATE_ENABLED_SETTING_KEY,
} from '../../utils/roleGateSettings';

const globalSettings = globalConfig.getSettings();

const baseSettings: ServerSettings = {
  min_confidence_threshold: globalSettings.defaultServerSettings.minConfidenceThreshold,
  use_gpt_on_join: true,
  gpt_message_check_count: 3,
  message_retention_days: globalSettings.defaultServerSettings.messageRetentionDays,
  detection_retention_days: globalSettings.defaultServerSettings.detectionRetentionDays,
  verification_ai_thread_analysis_enabled: DEFAULT_VERIFICATION_AI_THREAD_ANALYSIS_ENABLED,
  verification_ai_thread_analysis_message_limit:
    DEFAULT_VERIFICATION_AI_THREAD_ANALYSIS_MESSAGE_LIMIT,
  detection_response_mode: DEFAULT_DETECTION_RESPONSE_MODE,
  observed_detection_min_confidence_threshold: DEFAULT_OBSERVED_DETECTION_MIN_CONFIDENCE_THRESHOLD,
  observed_detection_notification_window_minutes:
    DEFAULT_OBSERVED_DETECTION_NOTIFICATION_WINDOW_MINUTES,
  [AUTOMATIC_DETECTION_EXEMPT_MODERATORS_SETTING_KEY]: true,
  [MODERATOR_BAN_ACTION_REQUIRES_REASON_SETTING_KEY]: DEFAULT_MODERATOR_BAN_ACTION_REQUIRES_REASON,
  [MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY]: DEFAULT_MODERATOR_BAN_ACTION_ENABLED,
  [USER_REPORT_REASON_REQUIRED_SETTING_KEY]: DEFAULT_USER_REPORT_REASON_REQUIRED,
  [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: DEFAULT_USER_REPORT_EXTERNAL_RESPONSE_MODE,
  [ANALYTICS_CONSENT_SETTING_KEY]: DEFAULT_ANALYTICS_CONSENT_LEVEL,
  [REPORT_AI_TRIAGE_ENABLED_SETTING_KEY]: DEFAULT_REPORT_AI_TRIAGE_ENABLED,
  [REPORT_AI_ANALYZE_TEXT_SETTING_KEY]: true,
  [REPORT_AI_ANALYZE_IMAGES_SETTING_KEY]: true,
  [REPORT_AI_MAX_ACTION_SETTING_KEY]: 'hints',
  [REPORT_AI_OPEN_CASE_THRESHOLD_SETTING_KEY]: DEFAULT_REPORT_AI_OPEN_CASE_THRESHOLD,
  [REPORT_AI_MAX_IMAGES_SETTING_KEY]: DEFAULT_REPORT_AI_MAX_IMAGES,
  [REPORT_AI_MAX_IMAGE_BYTES_SETTING_KEY]: DEFAULT_REPORT_AI_MAX_IMAGE_BYTES,
  report_intake_agent_enabled: true,
  report_intake_agent_debounce_ms: 15_000,
  report_intake_agent_min_interval_ms: 60_000,
  report_intake_staged_enabled: false,
  report_intake_confirmed_response_mode: 'observed_alert',
  [ROLE_QUARANTINE_MODE_SETTING_KEY]: DEFAULT_ROLE_QUARANTINE_MODE,
  [ROLE_QUARANTINE_EXEMPT_ROLE_IDS_SETTING_KEY]: [],
  [ROLE_GATE_ENABLED_SETTING_KEY]: DEFAULT_ROLE_GATE_ENABLED,
  [HONEYPOT_ROLE_ID_SETTING_KEY]: null,
  [MEMBER_ACCESS_ROLE_ID_SETTING_KEY]: null,
  [HONEYPOT_ROLE_RESPONSE_MODE_SETTING_KEY]: DEFAULT_HONEYPOT_ROLE_RESPONSE_MODE,
};

const defaultHeuristicThreshold = globalSettings.defaultServerSettings.messageThreshold;
const defaultHeuristicTimeframeSeconds = globalSettings.defaultServerSettings.messageTimeframe;
const defaultHeuristicKeywords = [...globalSettings.defaultSuspiciousKeywords];

function hasDefinedValue([, value]: [string, unknown]) {
  return value !== undefined;
}

export class InMemoryServerRepository implements IServerRepository {
  async createIfMissing(guildId: string, data: Partial<Server>): Promise<Server> {
    const current = this.servers.get(guildId);
    return current ? this.cloneServer(current) : this.upsertByGuildId(guildId, data);
  }

  async updateSetupIfUnchanged(
    guildId: string,
    precondition: SetupWritePrecondition | undefined,
    change: SetupStoredChange
  ): Promise<Server | null> {
    const current = this.servers.get(guildId);
    if (
      precondition &&
      (!current ||
        !setupStateMatches(
          parseSetupStoredRecord(current as unknown as Record<string, unknown>),
          precondition
        ))
    )
      return null;
    change = materializeSetupStoredChange(
      parseSetupStoredRecord(
        (current ?? this.buildServer(guildId, {})) as unknown as Record<string, unknown>
      ),
      change
    );
    const settings = { ...current?.settings, ...change.settings };
    for (const key of change.resetSettings ?? []) delete settings[key];
    return this.upsertByGuildId(guildId, {
      ...Object.fromEntries(Object.entries(change.columns ?? {}).filter(hasDefinedValue)),
      settings,
    });
  }

  private servers = new Map<string, Server>();

  private cloneServer(server: Server): Server {
    return {
      ...server,
      settings: { ...server.settings },
      heuristic_suspicious_keywords: [...server.heuristic_suspicious_keywords],
    };
  }

  private buildServer(guildId: string, data: Partial<Server>): Server {
    const now = new Date().toISOString();
    return {
      guild_id: guildId,
      case_role_id: data.case_role_id ?? null,
      admin_channel_id: data.admin_channel_id ?? null,
      verification_channel_id: data.verification_channel_id ?? null,
      admin_notification_role_id: data.admin_notification_role_id ?? null,
      heuristic_message_threshold: data.heuristic_message_threshold ?? defaultHeuristicThreshold,
      heuristic_message_timeframe_seconds:
        data.heuristic_message_timeframe_seconds ?? defaultHeuristicTimeframeSeconds,
      heuristic_suspicious_keywords: data.heuristic_suspicious_keywords?.map(
        (keyword) => keyword
      ) ?? [...defaultHeuristicKeywords],
      created_at: data.created_at ?? now,
      updated_at: data.updated_at ?? now,
      updated_by: data.updated_by ?? null,
      settings: data.settings ?? { ...baseSettings },
      is_active: data.is_active ?? true,
    };
  }

  async findById(id: string): Promise<Server | null> {
    return this.findByGuildId(id);
  }

  async findByGuildId(guildId: string): Promise<Server | null> {
    const server = this.servers.get(guildId);
    return server ? this.cloneServer(server) : null;
  }

  async upsertByGuildId(guildId: string, data: Partial<Server>): Promise<Server> {
    const existing = this.servers.get(guildId);
    const updated = existing
      ? {
          ...existing,
          ...Object.fromEntries(Object.entries(data).filter(hasDefinedValue)),
          settings: data.settings ?? existing.settings,
          heuristic_suspicious_keywords:
            data.heuristic_suspicious_keywords ?? existing.heuristic_suspicious_keywords,
          updated_at: new Date().toISOString(),
        }
      : this.buildServer(guildId, data);
    this.servers.set(guildId, updated);
    return this.cloneServer(updated);
  }

  async upsertSetupConfiguration(
    guildId: string,
    update: ServerSetupConfigurationUpdate
  ): Promise<Server> {
    const existing = this.servers.get(guildId);
    const updated = existing
      ? {
          ...existing,
          case_role_id: update.caseRoleId,
          admin_channel_id: update.adminChannelId,
          verification_channel_id: update.verificationChannelId,
          settings: { ...existing.settings, ...update.settingsPatch },
          is_active: true,
          updated_at: new Date().toISOString(),
        }
      : this.buildServer(guildId, {
          case_role_id: update.caseRoleId,
          admin_channel_id: update.adminChannelId,
          verification_channel_id: update.verificationChannelId,
          settings: { ...update.settingsPatch },
        });
    this.servers.set(guildId, updated);
    return this.cloneServer(updated);
  }

  async updateSettings(guildId: string, settings: Partial<ServerSettings>): Promise<Server | null> {
    const existing = this.servers.get(guildId);
    if (!existing) {
      return null;
    }
    const mergedSettings = {
      ...existing.settings,
      ...settings,
    };
    const updated = {
      ...existing,
      settings: mergedSettings,
      updated_at: new Date().toISOString(),
    };
    this.servers.set(guildId, updated);
    return this.cloneServer(updated);
  }

  async setActive(guildId: string, isActive: boolean): Promise<Server | null> {
    const existing = this.servers.get(guildId);
    if (!existing) {
      return null;
    }
    const updated = {
      ...existing,
      is_active: isActive,
      updated_at: new Date().toISOString(),
    };
    this.servers.set(guildId, updated);
    return this.cloneServer(updated);
  }

  async findAllActive(): Promise<Server[]> {
    return Array.from(this.servers.values())
      .filter((server) => server.is_active)
      .map((server) => this.cloneServer(server));
  }

  async getOrCreateServer(guildId: string): Promise<Server> {
    const existing = await this.findByGuildId(guildId);
    if (existing) {
      return existing;
    }
    return this.upsertByGuildId(guildId, {});
  }
}
