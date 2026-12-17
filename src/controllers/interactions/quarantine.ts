import { requireQuarantineOutcome } from '../../application/adapters/quarantine';
import { createDiscordActionContext } from '../../application/context';
import {
  ButtonInteraction,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  ModalSubmitInteraction,
} from 'discord.js';
import { type ParsedAdminActionCustomId } from '../../utils/adminActionCustomIds';
import { truncatePreview } from '../../utils/textPreview';
import type { InteractionDependencies } from './dependencies';
import { hasAnyPermission, getModerationPermissions, replyPermissionDenied } from './permissions';

export const ACCOUNT_QUARANTINE_MODAL_PREFIX = 'verification:qa';

const ACCOUNT_QUARANTINE_REASON_FIELD_ID = 'account_quarantine_reason';

const ACCOUNT_QUARANTINE_CONFIRMATION_FINGERPRINT_LENGTH = 20;

const ACCOUNT_QUARANTINE_CONFIRMATION_MAX_LENGTH = 1900;

export async function buildAccountQuarantineConfirmationMessage(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  parsed: ParsedAdminActionCustomId,
  baseMessage: string
): Promise<{
  readonly message: string;
  readonly verificationEventId: string | null;
  readonly confirmationFingerprint: string | null;
}> {
  const member = await interaction.guild?.members.fetch(parsed.userId).catch(() => null);
  const activeCase = interaction.guildId
    ? await deps.verificationEventRepository.findActiveByUserAndServer(
        parsed.userId,
        interaction.guildId
      )
    : null;
  if (!interaction.guildId || !member || !activeCase || !deps.accountQuarantineService) {
    return {
      message: `${baseMessage}\n\nA live containment preview is unavailable; cancel and retry from the active case.`,
      verificationEventId: null,
      confirmationFingerprint: null,
    };
  }

  const context = createDiscordActionContext({
    guildId: interaction.guildId,
    userId: interaction.user.id,
    requestId: interaction.id,
  });
  const data = deps.application
    ? await deps.application.quarantine
        .preview(context, { caseId: activeCase.id, targetUserId: parsed.userId })
        .then(requireQuarantineOutcome)
        .catch(() => null)
    : null;
  const preview = data?.preview;
  if (!data || !preview) {
    return {
      message: `${baseMessage}\n\nDrasil could not produce a live containment preview. Cancel and retry after repairing the active case.`,
      verificationEventId: null,
      confirmationFingerprint: null,
    };
  }

  const retained = preview.rolePreview.skippedRoles.map(
    (role) => `<@&${role.role_id}> (${role.reason})`
  );
  const lines = [
    baseMessage,
    '',
    `Roles to remove: ${preview.rolePreview.plannedRoleIds.length}`,
    `Privileged roles to remove: ${preview.rolePreview.privilegedRoleIds.length}`,
    `Roles Drasil cannot remove: ${retained.length}`,
    `Member/channel bypasses: ${preview.memberAudit.bypasses.length}`,
    `Unremovable privilege blockers: ${preview.memberAudit.unremovablePrivilegeReasons.length}`,
    `Lockdown changes still required: ${preview.lockdown.plannedActions.length}`,
    preview.canContain
      ? 'Containment check: ready. Submitting the next form will park this case.'
      : 'Containment check: incomplete. The action will contain what it can, keep the case in review, and report every blocker.',
    '',
    'The user stays in the server. Their verification thread remains open so they can report recovery. No Discord timeout is applied.',
  ];
  if (retained.length > 0) {
    lines.push('', `Unmanageable roles: ${retained.join(', ')}`);
  }
  return {
    message: truncatePreview(lines.join('\n'), ACCOUNT_QUARANTINE_CONFIRMATION_MAX_LENGTH),
    verificationEventId: activeCase.id,
    confirmationFingerprint: data.fingerprint.slice(
      0,
      ACCOUNT_QUARANTINE_CONFIRMATION_FINGERPRINT_LENGTH
    ),
  };
}

export async function showAccountQuarantineModal(
  interaction: ButtonInteraction,
  userId: string,
  verificationEventId: string,
  previewFingerprint: string
): Promise<void> {
  const modal = new ModalBuilder()
    .setCustomId(
      `${ACCOUNT_QUARANTINE_MODAL_PREFIX}:${userId}:${verificationEventId}:${previewFingerprint}`
    )
    .setTitle('Quarantine Compromised Account');
  const reasonInput = new TextInputBuilder()
    .setCustomId(ACCOUNT_QUARANTINE_REASON_FIELD_ID)
    .setLabel('Why is this account being quarantined?')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(500)
    .setPlaceholder('Required for the moderation audit log.');
  modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(reasonInput));
  await interaction.showModal(modal);
}

export async function handleAccountQuarantineModalSubmit(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction
): Promise<void> {
  if (!interaction.guildId || !deps.accountQuarantineService) {
    await interaction.reply({
      content: 'Compromised-account quarantine is unavailable here.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (
    !(await hasAnyPermission(deps, interaction, interaction.guildId, getModerationPermissions()))
  ) {
    await replyPermissionDenied(
      interaction,
      'You need moderation permissions to quarantine a compromised account.'
    );
    return;
  }

  const [userId, previewedCaseId, previewedFingerprint] = interaction.customId
    .slice(`${ACCOUNT_QUARANTINE_MODAL_PREFIX}:`.length)
    .split(':');
  const reason = interaction.fields.getTextInputValue(ACCOUNT_QUARANTINE_REASON_FIELD_ID).trim();
  if (!userId || !previewedCaseId || !previewedFingerprint || !reason) {
    await interaction.reply({
      content: 'A target user and quarantine reason are required.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    if (!deps.application) throw new Error('Quarantine application is unavailable.');
    const context = createDiscordActionContext({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      requestId: interaction.id,
    });
    const result = requireQuarantineOutcome(
      await deps.application.quarantine.execute(context, {
        caseId: previewedCaseId,
        targetUserId: userId,
        reason,
        previewReference: { kind: 'discord_confirmation', fingerprint: previewedFingerprint },
      })
    );
    if (result.status === 'parked') {
      await interaction.editReply({
        content: `Quarantined <@${userId}> and parked the case. The user remains in the server and can reply in their open verification thread when they recover the account.`,
        allowedMentions: { parse: [] },
      });
      return;
    }

    await interaction.editReply({
      content: [
        `Containment for <@${userId}> is incomplete, so the case remains in review.`,
        `Failed role removals: ${result.failedRoleRemovals}.`,
        `Retained/unmanageable roles: ${result.retainedRoles}.`,
        `Member/channel bypasses: ${result.memberBypasses}.`,
        `Lockdown changes still required: ${result.lockdownChangesRequired}.`,
      ].join('\n'),
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('Error quarantining compromised account:', error);
    await interaction.editReply({
      content:
        error instanceof Error
          ? `Could not quarantine the compromised account: ${error.message}`
          : 'Could not quarantine the compromised account.',
    });
  }
}
