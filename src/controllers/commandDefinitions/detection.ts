import {
  type SlashCommandSubcommandGroupBuilder,
  ChannelType,
  type SlashCommandStringOption,
} from 'discord.js';
import {
  MAX_AUTO_KICK_CONFIDENCE_THRESHOLD,
  MIN_AUTO_KICK_CONFIDENCE_THRESHOLD,
} from '../../utils/detectionResponseSettings';

export function configureHeuristic(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('heuristic')
    .setDescription('Manage heuristic detection settings')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View the current heuristic configuration')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-threshold')
        .setDescription('Set the message threshold for frequency detection')
        .addIntegerOption((option) =>
          option
            .setName('value')
            .setDescription('Messages allowed in the configured timeframe (1-100)')
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(100)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-timeframe')
        .setDescription('Set the timeframe in seconds for frequency detection')
        .addIntegerOption((option) =>
          option
            .setName('value')
            .setDescription('Timeframe in seconds (1-600)')
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(600)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('keywords-list').setDescription('List configured suspicious keywords')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('keywords-add')
        .setDescription('Add a suspicious keyword')
        .addStringOption((option) =>
          option.setName('keyword').setDescription('Keyword or phrase to add').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('keywords-remove')
        .setDescription('Remove a suspicious keyword')
        .addStringOption((option) =>
          option.setName('keyword').setDescription('Keyword or phrase to remove').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('keywords-reset').setDescription('Reset suspicious keywords to defaults')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('reset').setDescription('Reset all heuristic settings to defaults')
    );
}

function responseMode(option: SlashCommandStringOption): SlashCommandStringOption {
  return option
    .setName('mode')
    .setDescription('off, record_only, notify_only, or open_case')
    .setRequired(true)
    .addChoices(
      { name: 'Off', value: 'off' },
      { name: 'Record only', value: 'record_only' },
      { name: 'Notify only', value: 'notify_only' },
      { name: 'Open case', value: 'restrict' }
    );
}

function eventChoice(
  option: SlashCommandStringOption,
  description: string
): SlashCommandStringOption {
  return option
    .setName('event')
    .setDescription(description)
    .setRequired(true)
    .addChoices({ name: 'Message send', value: 'message' }, { name: 'Server join', value: 'join' });
}

function autoKickSource(
  option: SlashCommandStringOption,
  description: string
): SlashCommandStringOption {
  return option
    .setName('source')
    .setDescription(description)
    .setRequired(true)
    .addChoices(
      { name: 'Message detections', value: 'message' },
      { name: 'Join detections', value: 'join' },
      { name: 'Confirmed report intake', value: 'report_intake' }
    );
}

export function configureDetection(
  group: SlashCommandSubcommandGroupBuilder
): SlashCommandSubcommandGroupBuilder {
  return group
    .setName('detection')
    .setDescription('Manage automatic detection response policy')
    .addSubcommand((subcommand) =>
      subcommand.setName('view').setDescription('View the current detection response policy')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-mode')
        .setDescription('Set how automatic detections are handled')
        .addStringOption(responseMode)
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-event-mode')
        .setDescription('Override detection response for message or join events')
        .addStringOption((option) => eventChoice(option, 'Event type to override'))
        .addStringOption(responseMode)
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('clear-event-mode')
        .setDescription('Use the default detection response for message or join events')
        .addStringOption((option) => eventChoice(option, 'Event type to reset'))
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-notification-channel')
        .setDescription('Set the observe-only notification channel')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Channel for notify-only detection alerts')
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('clear-notification-channel')
        .setDescription('Use the admin channel for observe-only detection alerts')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-notification-threshold')
        .setDescription('Set minimum confidence for observe-only notifications')
        .addIntegerOption((option) =>
          option
            .setName('value')
            .setDescription('Minimum confidence percentage (0-100)')
            .setRequired(true)
            .setMinValue(0)
            .setMaxValue(100)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-notification-window')
        .setDescription('Set how long repeated detections update one alert')
        .addIntegerOption((option) =>
          option
            .setName('minutes')
            .setDescription('Notification coalescing window in minutes (1-1440)')
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(1440)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('moderator-exemption-enable')
        .setDescription('Skip automatic detection for members with moderation permissions')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('moderator-exemption-disable')
        .setDescription('Allow automatic detection scans for members with moderation permissions')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('case-reason-require')
        .setDescription('Require a reason when staff open a case')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('case-reason-optional')
        .setDescription('Allow staff to open cases without a reason')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('ban-reason-require')
        .setDescription('Require a reason for staff ban actions')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('ban-reason-optional')
        .setDescription('Allow the default reason for staff ban actions')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('kick-reason-require')
        .setDescription('Require a reason for staff kick actions')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('kick-reason-optional')
        .setDescription('Allow the default reason for staff kick actions')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('ban-action-enable')
        .setDescription('Show and allow Drasil moderator ban actions')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('ban-action-disable')
        .setDescription('Hide and block Drasil moderator ban actions')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('kick-action-enable')
        .setDescription('Show and allow Drasil moderator kick actions')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('kick-action-disable')
        .setDescription('Hide and block Drasil moderator kick actions')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('observed-kick-enable')
        .setDescription('Allow kick actions from observed alerts')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('observed-kick-disable')
        .setDescription('Block kick actions from observed alerts')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('auto-kick-enable')
        .setDescription('Allow high-confidence detections from one source to kick')
        .addStringOption((option) => autoKickSource(option, 'Source allowed to auto-kick'))
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('auto-kick-disable')
        .setDescription('Block detections from one source from auto-kicking')
        .addStringOption((option) => autoKickSource(option, 'Source blocked from auto-kicking'))
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set-auto-kick-threshold')
        .setDescription('Set the minimum confidence for any automatic kick')
        .addIntegerOption((option) =>
          option
            .setName('value')
            .setDescription(
              `Minimum confidence percentage (${MIN_AUTO_KICK_CONFIDENCE_THRESHOLD}-${MAX_AUTO_KICK_CONFIDENCE_THRESHOLD})`
            )
            .setRequired(true)
            .setMinValue(MIN_AUTO_KICK_CONFIDENCE_THRESHOLD)
            .setMaxValue(MAX_AUTO_KICK_CONFIDENCE_THRESHOLD)
        )
    );
}
