import { replyToConfiguration } from '../configInteractionResponse';
import { MessageFlags } from 'discord.js';
import {
  CASE_RESPONDER_ROLE_IDS_SETTING_KEY,
  CASE_RESPONDER_ROUTING_MODE_SETTING_KEY,
  CASE_RESPONDER_ROUTING_MODES,
  CASE_RESPONDER_THREAD_MEMBER_CAP_SETTING_KEY,
  getCaseResponderSettings,
  isCaseResponderRoutingMode,
  normalizeCaseResponderRoleIds,
} from '../../utils/caseResponderSettings';
import {
  CASE_AUTO_DISMISS_ENABLED_SETTING_KEY,
  CASE_AUTO_DISMISS_INACTIVITY_DAYS_SETTING_KEY,
  CASE_REVIEW_REMINDER_REPEAT_HOURS_SETTING_KEY,
  CASE_REVIEW_REMINDER_STALE_HOURS_SETTING_KEY,
  CASE_REVIEW_REMINDERS_ENABLED_SETTING_KEY,
  CASE_REVIEW_VERY_STALE_DAYS_SETTING_KEY,
} from '../../utils/caseReviewReminderSettings';
import type { ServerSettings } from '../../repositories/types';
import {
  getModerationQueueSettings,
  MODERATION_QUEUE_CHANNEL_ID_SETTING_KEY,
} from '../../utils/moderationQueueSettings';
import { configurationCommand, settingsFailure, type ConfigurationCommand } from './commands';
import {
  formatCaseQueueSettings,
  formatCaseResponderSettings,
  formatCaseReviewReminderSettings,
} from './formatting';
import { updateSettings, executeQueueOperation } from './setup';

export const handleCaseQueueConfigCommand = configurationCommand(
  async (context) => {
    const { deps, interaction, guildId, subcommand } = context;
    switch (subcommand) {
      case 'view': {
        const serverConfig = await deps.configService.getServerConfig(guildId);
        const settings = getModerationQueueSettings(serverConfig.settings);
        await interaction.reply({
          content:
            'Current live moderation queue settings:\n\n' +
            formatCaseQueueSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'set-channel': {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const channel = interaction.options.getChannel('channel', true);
        const updated = await updateSettings(deps, interaction, guildId, 'queue', {
          [MODERATION_QUEUE_CHANNEL_ID_SETTING_KEY]: channel.id,
        });
        await executeQueueOperation(deps, interaction, guildId, 'sync_moderation_queue');
        const settings = getModerationQueueSettings(updated.settings);
        await interaction.editReply({
          content:
            'Updated live moderation queue channel and synced current pending items.\n\n' +
            formatCaseQueueSettings(guildId, settings),
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'clear-channel': {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const deletedCount = await executeQueueOperation(
          deps,
          interaction,
          guildId,
          'clear_moderation_queue'
        );
        const updated = await updateSettings(deps, interaction, guildId, 'queue', {
          [MODERATION_QUEUE_CHANNEL_ID_SETTING_KEY]: null,
        });
        const settings = getModerationQueueSettings(updated.settings);
        await interaction.editReply({
          content:
            `Disabled the live moderation queue and removed ${deletedCount} live queue message(s).\n\n` +
            formatCaseQueueSettings(guildId, settings),
          allowedMentions: { parse: [] },
        });
        return;
      }

      default:
        await replyToConfiguration(interaction, {
          content: 'Unsupported /config case-queue subcommand.',
          flags: MessageFlags.Ephemeral,
        });
    }
  },
  async ({ guildId, interaction }, error) => {
    console.error(`Failed to update live moderation queue settings for guild ${guildId}:`, error);
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({
        content: 'Failed to update live moderation queue settings. Please try again later.',
      });
      return;
    }

    await replyToConfiguration(interaction, {
      content: 'Failed to update live moderation queue settings. Please try again later.',
      flags: MessageFlags.Ephemeral,
    });
  }
);
export const handleCaseStaffConfigCommand = configurationCommand(async (context) => {
  const { deps, interaction, guildId, subcommand } = context;
  switch (subcommand) {
    case 'view': {
      const serverConfig = await deps.configService.getServerConfig(guildId);
      const settings = getCaseResponderSettings(serverConfig.settings);
      await interaction.reply({
        content:
          'Current case responder settings:\n\n' + formatCaseResponderSettings(guildId, settings),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    case 'add-role':
    case 'remove-role': {
      const role = interaction.options.getRole('role', true);
      const serverConfig = await deps.configService.getServerConfig(guildId);
      const currentRoleIds = normalizeCaseResponderRoleIds(
        serverConfig.settings[CASE_RESPONDER_ROLE_IDS_SETTING_KEY]
      );
      const nextRoleIds =
        subcommand === 'add-role'
          ? Array.from(new Set([...currentRoleIds, role.id]))
          : currentRoleIds.filter((roleId) => roleId !== role.id);

      const updated = await updateSettings(deps, interaction, guildId, 'caseStaff', {
        [CASE_RESPONDER_ROLE_IDS_SETTING_KEY]: nextRoleIds,
      });
      const settings = getCaseResponderSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content:
          'Updated case responder roles.\n\n' + formatCaseResponderSettings(guildId, settings),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    case 'set-routing': {
      const mode = interaction.options.getString('mode', true);
      if (!isCaseResponderRoutingMode(mode)) {
        throw new Error(
          `Invalid routing mode. Use one of: ${CASE_RESPONDER_ROUTING_MODES.join(', ')}`
        );
      }

      const updated = await updateSettings(deps, interaction, guildId, 'caseStaff', {
        [CASE_RESPONDER_ROUTING_MODE_SETTING_KEY]: mode,
      });
      const settings = getCaseResponderSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content:
          'Updated case responder routing.\n\n' + formatCaseResponderSettings(guildId, settings),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    case 'set-member-cap': {
      const value = interaction.options.getInteger('value', true);
      const updated = await updateSettings(deps, interaction, guildId, 'caseStaff', {
        [CASE_RESPONDER_THREAD_MEMBER_CAP_SETTING_KEY]: value,
      });
      const settings = getCaseResponderSettings(updated.settings);
      await replyToConfiguration(interaction, {
        content:
          'Updated case responder thread member cap.\n\n' +
          formatCaseResponderSettings(guildId, settings),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    default:
      await replyToConfiguration(interaction, {
        content: 'Unsupported case-staff subcommand.',
        flags: MessageFlags.Ephemeral,
      });
  }
}, settingsFailure('case staff'));
async function saveCaseReviewSetting(
  { deps, interaction, guildId }: ConfigurationCommand,
  changes: ServerSettings,
  message: string
): Promise<void> {
  const updated = await updateSettings(deps, interaction, guildId, 'caseReview', changes);
  await replyToConfiguration(interaction, {
    content: `${message}\n\n${formatCaseReviewReminderSettings(updated.settings)}`,
    flags: MessageFlags.Ephemeral,
  });
}

export const handleCaseReviewConfigCommand = configurationCommand(async (context) => {
  const { deps, interaction, guildId, subcommand } = context;
  switch (subcommand) {
    case 'view': {
      const serverConfig = await deps.configService.getServerConfig(guildId);
      await interaction.reply({
        content:
          'Current case review and admin reminder settings:\n\n' +
          formatCaseReviewReminderSettings(serverConfig.settings),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case 'enable':
    case 'disable': {
      const enabled = subcommand === 'enable';
      await saveCaseReviewSetting(
        context,
        { [CASE_REVIEW_REMINDERS_ENABLED_SETTING_KEY]: enabled },
        `${enabled ? 'Enabled' : 'Disabled'} stale case review reminders.`
      );
      return;
    }

    case 'set-stale-hours':
      await saveCaseReviewSetting(
        context,
        {
          [CASE_REVIEW_REMINDER_STALE_HOURS_SETTING_KEY]: interaction.options.getInteger(
            'hours',
            true
          ),
        },
        'Updated stale case reminder threshold.'
      );
      return;

    case 'set-repeat-hours':
      await saveCaseReviewSetting(
        context,
        {
          [CASE_REVIEW_REMINDER_REPEAT_HOURS_SETTING_KEY]: interaction.options.getInteger(
            'hours',
            true
          ),
        },
        'Updated shared admin reminder repeat interval.'
      );
      return;

    case 'set-very-stale-days':
      await saveCaseReviewSetting(
        context,
        { [CASE_REVIEW_VERY_STALE_DAYS_SETTING_KEY]: interaction.options.getInteger('days', true) },
        'Updated very stale case threshold.'
      );
      return;

    case 'enable-auto-close':
    case 'disable-auto-close': {
      const enabled = subcommand === 'enable-auto-close';
      await saveCaseReviewSetting(
        context,
        { [CASE_AUTO_DISMISS_ENABLED_SETTING_KEY]: enabled },
        enabled
          ? 'Inactive cases now close automatically.'
          : 'Inactive cases no longer close automatically.'
      );
      return;
    }

    case 'set-auto-close-days':
      await saveCaseReviewSetting(
        context,
        {
          [CASE_AUTO_DISMISS_INACTIVITY_DAYS_SETTING_KEY]: interaction.options.getInteger(
            'days',
            true
          ),
        },
        'Updated days without activity before a case closes.'
      );
      return;

    default:
      await replyToConfiguration(interaction, {
        content: 'Unsupported case-review subcommand.',
        flags: MessageFlags.Ephemeral,
      });
  }
}, settingsFailure('case review'));
