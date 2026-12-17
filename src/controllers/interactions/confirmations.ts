import {
  ButtonInteraction,
  ButtonBuilder,
  MessageFlags,
  ActionRowBuilder,
  ButtonStyle,
} from 'discord.js';
import { CaseKind } from '../../repositories/types';
import { type ParsedAdminActionCustomId } from '../../utils/adminActionCustomIds';
import type { InteractionDependencies } from './dependencies';
import { readObservedAutomaticResponse, resolveCaseControlBinding } from './applicationActions';
import { buildAccountQuarantineConfirmationMessage } from './quarantine';
import { adminActionButton } from './presentation';

export function getAdminActionConfirmation(parsed: ParsedAdminActionCustomId): {
  label: string;
  message: string;
  style: ButtonStyle.Danger | ButtonStyle.Primary | ButtonStyle.Success | ButtonStyle.Secondary;
} | null {
  const target = `<@${parsed.userId}>`;
  switch (parsed.action) {
    case 'verify':
      return {
        label: 'Confirm Verify',
        message: `Verify ${target} and remove the case role?`,
        style: ButtonStyle.Success,
      };
    case 'quarantine':
      return {
        label: 'Continue',
        message: `Prepare to quarantine ${target} as a compromised account?`,
        style: ButtonStyle.Danger,
      };
    case 'close_no_action':
      return {
        label: 'Confirm Close',
        message: `Close pending verification cases for ${target} without verifying or banning them? The case role will be removed.`,
        style: ButtonStyle.Secondary,
      };
    case 'thread':
      return {
        label: 'Confirm Create Thread',
        message: `Create a user-facing verification thread for ${target}?`,
        style: ButtonStyle.Primary,
      };
    case 'repair':
      return {
        label: 'Confirm Repair',
        message: `Repair the active verification case for ${target}?`,
        style: ButtonStyle.Primary,
      };
    case 'sync_ban':
      return {
        label: 'Confirm Sync Ban',
        message: `Sync pending verification cases for ${target} to banned because Discord already has an existing ban?`,
        style: ButtonStyle.Danger,
      };
    case 'reopen':
      return {
        label: 'Confirm Reopen',
        message: `Reopen verification for ${target} and apply the case role again?`,
        style: ButtonStyle.Primary,
      };
    case 'captcha':
      return {
        label: 'Send Security Check',
        message: `Send a browser security check to ${target} in the current case thread?`,
        style: ButtonStyle.Primary,
      };
    case 'captcha_retry':
      return {
        label: 'Retry Security Check',
        message: `Issue a new browser security check link to ${target}?`,
        style: ButtonStyle.Primary,
      };
    case 'observed_open':
      return {
        label: 'Confirm Open Case',
        message: `Open a verification case for observed alert on ${target}?`,
        style: ButtonStyle.Primary,
      };
    case 'observed_close_report':
      return {
        label: 'Confirm Close Report',
        message: `Close this report for ${target} without additional moderation action?`,
        style: ButtonStyle.Secondary,
      };
    case 'observed_dismiss':
      return {
        label: 'Confirm Dismiss',
        message: `Dismiss this observed alert for ${target}?`,
        style: ButtonStyle.Secondary,
      };
    case 'observed_false_positive':
      return {
        label: 'Confirm False Positive',
        message: `Mark this observed alert for ${target} as a false positive?`,
        style: ButtonStyle.Success,
      };
    case 'observed_undo_dismiss':
      return {
        label: 'Confirm Undo',
        message: `Undo a dismissal or false-positive mark for this observed alert on ${target}?`,
        style: ButtonStyle.Primary,
      };
    default:
      return null;
  }
}

function confirmationControls(
  parsed: ParsedAdminActionCustomId,
  confirmation: NonNullable<ReturnType<typeof getAdminActionConfirmation>>,
  quarantinePreview: Awaited<ReturnType<typeof buildAccountQuarantineConfirmationMessage>> | null
): ActionRowBuilder<ButtonBuilder>[] {
  const confirmAction = `confirm_${parsed.action}`;
  const confirmationParsed =
    quarantinePreview?.verificationEventId && quarantinePreview.confirmationFingerprint
      ? {
          ...parsed,
          verificationEventId: quarantinePreview.verificationEventId,
          confirmationFingerprint: quarantinePreview.confirmationFingerprint,
        }
      : parsed;
  const canContinue =
    quarantinePreview === null ||
    (quarantinePreview.verificationEventId !== null &&
      quarantinePreview.confirmationFingerprint !== null);
  const buttons = [
    ...(canContinue
      ? [
          adminActionButton(
            confirmationParsed,
            confirmAction,
            confirmation.label,
            confirmation.style
          ),
        ]
      : []),
    adminActionButton(parsed, 'cancel', 'Cancel', ButtonStyle.Secondary),
  ];
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)];
}

export async function showAdminActionConfirmation(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  parsed: ParsedAdminActionCustomId,
  confirmation: NonNullable<ReturnType<typeof getAdminActionConfirmation>>,
  options?: { update?: boolean }
): Promise<void> {
  const isQuarantinePreview = parsed.surface === 'case' && parsed.action === 'quarantine';
  if (isQuarantinePreview) {
    if (options?.update === false) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    else await interaction.deferUpdate();
  }
  if (parsed.surface === 'case' && !parsed.verificationEventId) {
    parsed = {
      ...parsed,
      verificationEventId: await resolveCaseControlBinding(
        deps,
        interaction,
        interaction.guildId ?? '',
        parsed.userId
      ),
    };
  }
  const quarantinePreview = isQuarantinePreview
    ? await buildAccountQuarantineConfirmationMessage(
        deps,
        interaction,
        parsed,
        confirmation.message
      )
    : null;
  const components = confirmationControls(parsed, confirmation, quarantinePreview);
  const response = {
    content:
      quarantinePreview?.message ??
      (await buildAdminActionConfirmationMessage(deps, interaction, parsed, confirmation.message)),
    allowedMentions: { parse: [] },
    components,
  };

  if (isQuarantinePreview) {
    await interaction.editReply(response);
    return;
  }

  if (options?.update === false) {
    await interaction.reply({ ...response, flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.update(response);
}

async function buildAdminActionConfirmationMessage(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  parsed: ParsedAdminActionCustomId,
  baseMessage: string
): Promise<string> {
  if (parsed.surface === 'case' && parsed.action === 'verify') {
    const activeCase = await deps.verificationEventRepository.findActiveByUserAndServer(
      parsed.userId,
      interaction.guildId ?? ''
    );
    if (activeCase?.case_kind === CaseKind.COMPROMISED_ACCOUNT) {
      baseMessage = `${baseMessage}\n\nThis releases the parked account quarantine, restores eligible snapshotted roles, and closes the user verification thread.`;
    }
  }

  if (
    !deps.roleGateService ||
    parsed.surface !== 'case' ||
    (parsed.action !== 'verify' && parsed.action !== 'close_no_action')
  ) {
    return baseMessage;
  }

  const member = await interaction.guild?.members.fetch(parsed.userId).catch(() => null);
  if (!member) {
    return baseMessage;
  }

  const roleGateService = deps.roleGateService;
  const preview = await roleGateService.previewResolution(member).catch(() => null);
  const roleGateMessage = preview ? roleGateService.formatResolutionConfirmation(preview) : null;
  return roleGateMessage ? `${baseMessage}\n\n${roleGateMessage}` : baseMessage;
}

export async function showLegacyAdminActionConfirmation(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  parsed: ParsedAdminActionCustomId
): Promise<void> {
  const confirmation = getAdminActionConfirmation(parsed);
  if (!confirmation) {
    await interaction.reply({
      content: 'Unknown admin action.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const response =
    parsed.action === 'observed_dismiss' && parsed.detectionEventId && interaction.guildId
      ? await readObservedAutomaticResponse(
          deps,
          interaction.guildId,
          parsed.userId,
          parsed.detectionEventId
        )
      : null;
  await showAdminActionConfirmation(
    deps,
    interaction,
    parsed,
    response
      ? {
          ...confirmation,
          label: 'Confirm Close Alert',
          message:
            'Finish reviewing this alert. Its recorded outcome and failed steps stay in history.',
        }
      : confirmation,
    { update: false }
  );
}
