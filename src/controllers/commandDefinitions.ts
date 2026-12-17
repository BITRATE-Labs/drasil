import {
  ApplicationCommandType,
  ApplicationIntegrationType,
  ChannelType,
  ContextMenuCommandBuilder,
  InteractionContextType,
  PermissionFlagsBits,
  RESTPostAPIApplicationCommandsJSONBody,
  SlashCommandBuilder,
} from 'discord.js';
import { USER_REPORT_REASON_MAX_LENGTH } from '../utils/userReportSettings';
import {
  INTEGRITY_AUDIT_MAX_DAYS,
  INTEGRITY_AUDIT_MAX_LIMIT,
  INTEGRITY_AUDIT_MIN_DAYS,
  INTEGRITY_AUDIT_MIN_LIMIT,
} from '../utils/integrityAuditSettings';
import {
  configureLockdown,
  configureRoleQuarantine,
  configureRoleGate,
} from './commandDefinitions/access';
import { configureHeuristic, configureDetection } from './commandDefinitions/detection';
import {
  configureCaseStaff,
  configureCaseReview,
  configureCaseQueue,
  configureManualIntake,
  configureReport,
  configureAnalytics,
  configureVerification,
} from './commandDefinitions/casework';

export const REPORT_USER_CONTEXT_COMMAND_NAME = 'Report User';
export const REPORT_MESSAGE_CONTEXT_COMMAND_NAME = 'Report Message';
export const OPEN_CASE_CONTEXT_COMMAND_NAME = 'Open Case';
export const BAN_USER_CONTEXT_COMMAND_NAME = 'Ban User';
export const KICK_USER_CONTEXT_COMMAND_NAME = 'Kick User';

export interface BuildApplicationCommandsOptions {
  userInstallReportingEnabled: boolean;
}

export const DISCORD_APPLICATION_COMMAND_TEXT_LIMIT = 8000;
const COMPACT_CONFIG_COMMAND_TEXT_BUDGET = 7600;

interface CompactableCommandNode {
  name?: string;
  description?: string;
  options?: CompactableCommandNode[];
}

const baseApplicationCommandBuilders = [
  // No default permission intersection: Ban/Kick-only actors may approve their exact workflow.
  new SlashCommandBuilder()
    .setName('mcp')
    .setDescription('Review or cancel a saved action')
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((command) =>
      command
        .setName('confirm')
        .setDescription('Review a saved action before approving')
        .addStringOption((option) =>
          option
            .setName('confirmation-id')
            .setDescription('Saved confirmation ID')
            .setRequired(true)
            .setMinLength(43)
            .setMaxLength(43)
        )
    )
    .addSubcommand((command) =>
      command
        .setName('cancel')
        .setDescription('Cancel a saved action')
        .addStringOption((option) =>
          option
            .setName('confirmation-id')
            .setDescription('Saved confirmation ID')
            .setRequired(true)
            .setMinLength(43)
            .setMaxLength(43)
        )
    ),
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check whether Drasil is responsive')
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild),
  new SlashCommandBuilder()
    .setName('ban')
    .setDescription('Ban a user, including someone who has not joined')
    .addUserOption((option) =>
      option
        .setName('user')
        .setDescription('The user to ban (or supply user-id)')
        .setRequired(false)
    )
    .addStringOption((option) =>
      option
        .setName('user-id')
        .setDescription('Discord user ID, even if they have never joined')
        .setRequired(false)
        .setMaxLength(20)
    )
    .addStringOption((option) =>
      option.setName('reason').setDescription('Reason for the ban').setRequired(false)
    )
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),
  new SlashCommandBuilder()
    .setName('review-report-ban')
    .setDescription('Review an uncertain report ban when no current ban exists')
    .addStringOption((option) =>
      option
        .setName('operation')
        .setDescription('Operation ID from the ban receipt')
        .setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('reason')
        .setDescription('Reason for the review disposition')
        .setRequired(true)
        .setMaxLength(1000)
    )
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),
  new SlashCommandBuilder()
    .setName('report')
    .setDescription('Report a user to moderators')
    .addUserOption((option) =>
      option.setName('user').setDescription('The user to report').setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('reason')
        .setDescription('What happened?')
        .setRequired(false)
        .setMaxLength(USER_REPORT_REASON_MAX_LENGTH)
    )
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild),
  new SlashCommandBuilder()
    .setName('setupverification')
    .setDescription('Set up a dedicated verification channel for active cases')
    .addRoleOption((option) =>
      option
        .setName('case-role')
        .setDescription('Role to apply while a user has an active case')
        .setRequired(true)
    )
    .addChannelOption((option) =>
      option
        .setName('admin-channel')
        .setDescription('Moderator-only channel for Drasil alerts')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true)
    )
    .addChannelOption((option) =>
      option
        .setName('verification-channel')
        .setDescription('Channel where verification threads are created; omit to auto-create')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(false)
    )
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder()
    .setName('config')
    .setDescription('Configure server settings')
    .addSubcommand((subcommand) =>
      subcommand
        .setName('validate')
        .setDescription('Check Drasil setup, permissions, channels, and role hierarchy')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('setup')
        .setDescription('Configure required Drasil channels and case role')
        .addChannelOption((option) =>
          option
            .setName('admin-channel')
            .setDescription('Moderator-only channel for Drasil alerts')
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(true)
        )
        .addRoleOption((option) =>
          option
            .setName('case-role')
            .setDescription('Existing case role; omit to reuse or create a default one')
            .setRequired(false)
        )
        .addStringOption((option) =>
          option
            .setName('case-role-name')
            .setDescription('Role name to reuse or create when case role is omitted')
            .setRequired(false)
            .setMaxLength(100)
        )
        .addChannelOption((option) =>
          option
            .setName('verification-channel')
            .setDescription('Existing verification channel; omit to reuse/create #verification')
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(false)
        )
        .addChannelOption((option) =>
          option
            .setName('report-channel')
            .setDescription('Optional channel for Drasil report instructions')
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(false)
        )
        .addStringOption((option) =>
          option
            .setName('protection-mode')
            .setDescription('Automatic response after setup (defaults to notify only)')
            .setRequired(false)
            .addChoices(
              { name: 'Notify only (recommended)', value: 'notify_only' },
              { name: 'Restrict automatically', value: 'restrict' },
              { name: 'Record only', value: 'record_only' },
              { name: 'Off', value: 'off' }
            )
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set')
        .setDescription('Update a general server configuration value')
        .addStringOption((option) =>
          option
            .setName('key')
            .setDescription('The configuration key to update')
            .setRequired(true)
            .addChoices(
              { name: 'Case Role ID', value: 'case_role_id' },
              { name: 'Admin Channel ID', value: 'admin_channel_id' },
              { name: 'Verification Channel ID', value: 'verification_channel_id' },
              { name: 'Admin Notification Role ID', value: 'admin_notification_role_id' }
            )
        )
        .addStringOption((option) =>
          option.setName('value').setDescription('The value to set').setRequired(true)
        )
    )
    .addSubcommandGroup(configureLockdown)
    .addSubcommandGroup(configureRoleQuarantine)
    .addSubcommandGroup(configureRoleGate)
    .addSubcommandGroup(configureHeuristic)
    .addSubcommandGroup(configureDetection)
    .addSubcommandGroup(configureCaseStaff)
    .addSubcommandGroup(configureCaseReview)
    .addSubcommandGroup(configureCaseQueue)
    .addSubcommandGroup(configureManualIntake)
    .addSubcommandGroup(configureReport)
    .addSubcommandGroup(configureAnalytics)
    .addSubcommandGroup(configureVerification)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild),
  new SlashCommandBuilder()
    .setName('audit')
    .setDescription('Audit moderation accounting and live state')
    .addSubcommand((subcommand) =>
      subcommand
        .setName('integrity')
        .setDescription('Read-only audit of Discord and database moderation state')
        .addStringOption((option) =>
          option
            .setName('scope')
            .setDescription('Audit area to check')
            .setRequired(false)
            .addChoices(
              { name: 'All checks', value: 'all' },
              { name: 'Cases', value: 'cases' },
              { name: 'Case-role members', value: 'case_role' },
              { name: 'Queue', value: 'queue' }
            )
        )
        .addIntegerOption((option) =>
          option
            .setName('days')
            .setDescription(
              `Resolved-case lookback window (${INTEGRITY_AUDIT_MIN_DAYS}-${INTEGRITY_AUDIT_MAX_DAYS} days)`
            )
            .setRequired(false)
            .setMinValue(INTEGRITY_AUDIT_MIN_DAYS)
            .setMaxValue(INTEGRITY_AUDIT_MAX_DAYS)
        )
        .addIntegerOption((option) =>
          option
            .setName('limit')
            .setDescription(
              `Maximum rows to inspect per category (${INTEGRITY_AUDIT_MIN_LIMIT}-${INTEGRITY_AUDIT_MAX_LIMIT})`
            )
            .setRequired(false)
            .setMinValue(INTEGRITY_AUDIT_MIN_LIMIT)
            .setMaxValue(INTEGRITY_AUDIT_MAX_LIMIT)
        )
        .addUserOption((option) =>
          option.setName('user').setDescription('Limit audit to one user').setRequired(false)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('close-resolved-threads')
        .setDescription('Dry-run or close resolved case threads that Discord still shows as open')
        .addBooleanOption((option) =>
          option
            .setName('execute')
            .setDescription('Actually close threads; defaults to false for dry-run')
            .setRequired(false)
        )
        .addIntegerOption((option) =>
          option
            .setName('days')
            .setDescription('Resolved-case lookback window, up to 365 days')
            .setRequired(false)
            .setMinValue(1)
            .setMaxValue(365)
        )
        .addIntegerOption((option) =>
          option
            .setName('limit')
            .setDescription('Maximum resolved cases to inspect, up to 500')
            .setRequired(false)
            .setMinValue(1)
            .setMaxValue(500)
        )
        .addUserOption((option) =>
          option.setName('user').setDescription('Limit sweep to one user').setRequired(false)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('ignore-detection')
        .setDescription('Exclude a detection event from future suspicion accounting')
        .addStringOption((option) =>
          option
            .setName('detection-id')
            .setDescription('Detection event ID from the history export')
            .setRequired(true)
        )
        .addStringOption((option) =>
          option
            .setName('reason')
            .setDescription('Why this detection should not count')
            .setRequired(false)
            .setMaxLength(500)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('restore-detection')
        .setDescription('Restore a detection event to future suspicion accounting')
        .addStringOption((option) =>
          option
            .setName('detection-id')
            .setDescription('Detection event ID from the history export')
            .setRequired(true)
        )
        .addStringOption((option) =>
          option
            .setName('reason')
            .setDescription('Why this detection should count again')
            .setRequired(false)
            .setMaxLength(500)
        )
    )
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder()
    .setName('flaguser')
    .setDescription('Manually flag a user as suspicious and start verification.')
    .addUserOption((option) =>
      option.setName('user').setDescription('The user to flag').setRequired(true)
    )
    .addStringOption((option) =>
      option.setName('reason').setDescription('Optional reason for flagging').setRequired(false)
    )
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
  new SlashCommandBuilder()
    .setName('case')
    .setDescription('Open moderation cases or bulk-intake case-role users')
    .addSubcommand((subcommand) =>
      subcommand
        .setName('open')
        .setDescription('Open a moderation case and apply the case role')
        .addUserOption((option) =>
          option.setName('user').setDescription('The user to review').setRequired(true)
        )
        .addStringOption((option) =>
          option
            .setName('reason')
            .setDescription('Why moderators should review this user')
            .setRequired(false)
            .setMaxLength(500)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('repair')
        .setDescription('Repair an active user-facing verification case thread')
        .addUserOption((option) =>
          option
            .setName('user')
            .setDescription('The user whose active case to repair')
            .setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('refresh')
        .setDescription('Refresh a case notification embed from stored case state')
        .addUserOption((option) =>
          option
            .setName('user')
            .setDescription('The user whose latest case notification to refresh')
            .setRequired(true)
        )
        .addStringOption((option) =>
          option
            .setName('case-id')
            .setDescription('Specific case ID to refresh; defaults to the latest case for the user')
            .setRequired(false)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('intake-role')
        .setDescription('Preview or open cases for members currently in a role')
        .addRoleOption((option) =>
          option
            .setName('role')
            .setDescription('Role to intake; defaults to the configured case role')
            .setRequired(false)
        )
        .addBooleanOption((option) =>
          option
            .setName('execute')
            .setDescription('Actually open cases; defaults to false for dry-run preview')
            .setRequired(false)
        )
        .addIntegerOption((option) =>
          option
            .setName('limit')
            .setDescription('Maximum members to intake in this batch, up to 250')
            .setMinValue(1)
            .setMaxValue(250)
            .setRequired(false)
        )
        .addStringOption((option) =>
          option
            .setName('reason')
            .setDescription('Reason to attach to each intake case')
            .setRequired(false)
            .setMaxLength(500)
        )
    )
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
  new SlashCommandBuilder()
    .setName('setupreportbutton')
    .setDescription('Sends report instructions to a channel.')
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('The channel to send the report button message to.')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true)
    )
    .addBooleanOption((option) =>
      option
        .setName('repost')
        .setDescription(
          'Post a fresh report panel below newer instructions, then remove the old panel.'
        )
    )
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new ContextMenuCommandBuilder()
    .setName(REPORT_USER_CONTEXT_COMMAND_NAME)
    .setType(ApplicationCommandType.User)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild),
  new ContextMenuCommandBuilder()
    .setName(OPEN_CASE_CONTEXT_COMMAND_NAME)
    .setType(ApplicationCommandType.User)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
  new ContextMenuCommandBuilder()
    .setName(OPEN_CASE_CONTEXT_COMMAND_NAME)
    .setType(ApplicationCommandType.Message)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
  new ContextMenuCommandBuilder()
    .setName(BAN_USER_CONTEXT_COMMAND_NAME)
    .setType(ApplicationCommandType.User)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),
  new ContextMenuCommandBuilder()
    .setName(BAN_USER_CONTEXT_COMMAND_NAME)
    .setType(ApplicationCommandType.Message)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),
  new ContextMenuCommandBuilder()
    .setName(KICK_USER_CONTEXT_COMMAND_NAME)
    .setType(ApplicationCommandType.User)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers),
  new ContextMenuCommandBuilder()
    .setName(KICK_USER_CONTEXT_COMMAND_NAME)
    .setType(ApplicationCommandType.Message)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers),
];

function buildReportMessageContextCommand(): ContextMenuCommandBuilder {
  return new ContextMenuCommandBuilder()
    .setName(REPORT_MESSAGE_CONTEXT_COMMAND_NAME)
    .setType(ApplicationCommandType.Message)
    .setIntegrationTypes(
      ApplicationIntegrationType.GuildInstall,
      ApplicationIntegrationType.UserInstall
    )
    .setContexts(
      InteractionContextType.Guild,
      InteractionContextType.BotDM,
      InteractionContextType.PrivateChannel
    );
}

export function buildApplicationCommands({
  userInstallReportingEnabled,
}: BuildApplicationCommandsOptions): RESTPostAPIApplicationCommandsJSONBody[] {
  const commandBuilders = userInstallReportingEnabled
    ? [...baseApplicationCommandBuilders, buildReportMessageContextCommand()]
    : baseApplicationCommandBuilders;

  return commandBuilders.map((command) => compactConfigCommandDescriptions(command.toJSON()));
}

function compactConfigCommandDescriptions(
  command: RESTPostAPIApplicationCommandsJSONBody
): RESTPostAPIApplicationCommandsJSONBody {
  if (command.name !== 'config') {
    return command;
  }

  // Discord caps the total text in one application command at 8000 characters.
  // /config is dense, so keep its discoverability through names and compact descriptions.
  compactCommandNodeDescriptions(command);

  const textSize = getApplicationCommandTextSize(command);
  if (textSize > COMPACT_CONFIG_COMMAND_TEXT_BUDGET) {
    throw new Error(
      `/config command text size ${textSize} exceeds budget ${COMPACT_CONFIG_COMMAND_TEXT_BUDGET}`
    );
  }

  return command;
}

function compactCommandNodeDescriptions(node: CompactableCommandNode): void {
  if (node.name && node.description) {
    node.description = humanizeCommandName(node.name);
  }

  for (const option of node.options ?? []) {
    compactCommandNodeDescriptions(option);
  }
}

function humanizeCommandName(name: string): string {
  const words = name.split('-');
  words[0] = words[0] === 'ai' ? 'AI' : `${words[0].charAt(0).toUpperCase()}${words[0].slice(1)}`;
  return words.join(' ');
}

// Conservative by design: this counts every serialized string, including metadata
// Discord does not measure, and the compacted /config budget keeps headroom for that.
export function getApplicationCommandTextSize(
  command: RESTPostAPIApplicationCommandsJSONBody
): number {
  let textSize = 0;
  const collectTextSize = (value: unknown): void => {
    if (typeof value === 'string') {
      textSize += value.length;
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        collectTextSize(item);
      }
      return;
    }

    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) {
        collectTextSize(item);
      }
    }
  };

  collectTextSize(command);
  return textSize;
}
