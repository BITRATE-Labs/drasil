import { HeuristicSettings } from '../../config/ConfigService';
import { ANALYTICS_CONSENT_LEVELS, getAnalyticsSettings } from '../../utils/analyticsSettings';
import { getCaseResponderSettings } from '../../utils/caseResponderSettings';
import {
  CASE_AUTO_DISMISS_WARNING_DAYS,
  getCaseAutoDismissSettings,
  getCaseReviewReminderSettings,
} from '../../utils/caseReviewReminderSettings';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import { getReportAiSettings } from '../../utils/reportAiSettings';
import { getReportIntakeSettings } from '../../utils/reportIntakeSettings';
import { getRoleQuarantineSettings } from '../../utils/roleQuarantineSettings';
import { getRoleGateSettings } from '../../utils/roleGateSettings';
import { getModerationQueueSettings } from '../../utils/moderationQueueSettings';
import { getManualIntakeSettings } from '../../utils/manualIntakeSettings';
import { getServerContextSettings, hasServerContext } from '../../utils/serverContextSettings';
import { truncatePreview } from '../../utils/textPreview';
import { getUserReportSettings } from '../../utils/userReportSettings';
import { getVerificationThreadAnalysisSettings } from '../../utils/verificationThreadAnalysisSettings';
import type { ServerSettings } from '../../repositories/types';
import type { ConfigurationDependencies } from './dependencies';

export function formatKeywordSummary(keywords: readonly string[]): string {
  if (keywords.length === 0) {
    return '(none configured)';
  }

  const preview = keywords
    .slice(0, 20)
    .map((keyword) => `\`${keyword}\``)
    .join(', ');
  if (keywords.length <= 20) {
    return preview;
  }

  return `${preview}, ... (+${keywords.length - 20} more)`;
}

export function formatHeuristicSettings(settings: HeuristicSettings): string {
  const timeframeSeconds = settings.timeWindowMs / 1000;
  return [
    `Threshold: \`${settings.messageThreshold}\` messages`,
    `Timeframe: \`${timeframeSeconds}\` seconds`,
    `Keywords (${settings.suspiciousKeywords.length}): ${formatKeywordSummary(settings.suspiciousKeywords)}`,
  ].join('\n');
}

export function formatDetectionResponseSettings(
  guildId: string,
  settings: ReturnType<typeof getDetectionResponseSettings>
): string {
  return [
    `Mode: \`${settings.mode}\``,
    `Message mode: \`${settings.messageMode}\``,
    `Join mode: \`${settings.joinMode}\``,
    `Moderator/admin exemption: \`${settings.automaticDetectionExemptModerators ? 'enabled' : 'disabled'}\``,
    `Observed notification channel: ${settings.observedNotificationChannelId ? `<#${settings.observedNotificationChannelId}>` : '`admin_channel_id` fallback'}`,
    `Observed notification threshold: \`${settings.observedMinConfidenceThreshold}%\``,
    `Observed notification window: \`${settings.observedNotificationWindowMinutes} minutes\``,
    `Case reason required: \`${settings.adminCaseOpenRequiresReason ? 'yes' : 'no'}\``,
    `Ban reason required: \`${settings.moderatorBanActionRequiresReason ? 'yes' : 'no'}\``,
    `Kick reason required: \`${settings.moderatorKickActionRequiresReason ? 'yes' : 'no'}\``,
    `Moderator ban action enabled: \`${settings.moderatorBanActionEnabled ? 'yes' : 'no'}\``,
    `Moderator kick action enabled: \`${settings.moderatorKickActionEnabled ? 'yes' : 'no'}\``,
    `Observed kick action enabled: \`${settings.observedActionKickEnabled ? 'yes' : 'no'}\``,
    `Message auto-kick: \`${settings.messageDetectionAutoKickEnabled ? 'enabled' : 'disabled'}\``,
    `Join auto-kick: \`${settings.joinDetectionAutoKickEnabled ? 'enabled' : 'disabled'}\``,
    `Report-intake auto-kick: \`${settings.reportIntakeAutoKickEnabled ? 'enabled' : 'disabled'}\``,
    `Auto-kick threshold: \`${settings.autoKickMinConfidenceThreshold}%\``,
    `Guild ID: \`${guildId}\``,
  ].join('\n');
}

export function formatReportIntakeSettings(
  settings: ReturnType<typeof getReportIntakeSettings>
): string {
  return [`Confirmed report intake response: \`${settings.confirmedResponseMode}\``].join('\n');
}

export function formatManualIntakeSettings(
  guildId: string,
  settings: ReturnType<typeof getManualIntakeSettings>
): string {
  return [
    `Status: \`${settings.enabled ? 'enabled' : 'disabled'}\``,
    `Trigger role: ${settings.roleId ? `<@&${settings.roleId}>` : '`none`'}`,
    `Grace period: \`${settings.gracePeriodSeconds} seconds\``,
    'Action: `open moderation case and apply case role`',
    `Guild ID: \`${guildId}\``,
  ].join('\n');
}

export function formatUserReportSettings(
  guildId: string,
  settings: ReturnType<typeof getUserReportSettings>
): string {
  return [
    `Report reason required: \`${settings.reasonRequired ? 'yes' : 'no'}\``,
    `External reports: \`${settings.externalResponseMode}\``,
    `Guild ID: \`${guildId}\``,
  ].join('\n');
}

export function formatAnalyticsSettings(
  deps: ConfigurationDependencies,
  guildId: string,
  settings: ReturnType<typeof getAnalyticsSettings>
): string {
  const runtimeStatus = deps.productAnalyticsService.getStatus();
  const runtimeLine = runtimeStatus.configured
    ? `PostHog export: \`configured\` (${runtimeStatus.host}, environment: \`${runtimeStatus.environment ?? 'unknown'}\`)`
    : `PostHog export: \`inactive\` (${runtimeStatus.reason ?? 'not configured'})`;

  return [
    `Sharing level: \`${settings.consentLevel}\``,
    runtimeLine,
    'Anonymous shares hashed IDs and aggregate event properties only.',
    'Full may include raw Discord IDs for future cross-network verification features.',
    `Available levels: ${ANALYTICS_CONSENT_LEVELS.map((level) => `\`${level}\``).join(', ')}`,
    `Guild ID: \`${guildId}\``,
  ].join('\n');
}

export function formatCaseResponderSettings(
  guildId: string,
  settings: ReturnType<typeof getCaseResponderSettings>
): string {
  return [
    `Responder roles: ${settings.roleIds.length ? settings.roleIds.map((roleId) => `<@&${roleId}>`).join(', ') : '`none`'}`,
    `Routing mode: \`${settings.routingMode}\``,
    `Thread member cap: \`${settings.threadMemberCap}\``,
    `Guild ID: \`${guildId}\``,
  ].join('\n');
}

export function formatCaseQueueSettings(
  guildId: string,
  settings: ReturnType<typeof getModerationQueueSettings>
): string {
  return [
    `Queue channel: ${settings.channelId ? `<#${settings.channelId}>` : '`disabled`'}`,
    `Guild ID: \`${guildId}\``,
  ].join('\n');
}

export function formatRoleQuarantineSettings(
  guildId: string,
  settings: ReturnType<typeof getRoleQuarantineSettings>
): string {
  return [
    `Mode: \`${settings.mode}\``,
    `Exempt roles: ${settings.exemptRoleIds.length ? settings.exemptRoleIds.map((roleId) => `<@&${roleId}>`).join(', ') : '`none`'}`,
    'On mode removes all removable non-exempt roles while applying the case role and restores them additively when the case resolves.',
    'Privileged, managed, bot-managed, and above-Drasil roles are always skipped.',
    `Guild ID: \`${guildId}\``,
  ].join('\n');
}

export function formatRoleGateSettings(
  guildId: string,
  settings: ReturnType<typeof getRoleGateSettings>
): string {
  return [
    `Enabled: \`${settings.enabled ? 'yes' : 'no'}\``,
    `Honeypot role: ${settings.honeypotRoleId ? `<@&${settings.honeypotRoleId}>` : '`none`'}`,
    `Member access role: ${settings.memberAccessRoleId ? `<@&${settings.memberAccessRoleId}>` : '`none`'}`,
    `Honeypot response: \`${settings.honeypotResponseMode}\``,
    'Verify and close-no-action clean up configured role-gate roles as part of the confirmed action.',
    `Guild ID: \`${guildId}\``,
  ].join('\n');
}

export function formatReportAiSettings(settings: ReturnType<typeof getReportAiSettings>): string {
  return [
    `Enabled: \`${settings.enabled ? 'yes' : 'no'}\``,
    `Analyze text: \`${settings.analyzeText ? 'yes' : 'no'}\``,
    `Analyze images: \`${settings.analyzeImages ? 'yes' : 'no'}\``,
    `Max recommended action: \`${settings.maxAction}\``,
    `Open-case threshold: \`${Math.round(settings.openCaseThreshold * 100)}%\``,
    `Max images: \`${settings.maxImages}\``,
    `Max image size: \`${Math.round(settings.maxImageBytes / (1024 * 1024))} MB\``,
  ].join('\n');
}

export function formatVerificationPromptPreview(template: string): string {
  return truncatePreview(template, 1200);
}

export function formatServerContextPreview(
  guildId: string,
  settings: ReturnType<typeof getServerContextSettings>
): string {
  if (!hasServerContext(settings)) {
    return `Guild ID: \`${guildId}\`\nNo server-specific AI context configured.`;
  }

  const lines: string[] = [];
  if (settings.serverAbout) {
    lines.push(formatMultilinePreviewField('Server description', settings.serverAbout));
  }
  if (settings.verificationContext) {
    lines.push(
      formatMultilinePreviewField('Legitimate member context', settings.verificationContext)
    );
  }
  if (settings.expectedTopics.length > 0) {
    lines.push(
      `Expected topics (${settings.expectedTopics.length}): ${settings.expectedTopics.map((topic) => `\`${topic}\``).join(', ')}`
    );
  }

  lines.push(`Guild ID: \`${guildId}\``);
  return truncatePreview(lines.join('\n'), 1800);
}

function formatMultilinePreviewField(label: string, value: string): string {
  const [firstLine, ...remainingLines] = value.split('\n');
  if (remainingLines.length === 0) {
    return `${label}: ${firstLine}`;
  }

  return [`${label}: ${firstLine}`, ...remainingLines.map((line) => `  ${line}`)].join('\n');
}

export function formatVerificationAnalysisSettings(
  settings: ReturnType<typeof getVerificationThreadAnalysisSettings>
): string {
  return [
    `Enabled: \`${settings.enabled ? 'yes' : 'no'}\``,
    `Message limit: \`${settings.messageLimit}\``,
    `Max recommended action: \`${settings.maxAction}\``,
    `Restrict threshold: \`${Math.round(settings.restrictThreshold * 100)}%\``,
  ].join('\n');
}

export function formatCaseReviewReminderSettings(serverSettings: ServerSettings): string {
  const settings = getCaseReviewReminderSettings(serverSettings);
  const autoDismiss = getCaseAutoDismissSettings(serverSettings);
  return [
    `Case review enabled: \`${settings.enabled ? 'yes' : 'no'}\``,
    `Stale threshold: \`${settings.staleHours}h\``,
    `Admin reminder repeat interval: \`${settings.repeatHours}h\``,
    `Very stale threshold: \`${settings.veryStaleDays}d\``,
    'One admin post prioritizes failed actions, replies, evidence and due decisions. Waiting cases alone do not ping staff.',
    'Review next opens the highest priority case. Open queue includes scheduled reviews and their owners.',
    'Membership screening has its own enable setting and shares the admin post.',
    'Member reminders repeat every 24h until a reply or the very-stale threshold.',
    `Close inactive cases automatically: \`${autoDismiss.enabled ? 'yes' : 'no'}\``,
    `Days without activity before a case closes: \`${autoDismiss.inactivityDays}d\``,
    `Staff are warned ${CASE_AUTO_DISMISS_WARNING_DAYS} days before in the daily moderation reminder. A reply in the case thread or any case action keeps the case open.`,
  ].join('\n');
}
