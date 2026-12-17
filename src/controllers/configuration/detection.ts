import { replyToConfiguration } from '../configInteractionResponse';
import { MessageFlags } from 'discord.js';
import {
  ADMIN_CASE_OPEN_REQUIRES_REASON_SETTING_KEY,
  AUTO_KICK_MIN_CONFIDENCE_THRESHOLD_SETTING_KEY,
  AUTOMATIC_DETECTION_EXEMPT_MODERATORS_SETTING_KEY,
  DETECTION_RESPONSE_MODE_SETTING_KEY,
  DETECTION_RESPONSE_MODES,
  JOIN_DETECTION_AUTO_KICK_ENABLED_SETTING_KEY,
  JOIN_DETECTION_RESPONSE_MODE_SETTING_KEY,
  MESSAGE_DETECTION_AUTO_KICK_ENABLED_SETTING_KEY,
  MESSAGE_DETECTION_RESPONSE_MODE_SETTING_KEY,
  MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY,
  MODERATOR_BAN_ACTION_REQUIRES_REASON_SETTING_KEY,
  MODERATOR_KICK_ACTION_ENABLED_SETTING_KEY,
  MODERATOR_KICK_ACTION_REQUIRES_REASON_SETTING_KEY,
  OBSERVED_ACTION_KICK_ENABLED_SETTING_KEY,
  OBSERVED_DETECTION_MIN_CONFIDENCE_THRESHOLD_SETTING_KEY,
  OBSERVED_DETECTION_NOTIFICATION_CHANNEL_ID_SETTING_KEY,
  OBSERVED_DETECTION_NOTIFICATION_WINDOW_MINUTES_SETTING_KEY,
  REPORT_INTAKE_AUTO_KICK_ENABLED_SETTING_KEY,
  getDetectionResponseSettings,
  isDetectionResponseMode,
} from '../../utils/detectionResponseSettings';
import { configurationCommand, settingsFailure, type ConfigurationCommand } from './commands';
import { formatDetectionResponseSettings } from './formatting';
import { updateSettings } from './setup';

const detectionToggles = [
  {
    enable: 'moderator-exemption-enable',
    disable: 'moderator-exemption-disable',
    key: AUTOMATIC_DETECTION_EXEMPT_MODERATORS_SETTING_KEY,
    confirmation: 'Updated automatic detection moderator/admin exemption.\n\n',
  },
  {
    enable: 'case-reason-require',
    disable: 'case-reason-optional',
    key: ADMIN_CASE_OPEN_REQUIRES_REASON_SETTING_KEY,
    confirmation: 'Updated staff case-open reason policy.\n\n',
  },
  {
    enable: 'ban-reason-require',
    disable: 'ban-reason-optional',
    key: MODERATOR_BAN_ACTION_REQUIRES_REASON_SETTING_KEY,
    confirmation: 'Updated staff ban reason policy.\n\n',
  },
  {
    enable: 'kick-reason-require',
    disable: 'kick-reason-optional',
    key: MODERATOR_KICK_ACTION_REQUIRES_REASON_SETTING_KEY,
    confirmation: 'Updated staff kick reason policy.\n\n',
  },
  {
    enable: 'ban-action-enable',
    disable: 'ban-action-disable',
    key: MODERATOR_BAN_ACTION_ENABLED_SETTING_KEY,
    confirmation: 'Updated moderator ban action policy.\n\n',
  },
  {
    enable: 'kick-action-enable',
    disable: 'kick-action-disable',
    key: MODERATOR_KICK_ACTION_ENABLED_SETTING_KEY,
    confirmation: 'Updated moderator kick action policy.\n\n',
  },
  {
    enable: 'observed-kick-enable',
    disable: 'observed-kick-disable',
    key: OBSERVED_ACTION_KICK_ENABLED_SETTING_KEY,
    confirmation: 'Updated observed alert kick action policy.\n\n',
  },
] as const;

async function saveDetectionChange(
  { deps, interaction, guildId }: ConfigurationCommand,
  changes: Record<string, unknown>,
  confirmation: string
): Promise<void> {
  const updated = await updateSettings(deps, interaction, guildId, 'detection', changes);
  const settings = getDetectionResponseSettings(updated.settings);
  await replyToConfiguration(interaction, {
    content: confirmation + formatDetectionResponseSettings(guildId, settings),
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

async function unsupportedMode({ interaction }: ConfigurationCommand): Promise<void> {
  await replyToConfiguration(interaction, {
    content: `Unsupported detection response mode. Choose one of: ${DETECTION_RESPONSE_MODES.map((value) => `\`${value}\``).join(', ')}`,
    flags: MessageFlags.Ephemeral,
  });
}

async function updateEventMode(context: ConfigurationCommand): Promise<void> {
  const { interaction, subcommand } = context;
  const event = interaction.options.getString('event', true);
  const mode =
    subcommand === 'clear-event-mode' ? null : interaction.options.getString('mode', true);
  if (event !== 'message' && event !== 'join') {
    throw new Error('Invalid event. Use message or join.');
  }
  if (mode !== null && !isDetectionResponseMode(mode)) return unsupportedMode(context);
  return saveDetectionChange(
    context,
    {
      [event === 'message'
        ? MESSAGE_DETECTION_RESPONSE_MODE_SETTING_KEY
        : JOIN_DETECTION_RESPONSE_MODE_SETTING_KEY]: mode,
    },
    mode === null
      ? `Reset ${event} detection response policy to default.\n\n`
      : `Updated ${event} detection response policy.\n\n`
  );
}

async function updateAutoKick(context: ConfigurationCommand): Promise<void> {
  const { interaction, subcommand } = context;
  const enabled = subcommand === 'auto-kick-enable';
  const source = interaction.options.getString('source', true);
  const sourceSettingKey =
    source === 'message'
      ? MESSAGE_DETECTION_AUTO_KICK_ENABLED_SETTING_KEY
      : source === 'join'
        ? JOIN_DETECTION_AUTO_KICK_ENABLED_SETTING_KEY
        : source === 'report_intake'
          ? REPORT_INTAKE_AUTO_KICK_ENABLED_SETTING_KEY
          : null;

  if (!sourceSettingKey) {
    throw new Error('Invalid auto-kick source. Use message, join, or report_intake.');
  }

  return saveDetectionChange(
    context,
    {
      [sourceSettingKey]: enabled,
    },
    `Updated ${source.replace('_', '-')} auto-kick policy.\n\n`
  );
}

export const handleDetectionConfigCommand = configurationCommand(async (context) => {
  const { deps, interaction, guildId, subcommand } = context;
  switch (subcommand) {
    case 'view': {
      const serverConfig = await deps.configService.getServerConfig(guildId);
      const settings = getDetectionResponseSettings(serverConfig.settings);
      await interaction.reply({
        content:
          'Current automatic detection response policy:\n\n' +
          formatDetectionResponseSettings(guildId, settings),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    case 'set-mode': {
      const mode = interaction.options.getString('mode', true);
      if (!isDetectionResponseMode(mode)) return unsupportedMode(context);
      return saveDetectionChange(
        context,
        {
          [DETECTION_RESPONSE_MODE_SETTING_KEY]: mode,
        },
        'Updated automatic detection response policy.\n\n'
      );
    }
    case 'set-event-mode':
    case 'clear-event-mode':
      return updateEventMode(context);
    case 'set-notification-channel': {
      const channel = interaction.options.getChannel('channel', true);
      return saveDetectionChange(
        context,
        {
          [OBSERVED_DETECTION_NOTIFICATION_CHANNEL_ID_SETTING_KEY]: channel.id,
        },
        'Updated observe-only notification channel.\n\n'
      );
    }
    case 'clear-notification-channel': {
      return saveDetectionChange(
        context,
        {
          [OBSERVED_DETECTION_NOTIFICATION_CHANNEL_ID_SETTING_KEY]: null,
        },
        'Reset observe-only notifications to use the admin channel.\n\n'
      );
    }
    case 'set-notification-threshold': {
      const value = interaction.options.getInteger('value', true);
      return saveDetectionChange(
        context,
        {
          [OBSERVED_DETECTION_MIN_CONFIDENCE_THRESHOLD_SETTING_KEY]: value,
        },
        'Updated observe-only notification threshold.\n\n'
      );
    }
    case 'set-notification-window': {
      const minutes = interaction.options.getInteger('minutes', true);
      return saveDetectionChange(
        context,
        {
          [OBSERVED_DETECTION_NOTIFICATION_WINDOW_MINUTES_SETTING_KEY]: minutes,
        },
        'Updated observe-only notification window.\n\n'
      );
    }
    case 'auto-kick-enable':
    case 'auto-kick-disable': {
      return updateAutoKick(context);
    }
    case 'set-auto-kick-threshold': {
      const value = interaction.options.getInteger('value', true);
      return saveDetectionChange(
        context,
        {
          [AUTO_KICK_MIN_CONFIDENCE_THRESHOLD_SETTING_KEY]: value,
        },
        'Updated auto-kick confidence threshold.\n\n'
      );
    }
    default: {
      const toggle = detectionToggles.find(
        ({ enable, disable }) => subcommand === enable || subcommand === disable
      );
      if (toggle)
        return saveDetectionChange(
          context,
          { [toggle.key]: subcommand === toggle.enable },
          toggle.confirmation
        );
      await replyToConfiguration(interaction, {
        content: 'Unsupported detection subcommand.',
        flags: MessageFlags.Ephemeral,
      });
    }
  }
}, settingsFailure('detection'));
