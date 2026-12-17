import { replyToConfiguration } from '../configInteractionResponse';
import { MessageFlags } from 'discord.js';
import {
  decodeExpectedTopicsInput,
  EXPECTED_TOPICS_SETTING_KEY,
  getServerContextSettings,
  SERVER_ABOUT_SETTING_KEY,
  VERIFICATION_CONTEXT_SETTING_KEY,
} from '../../utils/serverContextSettings';
import {
  decodeVerificationPromptTemplateInput,
  resolveVerificationPromptTemplate,
  VERIFICATION_PROMPT_TEMPLATE_SETTING_KEY,
} from '../../utils/verificationPromptTemplate';
import {
  getVerificationThreadAnalysisSettings,
  isVerificationAiMaxAction,
  VERIFICATION_AI_MAX_ACTIONS,
  VERIFICATION_AI_MAX_ACTION_SETTING_KEY,
  VERIFICATION_AI_THREAD_ANALYSIS_ENABLED_SETTING_KEY,
  VERIFICATION_AI_THREAD_ANALYSIS_MESSAGE_LIMIT_SETTING_KEY,
} from '../../utils/verificationThreadAnalysisSettings';
import { configurationCommand, settingsFailure, type ConfigurationCommand } from './commands';
import {
  formatVerificationPromptPreview,
  formatServerContextPreview,
  formatVerificationAnalysisSettings,
  formatHeuristicSettings,
  formatKeywordSummary,
} from './formatting';
import { updateSettings, executeSetup, updateHeuristics, resetHeuristics } from './setup';

function decodeOptionalMultilineInput(rawValue: string | null): string | undefined {
  if (rawValue === null) {
    return undefined;
  }

  const decoded = rawValue.replace(/\\n/g, '\n').trim();
  return decoded ? decoded : undefined;
}

async function unsupportedVerificationSetting({
  interaction,
}: ConfigurationCommand): Promise<void> {
  await replyToConfiguration(interaction, {
    content: 'Unsupported verification subcommand.',
    flags: MessageFlags.Ephemeral,
  });
}

async function configurePrompt(context: ConfigurationCommand): Promise<void> {
  const { deps, interaction, guildId, subcommand } = context;
  switch (subcommand) {
    case 'prompt-view': {
      const serverConfig = await deps.configService.getServerConfig(guildId);
      const configuredTemplate = serverConfig.settings[VERIFICATION_PROMPT_TEMPLATE_SETTING_KEY];
      const activeTemplate = resolveVerificationPromptTemplate(configuredTemplate);
      const sourceLabel = configuredTemplate?.trim() ? 'custom' : 'default';

      await interaction.reply({
        content:
          `Verification prompt template (${sourceLabel}):\n\n` +
          `${formatVerificationPromptPreview(activeTemplate)}\n\n` +
          'Placeholders: `{user_mention}`, `{server_name}`',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'prompt-set': {
      const rawTemplate = interaction.options.getString('template', true);
      const template = decodeVerificationPromptTemplateInput(rawTemplate);

      if (!template) {
        await replyToConfiguration(interaction, {
          content: 'Template cannot be empty.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await updateSettings(deps, interaction, guildId, 'verification', {
        verification_prompt_template: template,
      });

      await replyToConfiguration(interaction, {
        content:
          '✅ Updated verification prompt template. ' +
          'Use `{user_mention}` and `{server_name}` placeholders as needed. ' +
          'Run `/config verification prompt-view` to preview the active template.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'prompt-reset': {
      await executeSetup(deps, interaction, guildId, {
        kind: 'update_settings',
        section: 'verification',
        changes: {},
        reset: 'prompt',
      });

      await replyToConfiguration(interaction, {
        content:
          '✅ Reset verification prompt template to default. ' +
          'Run `/config verification prompt-view` to preview it.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    default:
      return unsupportedVerificationSetting(context);
  }
}

async function configureContext(context: ConfigurationCommand): Promise<void> {
  const { deps, interaction, guildId, subcommand } = context;
  switch (subcommand) {
    case 'context-view': {
      const serverConfig = await deps.configService.getServerConfig(guildId);
      const contextSettings = getServerContextSettings(serverConfig.settings);

      await interaction.reply({
        content:
          'Current AI server context:\n\n' +
          `${formatServerContextPreview(guildId, contextSettings)}`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    case 'context-set': {
      const serverAbout = decodeOptionalMultilineInput(
        interaction.options.getString('server-about')
      );
      const verificationContext = decodeOptionalMultilineInput(
        interaction.options.getString('verification-context')
      );
      const expectedTopicsInput = interaction.options.getString('expected-topics');

      const updates: {
        server_about?: string;
        verification_context?: string;
        expected_topics?: string[];
      } = {};
      if (serverAbout !== undefined) {
        updates[SERVER_ABOUT_SETTING_KEY] = serverAbout;
      }
      if (verificationContext !== undefined) {
        updates[VERIFICATION_CONTEXT_SETTING_KEY] = verificationContext;
      }
      if (expectedTopicsInput !== null) {
        const expectedTopics = decodeExpectedTopicsInput(expectedTopicsInput);
        if (expectedTopics.length > 0) {
          updates[EXPECTED_TOPICS_SETTING_KEY] = expectedTopics;
        }
      }

      if (Object.keys(updates).length === 0) {
        await replyToConfiguration(interaction, {
          content: 'Provide at least one server context field to update.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const updated = await updateSettings(deps, interaction, guildId, 'verification', updates);
      const contextSettings = getServerContextSettings(updated.settings);

      await replyToConfiguration(interaction, {
        content:
          '✅ Updated AI server context.\n\n' +
          `${formatServerContextPreview(guildId, contextSettings)}`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    case 'context-reset': {
      await executeSetup(deps, interaction, guildId, {
        kind: 'update_settings',
        section: 'verification',
        changes: {},
        reset: 'context',
      });

      await replyToConfiguration(interaction, {
        content: '✅ Reset AI server context to defaults.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    default:
      return unsupportedVerificationSetting(context);
  }
}

export const handleVerificationConfigCommand = configurationCommand(async (context) => {
  const { deps, interaction, guildId, subcommand } = context;
  switch (subcommand) {
    case 'analysis-view': {
      const serverConfig = await deps.configService.getServerConfig(guildId);
      const analysisSettings = getVerificationThreadAnalysisSettings(serverConfig.settings);

      await interaction.reply({
        content:
          'Verification reply AI analysis settings:\n\n' +
          `${formatVerificationAnalysisSettings(analysisSettings)}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'analysis-enable': {
      const updated = await updateSettings(deps, interaction, guildId, 'verification', {
        [VERIFICATION_AI_THREAD_ANALYSIS_ENABLED_SETTING_KEY]: true,
      });
      const analysisSettings = getVerificationThreadAnalysisSettings(updated.settings);

      await replyToConfiguration(interaction, {
        content:
          '✅ Enabled verification reply AI analysis.\n\n' +
          `${formatVerificationAnalysisSettings(analysisSettings)}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'analysis-disable': {
      const updated = await updateSettings(deps, interaction, guildId, 'verification', {
        [VERIFICATION_AI_THREAD_ANALYSIS_ENABLED_SETTING_KEY]: false,
      });
      const analysisSettings = getVerificationThreadAnalysisSettings(updated.settings);

      await replyToConfiguration(interaction, {
        content:
          '✅ Disabled verification reply AI analysis.\n\n' +
          `${formatVerificationAnalysisSettings(analysisSettings)}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'analysis-set-limit': {
      const value = interaction.options.getInteger('value', true);
      const updated = await updateSettings(deps, interaction, guildId, 'verification', {
        [VERIFICATION_AI_THREAD_ANALYSIS_MESSAGE_LIMIT_SETTING_KEY]: value,
      });
      const analysisSettings = getVerificationThreadAnalysisSettings(updated.settings);

      await replyToConfiguration(interaction, {
        content:
          '✅ Updated verification reply AI analysis message limit.\n\n' +
          `${formatVerificationAnalysisSettings(analysisSettings)}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'analysis-set-max-action': {
      const action = interaction.options.getString('action', true);
      if (!isVerificationAiMaxAction(action)) {
        throw new Error(
          `Invalid verification AI max action. Use one of: ${VERIFICATION_AI_MAX_ACTIONS.join(', ')}`
        );
      }
      const updated = await updateSettings(deps, interaction, guildId, 'verification', {
        [VERIFICATION_AI_MAX_ACTION_SETTING_KEY]: action,
      });
      const analysisSettings = getVerificationThreadAnalysisSettings(updated.settings);

      await replyToConfiguration(interaction, {
        content:
          '✅ Updated verification reply AI max action.\n\n' +
          `${formatVerificationAnalysisSettings(analysisSettings)}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    default:
      if (subcommand.startsWith('prompt-')) return configurePrompt(context);
      if (subcommand.startsWith('context-')) return configureContext(context);
      return unsupportedVerificationSetting(context);
  }
}, settingsFailure('verification'));
export const handleHeuristicConfigCommand = configurationCommand(
  async (context) => {
    const { deps, interaction, guildId, subcommand } = context;
    switch (subcommand) {
      case 'view': {
        const settings = await deps.configService.getHeuristicSettings(guildId);
        await interaction.reply({
          content: `Current heuristic settings:\n${formatHeuristicSettings(settings)}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'set-threshold': {
        const value = interaction.options.getInteger('value', true);
        const settings = await updateHeuristics(deps, interaction, guildId, {
          messageThreshold: value,
        });
        await replyToConfiguration(interaction, {
          content: `✅ Updated heuristic threshold.\n${formatHeuristicSettings(settings)}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'set-timeframe': {
        const value = interaction.options.getInteger('value', true);
        const settings = await updateHeuristics(deps, interaction, guildId, {
          timeframeSeconds: value,
        });
        await replyToConfiguration(interaction, {
          content: `✅ Updated heuristic timeframe.\n${formatHeuristicSettings(settings)}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'keywords-list': {
        const settings = await deps.configService.getHeuristicSettings(guildId);
        await interaction.reply({
          content: `Suspicious keywords (${settings.suspiciousKeywords.length}): ${formatKeywordSummary(
            settings.suspiciousKeywords
          )}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'keywords-add': {
        const keyword = interaction.options.getString('keyword', true).trim();
        if (!keyword) {
          await replyToConfiguration(interaction, {
            content: 'Keyword cannot be empty.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const current = await deps.configService.getHeuristicSettings(guildId);
        const settings = await updateHeuristics(deps, interaction, guildId, {
          suspiciousKeywords: [...current.suspiciousKeywords, keyword],
        });
        await replyToConfiguration(interaction, {
          content: `✅ Added suspicious keyword.\n${formatHeuristicSettings(settings)}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'keywords-remove': {
        const keyword = interaction.options.getString('keyword', true).trim().toLowerCase();
        if (!keyword) {
          await replyToConfiguration(interaction, {
            content: 'Keyword cannot be empty.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const current = await deps.configService.getHeuristicSettings(guildId);
        const remaining = current.suspiciousKeywords.filter((existing) => existing !== keyword);

        if (remaining.length === current.suspiciousKeywords.length) {
          await replyToConfiguration(interaction, {
            content: `Keyword \`${keyword}\` is not in the configured list.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const settings = await updateHeuristics(deps, interaction, guildId, {
          suspiciousKeywords: remaining,
        });
        await replyToConfiguration(interaction, {
          content: `✅ Removed suspicious keyword.\n${formatHeuristicSettings(settings)}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'keywords-reset': {
        const settings = await resetHeuristics(deps, interaction, guildId, 'keywords');
        await replyToConfiguration(interaction, {
          content: `✅ Reset suspicious keywords to defaults.\n${formatHeuristicSettings(settings)}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'reset': {
        const settings = await resetHeuristics(deps, interaction, guildId, 'all');
        await replyToConfiguration(interaction, {
          content: `✅ Reset all heuristic settings to defaults.\n${formatHeuristicSettings(settings)}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      default:
        await replyToConfiguration(interaction, {
          content: 'Unsupported heuristic subcommand.',
          flags: MessageFlags.Ephemeral,
        });
    }
  },
  async ({ interaction }, error) => {
    const errorMessage =
      error instanceof Error
        ? error.message
        : 'An error occurred while updating heuristic settings.';
    await replyToConfiguration(interaction, {
      content: `Failed to update heuristic settings: ${errorMessage}`,
      flags: MessageFlags.Ephemeral,
    });
  }
);
