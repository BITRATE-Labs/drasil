import { replyToConfiguration } from '../configInteractionResponse';
import { MessageFlags } from 'discord.js';
import {
  DETECTION_RESPONSE_MODES,
  isDetectionResponseMode,
} from '../../utils/detectionResponseSettings';
import {
  getRoleQuarantineSettings,
  isRoleQuarantineMode,
  normalizeRoleQuarantineRoleIds,
  ROLE_QUARANTINE_EXEMPT_ROLE_IDS_SETTING_KEY,
  ROLE_QUARANTINE_MODE_SETTING_KEY,
  ROLE_QUARANTINE_MODES,
} from '../../utils/roleQuarantineSettings';
import {
  getRoleGateSettings,
  HONEYPOT_ROLE_ID_SETTING_KEY,
  HONEYPOT_ROLE_RESPONSE_MODE_SETTING_KEY,
  MEMBER_ACCESS_ROLE_ID_SETTING_KEY,
  ROLE_GATE_ENABLED_SETTING_KEY,
} from '../../utils/roleGateSettings';
import {
  getManualIntakeSettings,
  MANUAL_INTAKE_ENABLED_SETTING_KEY,
  MANUAL_INTAKE_GRACE_PERIOD_SECONDS_SETTING_KEY,
  MANUAL_INTAKE_ROLE_ID_SETTING_KEY,
} from '../../utils/manualIntakeSettings';
import { configurationCommand, settingsFailure, type ConfigurationCommand } from './commands';
import {
  formatRoleGateSettings,
  formatRoleQuarantineSettings,
  formatManualIntakeSettings,
} from './formatting';
import { updateSettings } from './setup';

async function setGateRole(context: ConfigurationCommand): Promise<void> {
  const { deps, interaction, guildId, subcommand } = context;
  const role = interaction.options.getRole('role', true);
  const key =
    subcommand === 'set-honeypot-role'
      ? HONEYPOT_ROLE_ID_SETTING_KEY
      : MEMBER_ACCESS_ROLE_ID_SETTING_KEY;
  const updated = await updateSettings(deps, interaction, guildId, 'roleGate', {
    [key]: role.id,
  });
  const settings = getRoleGateSettings(updated.settings);
  await replyToConfiguration(interaction, {
    content:
      `Updated ${subcommand === 'set-honeypot-role' ? 'honeypot' : 'member access'} role to <@&${role.id}>.\n\n` +
      formatRoleGateSettings(guildId, settings),
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
  return;
}

async function clearGateRole(context: ConfigurationCommand): Promise<void> {
  const { deps, interaction, guildId, subcommand } = context;
  const key =
    subcommand === 'clear-honeypot-role'
      ? HONEYPOT_ROLE_ID_SETTING_KEY
      : MEMBER_ACCESS_ROLE_ID_SETTING_KEY;
  const updated = await updateSettings(deps, interaction, guildId, 'roleGate', {
    [key]: null,
  });
  const settings = getRoleGateSettings(updated.settings);
  await replyToConfiguration(interaction, {
    content:
      `Cleared ${subcommand === 'clear-honeypot-role' ? 'honeypot' : 'member access'} role.\n\n` +
      formatRoleGateSettings(guildId, settings),
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
  return;
}

export const handleRoleGateConfigCommand = configurationCommand(
  async (context) => {
    const { deps, interaction, guildId, subcommand } = context;
    switch (subcommand) {
      case 'view': {
        const serverConfig = await deps.configService.getServerConfig(guildId);
        const settings = getRoleGateSettings(serverConfig.settings);
        await interaction.reply({
          content: 'Current role gate settings:\n\n' + formatRoleGateSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'enable':
      case 'disable': {
        const enabled = subcommand === 'enable';
        const updated = await updateSettings(deps, interaction, guildId, 'roleGate', {
          [ROLE_GATE_ENABLED_SETTING_KEY]: enabled,
        });
        const settings = getRoleGateSettings(updated.settings);
        await replyToConfiguration(interaction, {
          content:
            `${enabled ? 'Enabled' : 'Disabled'} role gate handling.\n\n` +
            formatRoleGateSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'set-honeypot-role':
      case 'set-member-access-role': {
        return setGateRole(context);
      }
      case 'clear-honeypot-role':
      case 'clear-member-access-role': {
        return clearGateRole(context);
      }
      case 'set-honeypot-response': {
        const mode = interaction.options.getString('mode', true);
        if (!isDetectionResponseMode(mode)) {
          throw new Error(
            `Invalid honeypot response mode. Use one of: ${DETECTION_RESPONSE_MODES.join(', ')}`
          );
        }

        const updated = await updateSettings(deps, interaction, guildId, 'roleGate', {
          [HONEYPOT_ROLE_RESPONSE_MODE_SETTING_KEY]: mode,
        });
        const settings = getRoleGateSettings(updated.settings);
        await replyToConfiguration(interaction, {
          content:
            'Updated honeypot role response mode.\n\n' + formatRoleGateSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      default:
        await replyToConfiguration(interaction, {
          content: 'Unsupported /config role-gate subcommand.',
          flags: MessageFlags.Ephemeral,
        });
    }
  },
  settingsFailure('role gate', 'Unknown error')
);
export const handleRoleQuarantineConfigCommand = configurationCommand(
  async (context) => {
    const { deps, interaction, guildId, subcommand } = context;
    switch (subcommand) {
      case 'view': {
        const serverConfig = await deps.configService.getServerConfig(guildId);
        const settings = getRoleQuarantineSettings(serverConfig.settings);
        await interaction.reply({
          content:
            'Current role quarantine settings:\n\n' +
            formatRoleQuarantineSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'set-mode': {
        const mode = interaction.options.getString('mode', true);
        if (!isRoleQuarantineMode(mode)) {
          await replyToConfiguration(interaction, {
            content: `Unsupported role quarantine mode. Choose one of: ${ROLE_QUARANTINE_MODES.map((value) => `\`${value}\``).join(', ')}`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const updated = await updateSettings(deps, interaction, guildId, 'roleQuarantine', {
          [ROLE_QUARANTINE_MODE_SETTING_KEY]: mode,
        });
        const settings = getRoleQuarantineSettings(updated.settings);
        await replyToConfiguration(interaction, {
          content:
            'Updated role quarantine mode.\n\n' + formatRoleQuarantineSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'exempt-add':
      case 'exempt-remove': {
        const role = interaction.options.getRole('role', true);
        const serverConfig = await deps.configService.getServerConfig(guildId);
        const existingIds = new Set(
          normalizeRoleQuarantineRoleIds(
            serverConfig.settings[ROLE_QUARANTINE_EXEMPT_ROLE_IDS_SETTING_KEY]
          )
        );
        if (subcommand === 'exempt-add') {
          existingIds.add(role.id);
        } else {
          existingIds.delete(role.id);
        }

        const updated = await updateSettings(deps, interaction, guildId, 'roleQuarantine', {
          [ROLE_QUARANTINE_EXEMPT_ROLE_IDS_SETTING_KEY]: [...existingIds],
        });
        const settings = getRoleQuarantineSettings(updated.settings);
        await replyToConfiguration(interaction, {
          content:
            `Role <@&${role.id}> ${subcommand === 'exempt-add' ? 'added to' : 'removed from'} the role quarantine exemption list.\n\n` +
            formatRoleQuarantineSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      default:
        await replyToConfiguration(interaction, {
          content: 'Unsupported /config role-quarantine subcommand.',
          flags: MessageFlags.Ephemeral,
        });
    }
  },
  settingsFailure('role quarantine', 'Unknown error')
);
export const handleManualIntakeConfigCommand = configurationCommand(
  async (context) => {
    const { deps, interaction, guildId, subcommand } = context;
    switch (subcommand) {
      case 'view': {
        const serverConfig = await deps.configService.getServerConfig(guildId);
        const settings = getManualIntakeSettings(serverConfig.settings);
        await interaction.reply({
          content:
            'Current manual intake settings:\n\n' + formatManualIntakeSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'set-role': {
        const role = interaction.options.getRole('role', true);
        const serverConfig = await deps.configService.getServerConfig(guildId);
        if (role.id === serverConfig.case_role_id) {
          await replyToConfiguration(interaction, {
            content:
              'Manual intake needs a separate trigger role. Do not use the configured case role as the intake trigger.',
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
          return;
        }

        const updated = await updateSettings(deps, interaction, guildId, 'manualIntake', {
          [MANUAL_INTAKE_ROLE_ID_SETTING_KEY]: role.id,
          [MANUAL_INTAKE_ENABLED_SETTING_KEY]: true,
        });
        const settings = getManualIntakeSettings(updated.settings);
        await replyToConfiguration(interaction, {
          content:
            `Set manual intake trigger role to <@&${role.id}> and enabled manual intake.\n\n` +
            formatManualIntakeSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'clear-role': {
        const updated = await updateSettings(deps, interaction, guildId, 'manualIntake', {
          [MANUAL_INTAKE_ROLE_ID_SETTING_KEY]: null,
          [MANUAL_INTAKE_ENABLED_SETTING_KEY]: false,
        });
        const settings = getManualIntakeSettings(updated.settings);
        await replyToConfiguration(interaction, {
          content:
            'Cleared the manual intake trigger role and disabled manual intake.\n\n' +
            formatManualIntakeSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'enable':
      case 'disable': {
        const enabled = subcommand === 'enable';
        const serverConfig = await deps.configService.getServerConfig(guildId);
        const currentSettings = getManualIntakeSettings(serverConfig.settings);
        if (enabled && !currentSettings.roleId) {
          await replyToConfiguration(interaction, {
            content: 'Set a manual intake trigger role before enabling manual intake.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const updated = await updateSettings(deps, interaction, guildId, 'manualIntake', {
          [MANUAL_INTAKE_ENABLED_SETTING_KEY]: enabled,
        });
        const settings = getManualIntakeSettings(updated.settings);
        await replyToConfiguration(interaction, {
          content:
            `${enabled ? 'Enabled' : 'Disabled'} manual intake.\n\n` +
            formatManualIntakeSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      case 'set-grace-period': {
        const seconds = interaction.options.getInteger('seconds', true);
        const updated = await updateSettings(deps, interaction, guildId, 'manualIntake', {
          [MANUAL_INTAKE_GRACE_PERIOD_SECONDS_SETTING_KEY]: seconds,
        });
        const settings = getManualIntakeSettings(updated.settings);
        await replyToConfiguration(interaction, {
          content:
            'Updated manual intake grace period.\n\n' +
            formatManualIntakeSettings(guildId, settings),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      default:
        await replyToConfiguration(interaction, {
          content: 'Unsupported /config manual-intake subcommand.',
          flags: MessageFlags.Ephemeral,
        });
    }
  },
  settingsFailure('manual intake', 'Unknown error')
);
