import { replyToConfiguration } from '../configInteractionResponse';
import { MessageFlags } from 'discord.js';
import {
  ANALYTICS_CONSENT_LEVELS,
  ANALYTICS_CONSENT_SETTING_KEY,
  getAnalyticsSettings,
  isAnalyticsConsentLevel,
} from '../../utils/analyticsSettings';
import {
  getReportAiSettings,
  isReportAiMaxAction,
  REPORT_AI_ANALYZE_IMAGES_SETTING_KEY,
  REPORT_AI_ANALYZE_TEXT_SETTING_KEY,
  REPORT_AI_MAX_ACTIONS,
  REPORT_AI_MAX_ACTION_SETTING_KEY,
  REPORT_AI_MAX_IMAGE_BYTES_SETTING_KEY,
  REPORT_AI_MAX_IMAGES_SETTING_KEY,
  REPORT_AI_TRIAGE_ENABLED_SETTING_KEY,
} from '../../utils/reportAiSettings';
import {
  getReportIntakeSettings,
  isReportIntakeConfirmedResponseMode,
  REPORT_INTAKE_CONFIRMED_RESPONSE_MODE_SETTING_KEY,
  REPORT_INTAKE_CONFIRMED_RESPONSE_MODES,
} from '../../utils/reportIntakeSettings';
import {
  getUserReportSettings,
  isUserReportExternalResponseMode,
  USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY,
  USER_REPORT_EXTERNAL_RESPONSE_MODES,
  USER_REPORT_REASON_REQUIRED_SETTING_KEY,
} from '../../utils/userReportSettings';
import { configurationCommand, settingsFailure, type ConfigurationCommand } from './commands';
import {
  formatUserReportSettings,
  formatReportIntakeSettings,
  formatReportAiSettings,
  formatAnalyticsSettings,
} from './formatting';
import { updateSettings } from './setup';

async function unsupportedReportSetting({ interaction }: ConfigurationCommand): Promise<void> {
  await replyToConfiguration(interaction, {
    content: 'Unsupported report subcommand.',
    flags: MessageFlags.Ephemeral,
  });
}

async function configureReportAnalysis(context: ConfigurationCommand): Promise<void> {
  const { deps, interaction, guildId, subcommand } = context;
  switch (subcommand) {
    case 'ai-view': {
      const serverConfig = await deps.configService.getServerConfig(guildId);
      const settings = getReportAiSettings(serverConfig.settings);
      await interaction.reply({
        content: 'AI report triage settings:\n\n' + formatReportAiSettings(settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'ai-enable':
    case 'ai-disable': {
      const enabled = subcommand === 'ai-enable';
      const updated = await updateSettings(deps, interaction, guildId, 'report', {
        [REPORT_AI_TRIAGE_ENABLED_SETTING_KEY]: enabled,
      });
      const settings = getReportAiSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content:
          `${enabled ? 'Enabled' : 'Disabled'} AI report triage.\n\n` +
          formatReportAiSettings(settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'ai-text-enable':
    case 'ai-text-disable': {
      const enabled = subcommand === 'ai-text-enable';
      const updated = await updateSettings(deps, interaction, guildId, 'report', {
        [REPORT_AI_ANALYZE_TEXT_SETTING_KEY]: enabled,
      });
      const settings = getReportAiSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content:
          `${enabled ? 'Enabled' : 'Disabled'} AI report text analysis.\n\n` +
          formatReportAiSettings(settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'ai-images-enable':
    case 'ai-images-disable': {
      const enabled = subcommand === 'ai-images-enable';
      const updated = await updateSettings(deps, interaction, guildId, 'report', {
        [REPORT_AI_ANALYZE_IMAGES_SETTING_KEY]: enabled,
      });
      const settings = getReportAiSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content:
          `${enabled ? 'Enabled' : 'Disabled'} AI report image analysis.\n\n` +
          formatReportAiSettings(settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'ai-set-max-action': {
      const action = interaction.options.getString('action', true);
      if (!isReportAiMaxAction(action)) {
        throw new Error(
          `Invalid AI report max action. Use one of: ${REPORT_AI_MAX_ACTIONS.join(', ')}`
        );
      }
      const updated = await updateSettings(deps, interaction, guildId, 'report', {
        [REPORT_AI_MAX_ACTION_SETTING_KEY]: action,
      });
      const settings = getReportAiSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content: 'Updated AI report triage max action.\n\n' + formatReportAiSettings(settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'ai-set-max-images': {
      const value = interaction.options.getInteger('value', true);
      const updated = await updateSettings(deps, interaction, guildId, 'report', {
        [REPORT_AI_MAX_IMAGES_SETTING_KEY]: value,
      });
      const settings = getReportAiSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content: 'Updated AI report triage max images.\n\n' + formatReportAiSettings(settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'ai-set-max-image-mb': {
      const value = interaction.options.getInteger('value', true);
      const updated = await updateSettings(deps, interaction, guildId, 'report', {
        [REPORT_AI_MAX_IMAGE_BYTES_SETTING_KEY]: value * 1024 * 1024,
      });
      const settings = getReportAiSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content: 'Updated AI report triage max image size.\n\n' + formatReportAiSettings(settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    default:
      return unsupportedReportSetting(context);
  }
}

export const handleReportConfigCommand = configurationCommand(async (context) => {
  const { deps, interaction, guildId, subcommand } = context;
  switch (subcommand) {
    case 'view': {
      const serverConfig = await deps.configService.getServerConfig(guildId);
      const settings = getUserReportSettings(serverConfig.settings);
      const intakeSettings = getReportIntakeSettings(serverConfig.settings);
      const aiSettings = getReportAiSettings(serverConfig.settings);
      await interaction.reply({
        content:
          'Current user report settings:\n\n' +
          formatUserReportSettings(guildId, settings) +
          '\n\nReport intake:\n' +
          formatReportIntakeSettings(intakeSettings) +
          '\n\nAI report triage:\n' +
          formatReportAiSettings(aiSettings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'reason-require':
    case 'reason-optional': {
      const required = subcommand === 'reason-require';
      const updated = await updateSettings(deps, interaction, guildId, 'report', {
        [USER_REPORT_REASON_REQUIRED_SETTING_KEY]: required,
      });
      const settings = getUserReportSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content: 'Updated user report settings.\n\n' + formatUserReportSettings(guildId, settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'external-reports': {
      const mode = interaction.options.getString('mode', true);
      if (!isUserReportExternalResponseMode(mode)) {
        throw new Error(
          `Invalid external report mode. Use one of: ${USER_REPORT_EXTERNAL_RESPONSE_MODES.join(', ')}`
        );
      }
      const updated = await updateSettings(deps, interaction, guildId, 'report', {
        [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: mode,
      });
      const settings = getUserReportSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content: 'Updated user report settings.\n\n' + formatUserReportSettings(guildId, settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'intake-confirmed-response': {
      const mode = interaction.options.getString('mode', true);
      if (!isReportIntakeConfirmedResponseMode(mode)) {
        throw new Error(
          `Invalid report intake response mode. Use one of: ${REPORT_INTAKE_CONFIRMED_RESPONSE_MODES.join(', ')}`
        );
      }
      const updated = await updateSettings(deps, interaction, guildId, 'report', {
        [REPORT_INTAKE_CONFIRMED_RESPONSE_MODE_SETTING_KEY]: mode,
      });
      const settings = getReportIntakeSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content:
          'Updated report intake response settings.\n\n' + formatReportIntakeSettings(settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    default:
      return subcommand.startsWith('ai-')
        ? configureReportAnalysis(context)
        : unsupportedReportSetting(context);
  }
}, settingsFailure('report'));
export const handleAnalyticsConfigCommand = configurationCommand(
  async (context) => {
    const { deps, interaction, guildId, subcommand } = context;
    switch (subcommand) {
      case 'view': {
        const serverConfig = await deps.configService.getServerConfig(guildId);
        const settings = getAnalyticsSettings(serverConfig.settings);
        await interaction.reply({
          content:
            'Current product analytics sharing settings:\n\n' +
            formatAnalyticsSettings(deps, guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'set-level': {
        const level = interaction.options.getString('level', true);
        if (!isAnalyticsConsentLevel(level)) {
          throw new Error(
            `Invalid analytics sharing level. Use one of: ${ANALYTICS_CONSENT_LEVELS.join(', ')}`
          );
        }

        const currentConfig = await deps.configService.getServerConfig(guildId);
        const previousSettings = getAnalyticsSettings(currentConfig.settings);
        const updated = await updateSettings(deps, interaction, guildId, 'analytics', {
          [ANALYTICS_CONSENT_SETTING_KEY]: level,
        });
        const settings = getAnalyticsSettings(updated.settings);

        if (settings.consentLevel !== 'off') {
          void deps.productAnalyticsService.captureGuildEvent(
            guildId,
            'analytics consent updated',
            {
              previous_consent_level: previousSettings.consentLevel,
              new_consent_level: settings.consentLevel,
            },
            { moderatorId: interaction.user.id }
          );
        }

        await replyToConfiguration(interaction, {
          content:
            'Updated product analytics sharing settings.\n\n' +
            formatAnalyticsSettings(deps, guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      default:
        await replyToConfiguration(interaction, {
          content: 'Unsupported analytics subcommand.',
          flags: MessageFlags.Ephemeral,
        });
    }
  },
  async ({ interaction }, error) => {
    const errorMessage =
      error instanceof Error
        ? error.message
        : 'An error occurred while processing analytics settings.';
    const errorResponse = {
      content: `Failed to process analytics settings: ${errorMessage}`,
      flags: MessageFlags.Ephemeral,
    } as const;

    try {
      await replyToConfiguration(interaction, errorResponse);
    } catch (replyError) {
      console.warn('Failed to send analytics settings error response:', replyError);
    }
  }
);
