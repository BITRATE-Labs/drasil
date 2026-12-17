import type { SetupOutcome } from '@drasil/application';
import type { BotApplication } from '../application/createBotApplication';
import { requireSetupOutcome } from '../application/adapters/setup';
import { createDiscordActionContext } from '../application/context';
import {
  ChannelType,
  Client,
  type Guild,
  type Role,
  MessageFlags,
  ModalSubmitInteraction,
  PermissionFlagsBits,
} from 'discord.js';
import {
  parseChannelId,
  parseRoleId,
  SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID,
  SETUP_VERIFICATION_CHANNEL_FIELD_ID,
  SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID,
} from '../constants/setupVerificationWizard';
import {
  ISetupDiagnosticsService,
  SetupDiagnosticReport,
} from '../services/SetupDiagnosticsService';

interface SetupSelection {
  caseRoleId: string;
  adminChannelId: string;
  providedVerificationChannelId: string | null;
}

function parseSetupSelection(interaction: ModalSubmitInteraction): SetupSelection | string {
  const caseRoleInput = interaction.fields
    .getTextInputValue(SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID)
    .trim();
  const adminChannelInput = interaction.fields
    .getTextInputValue(SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID)
    .trim();
  const verificationChannelInput = interaction.fields
    .getTextInputValue(SETUP_VERIFICATION_CHANNEL_FIELD_ID)
    .trim();

  const caseRoleId = parseRoleId(caseRoleInput);
  if (!caseRoleId)
    return 'Please provide a valid case role ID or role mention (for example `<@&123...>`).';
  const adminChannelId = parseChannelId(adminChannelInput);
  if (!adminChannelId)
    return 'Please provide a valid admin channel ID or channel mention (for example `<#123...>`).';
  const providedVerificationChannelId = verificationChannelInput
    ? parseChannelId(verificationChannelInput)
    : null;
  if (verificationChannelInput && !providedVerificationChannelId)
    return 'Please provide a valid verification channel ID or channel mention, or leave it blank to auto-create one.';
  return { caseRoleId, adminChannelId, providedVerificationChannelId };
}

async function validateSetupResources(
  guild: Guild,
  selection: SetupSelection
): Promise<Role | string> {
  const { caseRoleId, adminChannelId, providedVerificationChannelId } = selection;
  const caseRole = await guild.roles.fetch(caseRoleId);
  if (!caseRole) return `Could not find case role <@&${caseRoleId}> in this server.`;
  const adminChannel = await guild.channels.fetch(adminChannelId);
  if (!adminChannel || adminChannel.type !== ChannelType.GuildText)
    return `Admin channel must be a text channel in this server. Received: <#${adminChannelId}>.`;
  if (providedVerificationChannelId) {
    const verificationChannel = await guild.channels.fetch(providedVerificationChannelId);
    if (!verificationChannel || verificationChannel.type !== ChannelType.GuildText)
      return `Verification channel must be a text channel in this server. Received: <#${providedVerificationChannelId}>.`;
  }
  return caseRole;
}

type ModalProvisioningResult = Extract<
  SetupOutcome,
  { kind: 'complete_setup_verification' }
>['result'];

function requireModalSelection(
  outcome: SetupOutcome
): Exclude<
  ModalProvisioningResult,
  { status: 'invalid_selection' | 'ambiguous_case_role' | 'ambiguous_verification_channel' }
> {
  if (outcome.kind !== 'complete_setup_verification') throw new Error('Setup outcome mismatch.');
  const setupResult = outcome.result;
  if (setupResult.status === 'invalid_selection') throw new Error(setupResult.detail);
  if (
    setupResult.status === 'ambiguous_case_role' ||
    setupResult.status === 'ambiguous_verification_channel'
  )
    throw new Error('Choose setup resources before continuing.');
  return setupResult;
}

export class SetupVerificationModalHandler {
  public constructor(
    private readonly client: Client,
    private readonly setupDiagnosticsService?: ISetupDiagnosticsService,
    private readonly application?: BotApplication
  ) {}

  public async handleSetupVerificationModalSubmit(
    interaction: ModalSubmitInteraction
  ): Promise<void> {
    if (!interaction.guildId) {
      await interaction.reply({
        content: 'This action can only be performed in a server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const selection = parseSetupSelection(interaction);
    if (typeof selection === 'string') {
      await interaction.reply({ content: selection, flags: MessageFlags.Ephemeral });
      return;
    }
    const { caseRoleId, adminChannelId, providedVerificationChannelId } = selection;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    let setupFailureDetail = 'Please check permissions and try again.';

    try {
      const guild = await this.client.guilds.fetch(interaction.guildId);
      const moderator = await guild.members.fetch(interaction.user.id).catch(() => null);
      if (!moderator || !moderator.permissions.has(PermissionFlagsBits.Administrator)) {
        await interaction.editReply({
          content: 'You need administrator permissions to complete setup.',
        });
        return;
      }

      if (!this.setupDiagnosticsService || !this.application) {
        await interaction.editReply({
          content: 'Setup diagnostics are not available in this runtime.',
        });
        return;
      }

      const caseRole = await validateSetupResources(guild, selection);
      if (typeof caseRole === 'string') {
        await interaction.editReply({ content: caseRole });
        return;
      }

      const outcome = requireSetupOutcome(
        await this.application.setupRuntime.execute(
          createDiscordActionContext({
            guildId: interaction.guildId,
            userId: interaction.user.id,
            requestId: interaction.id,
          }),
          {
            kind: 'complete_setup_verification',
            mode: 'verification_modal',
            adminChannelId,
            caseRoleId,
            verificationChannelId: providedVerificationChannelId,
            reportInstructionsChannelId: null,
            onboardingWizard: false,
          },
          {
            kind: 'direct',
            guild,
            caseRole,
            verificationChannel: null,
            reportChannel: null,
            actorLabel: interaction.user.username,
            captureAnalytics: false,
            publishPanel: false,
          }
        )
      );
      const setupResult = requireModalSelection(outcome);
      if (
        setupResult.status === 'candidate_validation_failed' ||
        setupResult.status === 'final_validation_failed'
      ) {
        const messages = this.formatSetupErrorMessages(setupResult.report);
        const rollbackDetail =
          setupResult.status === 'final_validation_failed'
            ? this.formatCreatedVerificationChannelRollbackDetail(
                setupResult.setupFailureDetail,
                setupResult.createdVerificationChannelId
              )
            : '';
        await interaction.editReply({
          content:
            'Setup not saved. Fix these errors before completing setup:\n' +
            messages +
            rollbackDetail,
          allowedMentions: { parse: [] },
        });
        return;
      }

      if (
        setupResult.status === 'verification_channel_failed' ||
        setupResult.status === 'config_save_failed'
      ) {
        setupFailureDetail = setupResult.setupFailureDetail;
        throw setupResult.error;
      }

      const verificationChannelMessage =
        setupResult.verificationChannelAction === 'created'
          ? `Created verification channel: <#${setupResult.verificationChannelId}>`
          : `Verification channel: <#${setupResult.verificationChannelId}>`;

      await interaction.editReply({
        content:
          'Setup complete.\n' +
          `Case role: <@&${setupResult.caseRoleId}>\n` +
          `Admin channel: <#${adminChannelId}>\n` +
          `${verificationChannelMessage}`,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.error(
        '[SetupVerificationModalHandler] Error handling setup verification modal submission:',
        error
      );
      const errorResponse = {
        content: `Failed to complete setup verification. ${setupFailureDetail}`,
      } as const;

      await interaction.editReply(errorResponse);
    }
  }

  private formatSetupErrorMessages(report: SetupDiagnosticReport): string {
    return report.issues
      .filter((issue) => issue.severity === 'error')
      .map((issue) => `- ${issue.message}`)
      .join('\n');
  }

  private formatCreatedVerificationChannelRollbackDetail(
    setupFailureDetail: string,
    createdVerificationChannelId: string | undefined
  ): string {
    if (!createdVerificationChannelId) {
      return '';
    }

    if (setupFailureDetail.includes('could not be removed')) {
      return `\nCreated verification channel <#${createdVerificationChannelId}> could not be removed; delete it before rerunning setup.`;
    }

    return `\nCreated verification channel <#${createdVerificationChannelId}> was removed.`;
  }
}
