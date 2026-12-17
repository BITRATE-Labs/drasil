import {
  AuditLogEvent,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  Guild,
  type MessageCreateOptions,
} from 'discord.js';
import { globalConfig } from '../../config/GlobalConfig';
import { type Server } from '../../repositories/types';
import { SetupDiagnosticReport } from '../../services/SetupDiagnosticsService';
import { buildAdminGuildOnboardingUrl } from '../../utils/publicWebLinks';
import { runSerializedGuildSetup } from '../../services/SetupProvisioningService';
import type { EventDependencies } from './dependencies';

const SETUP_NUDGE_SUPPRESSION_MS = 7 * 24 * 60 * 60 * 1000;

const SETUP_WARNING_VALIDATION_PRECHECK_MS = 5 * 60 * 1000;

const SETUP_WARNING_LAST_FINGERPRINT_SETTING_KEY = 'setup_warning_last_fingerprint';

type SetupNudgeSource = 'audit_log_installer' | 'owner';

type SetupNudgeResult = 'sent' | 'dm_failed' | 'no_recipient';

interface SetupNudgeRecipient {
  readonly user: SetupNudgeUser;
  readonly source: SetupNudgeSource;
}

interface SetupNudgeUser {
  readonly id: string;
  readonly bot?: boolean;
  send(content: string | MessageCreateOptions): Promise<unknown>;
}

/**
 * Handle when the bot joins a new guild
 */
export async function handleGuildCreate(deps: EventDependencies, guild: Guild): Promise<void> {
  try {
    console.log(`Bot joined new guild: ${guild.name} (${guild.id})`);

    const { config, verificationChannelWasCreated } = await runSerializedGuildSetup(
      guild.id,
      async () => {
        // Create or refresh configuration inside the same lock as every setup mutation surface.
        let lockedConfig = await deps.configService.getServerConfig(guild.id, {
          failOnReadError: true,
          forceRefresh: true,
        });
        console.log(`Created default configuration for guild: ${guild.name} (${guild.id})`);

        let channelWasCreated = false;
        if (globalConfig.getSettings().autoSetupVerificationChannels) {
          const caseRoleId = lockedConfig.case_role_id;
          if (caseRoleId) {
            const channelId = await deps.notificationManager.setupVerificationChannel(
              guild,
              caseRoleId,
              true,
              () => {
                channelWasCreated = true;
              }
            );
            if (channelId) {
              lockedConfig = { ...lockedConfig, verification_channel_id: channelId };
              console.log(`Set up verification channel for guild: ${guild.name} (${guild.id})`);
            }
          }
        }

        if (lockedConfig.is_active === false) {
          await deps.configService.updateServerConfig(guild.id, { is_active: true });
          lockedConfig = { ...lockedConfig, is_active: true };
        }

        return { config: lockedConfig, verificationChannelWasCreated: channelWasCreated };
      }
    );

    void deps.productAnalyticsService.captureGuildEvent(guild.id, 'guild installed', {
      auto_setup_verification_channels: globalConfig.getSettings().autoSetupVerificationChannels,
      verification_channel_auto_created: verificationChannelWasCreated,
    });

    const finalConfig = await deps.configService.getServerConfig(guild.id).catch(() => config);
    await maybeSendSetupNudge(deps, guild, finalConfig);
  } catch (error) {
    console.error(`Failed to handle new guild ${guild.id}:`, error);
  }
}

export async function handleGuildDelete(deps: EventDependencies, guild: Guild): Promise<void> {
  deps.reportMemberDirectory?.invalidate(guild.id);
  await runSerializedGuildSetup(guild.id, () =>
    deps.configService.updateServerConfig(guild.id, { is_active: false })
  );
}

async function maybeSendSetupNudge(
  deps: EventDependencies,
  guild: Guild,
  config: Server
): Promise<void> {
  if (!isSetupIncomplete(config)) {
    return;
  }

  if (
    !config.settings.setup_nudge_last_recipient_id &&
    wasSetupNudgeRecentlyAttempted(config.settings.setup_nudge_last_attempt_at, null, null)
  ) {
    return;
  }

  const recipient = await resolveSetupNudgeRecipient(deps, guild);
  if (
    wasSetupNudgeRecentlyAttempted(
      config.settings.setup_nudge_last_attempt_at,
      config.settings.setup_nudge_last_recipient_id,
      recipient?.user.id ?? null
    )
  ) {
    return;
  }

  await deliverSetupNotice(deps, guild, recipient, { kind: 'nudge', config });
}

async function deliverSetupNotice(
  deps: EventDependencies,
  guild: Guild,
  recipient: SetupNudgeRecipient | null,
  notice:
    | { kind: 'nudge'; config: Server }
    | { kind: 'warning'; report: SetupDiagnosticReport; fingerprint: string }
): Promise<void> {
  const attemptedAt = new Date().toISOString();
  let result: SetupNudgeResult = 'no_recipient';

  if (recipient) {
    try {
      await recipient.user.send(
        notice.kind === 'nudge'
          ? buildSetupNudgeMessage(guild, notice.config)
          : buildDetectionSetupWarningMessage(guild, notice.report)
      );
      result = 'sent';
    } catch (error) {
      result = 'dm_failed';
      if (notice.kind === 'nudge')
        console.warn(`Failed to DM setup nudge for guild ${guild.id}:`, error);
      else console.warn(`Failed to DM detection setup warning for guild ${guild.id}:`, error);
    }
  }

  try {
    await deps.configService.updateServerSettings(guild.id, {
      setup_nudge_last_attempt_at: attemptedAt,
      setup_nudge_last_recipient_id: recipient?.user.id ?? null,
      setup_nudge_last_result: result,
      setup_nudge_last_source: recipient?.source ?? null,
      ...(notice.kind === 'warning'
        ? { [SETUP_WARNING_LAST_FINGERPRINT_SETTING_KEY]: notice.fingerprint }
        : {}),
    });
  } catch (error) {
    if (notice.kind === 'nudge')
      console.warn(`Failed to record setup nudge metadata for guild ${guild.id}:`, error);
    else console.warn(`Failed to record setup warning metadata for guild ${guild.id}:`, error);
  }
}

export async function maybeSendDetectionSetupWarning(
  deps: EventDependencies,
  guild: Guild,
  knownConfig?: Server,
  knownReport?: SetupDiagnosticReport
): Promise<void> {
  if (!deps.setupDiagnosticsService) {
    return;
  }

  const config = knownConfig ?? (await deps.configService.getServerConfig(guild.id));
  // Detection warnings share setup nudge metadata with guild-join nudges to keep
  // all setup-related DMs under one short burst guard.
  if (
    wasSetupNudgeAttemptedWithin(
      config.settings.setup_nudge_last_attempt_at,
      SETUP_WARNING_VALIDATION_PRECHECK_MS
    )
  ) {
    return;
  }

  const report = knownReport ?? (await deps.setupDiagnosticsService.validateGuildSetup(guild));
  if (report.errorCount === 0) {
    return;
  }

  const fingerprint = createSetupWarningFingerprint(report);
  const recipient = await resolveSetupNudgeRecipient(deps, guild);
  if (
    wasSetupNudgeRecentlyAttempted(
      config.settings.setup_nudge_last_attempt_at,
      config.settings.setup_nudge_last_recipient_id,
      recipient?.user.id ?? null,
      config.settings.setup_warning_last_fingerprint,
      fingerprint
    )
  ) {
    return;
  }

  await deliverSetupNotice(deps, guild, recipient, { kind: 'warning', report, fingerprint });
}

function isSetupIncomplete(config: Server): boolean {
  return (
    config.is_active === false ||
    !config.case_role_id ||
    !config.admin_channel_id ||
    !config.verification_channel_id
  );
}

function wasSetupNudgeRecentlyAttempted(
  lastAttemptAt: string | null | undefined,
  lastRecipientId: string | null | undefined,
  currentRecipientId: string | null,
  lastFingerprint?: string | null,
  currentFingerprint?: string | null
): boolean {
  if ((lastRecipientId ?? null) !== currentRecipientId) {
    return false;
  }

  if (currentFingerprint && lastFingerprint !== currentFingerprint) {
    return false;
  }

  return wasSetupNudgeAttemptedWithin(lastAttemptAt, SETUP_NUDGE_SUPPRESSION_MS);
}

function wasSetupNudgeAttemptedWithin(
  lastAttemptAt: string | null | undefined,
  windowMs: number
): boolean {
  if (!lastAttemptAt) {
    return false;
  }

  const attemptedAtMs = Date.parse(lastAttemptAt);
  if (Number.isNaN(attemptedAtMs)) {
    return false;
  }

  return Date.now() - attemptedAtMs < windowMs;
}

function createSetupWarningFingerprint(report: SetupDiagnosticReport): string {
  return report.issues
    .filter((issue) => issue.severity === 'error')
    .map((issue) => issue.code)
    .sort()
    .join('|');
}

async function resolveSetupNudgeRecipient(
  deps: EventDependencies,
  guild: Guild
): Promise<SetupNudgeRecipient | null> {
  const auditLogInstaller = await resolveAuditLogInstaller(deps, guild);
  if (auditLogInstaller) {
    return auditLogInstaller;
  }

  return resolveOwnerRecipient(guild);
}

async function resolveAuditLogInstaller(
  deps: EventDependencies,
  guild: Guild
): Promise<SetupNudgeRecipient | null> {
  const botUserId = deps.client.user?.id;
  if (!botUserId) {
    return null;
  }

  try {
    const auditLogs = await guild.fetchAuditLogs({
      type: AuditLogEvent.BotAdd,
      limit: 5,
    });
    const installEntry = auditLogs.entries.find(
      (entry) => entry.target?.id === botUserId && entry.executor && !entry.executor.bot
    );

    return installEntry?.executor
      ? { user: installEntry.executor, source: 'audit_log_installer' }
      : null;
  } catch (error) {
    console.warn(`Could not read bot install audit log for guild ${guild.id}:`, error);
    return null;
  }
}

async function resolveOwnerRecipient(guild: Guild): Promise<SetupNudgeRecipient | null> {
  try {
    const owner = await guild.fetchOwner();
    if (owner.user.bot) {
      return null;
    }
    return { user: owner.user, source: 'owner' };
  } catch (error) {
    console.warn(`Could not resolve owner for setup nudge in guild ${guild.id}:`, error);
    return null;
  }
}

function buildSetupNudgeMessage(guild: Guild, config: Server): MessageCreateOptions {
  const onboardingUrl = buildAdminGuildOnboardingUrl(guild.id);
  const setupGuideUrl = 'https://github.com/BASIC-BIT/drasil/blob/main/docs/onboarding.md';
  const completedStepCount = [
    config.admin_channel_id,
    config.case_role_id,
    config.verification_channel_id,
  ].filter(Boolean).length;
  const embed = new EmbedBuilder()
    .setColor(0x4f8cff)
    .setTitle('Welcome to Drasil')
    .setDescription(`Drasil has joined ${guild.name}. Finish a safe setup in about two minutes.`)
    .addFields(
      {
        name: 'Required setup',
        value:
          '1. Choose an admin alerts channel\n2. Choose or create a case role\n3. Choose or create a verification channel',
      },
      {
        name: 'Optional',
        value: 'Add member reporting when you are ready.',
      },
      {
        name: 'Prefer Discord commands?',
        value: 'Run `/config setup admin-channel:<moderator-channel>`, then `/config validate`.',
      }
    )
    .setFooter({
      text: `Setup incomplete - ${completedStepCount} of 3 required steps complete`,
    });
  const buttons = [
    ...(onboardingUrl
      ? [
          new ButtonBuilder()
            .setStyle(ButtonStyle.Link)
            .setLabel('Start guided setup')
            .setURL(onboardingUrl),
        ]
      : []),
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Setup guide').setURL(setupGuideUrl),
  ];
  const components = [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)];

  return { embeds: [embed], components };
}

function buildDetectionSetupWarningMessage(guild: Guild, report: SetupDiagnosticReport): string {
  const topIssues = report.issues
    .filter((issue) => issue.severity === 'error')
    .slice(0, 5)
    .map((issue) => `- ${issue.message}`);

  return [
    `Drasil detected suspicious activity in ${guild.name}, but setup or permissions may prevent the configured response from working.`,
    'No message content is included in this DM.',
    '',
    'Must fix:',
    ...topIssues,
    '',
    'Run `/config validate` in the server for the full checklist.',
    'Run `/config setup admin-channel:<moderator-channel>` to repair core setup.',
  ].join('\n');
}
