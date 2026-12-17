import { requireCaptchaOutcome } from '../../application/adapters/captcha';
import { type CaptchaCommand, type CaptchaOutcome } from '@drasil/application';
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
import type { InteractionDependencies } from './dependencies';
import { hasAnyPermission, getModerationPermissions, replyPermissionDenied } from './permissions';

export const CAPTCHA_BYPASS_MODAL_PREFIX = 'captcha:bypass';

const CAPTCHA_BYPASS_REASON_FIELD_ID = 'captcha_bypass_reason';

export async function showCaptchaBypassModal(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  parsed: ParsedAdminActionCustomId
): Promise<void> {
  if (!(await hasAnyPermission(deps, interaction, guildId, getModerationPermissions()))) {
    await replyPermissionDenied(
      interaction,
      'You need moderation permissions to continue without a security check.'
    );
    return;
  }
  if (!parsed.verificationEventId || !deps.captchaChallengeService) {
    await interaction.reply({
      content: 'This security check action is no longer available.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const challenge = await deps.captchaChallengeService.findByCaseId(parsed.verificationEventId);
  if (!challenge) {
    await interaction.reply({
      content: 'This security check action is no longer available.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const modal = new ModalBuilder()
    .setCustomId(
      `${CAPTCHA_BYPASS_MODAL_PREFIX}:${parsed.verificationEventId}:${challenge.id}:${challenge.generation}`
    )
    .setTitle('Continue Without Security Check');
  const reason = new TextInputBuilder()
    .setCustomId(CAPTCHA_BYPASS_REASON_FIELD_ID)
    .setLabel('Reason')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(1000);
  modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(reason));
  await interaction.showModal(modal);
}

export async function handleCaptchaBypassModalSubmit(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction
): Promise<void> {
  const guildId = interaction.guildId;
  const [prefix, action, verificationEventId, challengeId, generationValue] =
    interaction.customId.split(':');
  const generation = Number(generationValue);
  if (
    !guildId ||
    `${prefix}:${action}` !== CAPTCHA_BYPASS_MODAL_PREFIX ||
    !verificationEventId ||
    !challengeId ||
    !Number.isInteger(generation) ||
    generation < 1 ||
    !deps.captchaChallengeService
  ) {
    await interaction.reply({
      content: 'This security check action is no longer available.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!(await hasAnyPermission(deps, interaction, guildId, getModerationPermissions()))) {
    await interaction.reply({
      content: 'You need moderation permissions to continue without a security check.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const verificationEvent = await deps.verificationEventRepository.findById(verificationEventId);
    if (!verificationEvent || verificationEvent.server_id !== guildId) {
      throw new Error('The bound case changed before the security check could be bypassed.');
    }
    const reason = interaction.fields.getTextInputValue(CAPTCHA_BYPASS_REASON_FIELD_ID).trim();
    await executeCaptchaAction(deps, interaction, {
      kind: 'bypass_captcha_challenge',
      caseId: verificationEventId,
      targetUserId: verificationEvent.user_id,
      reason,
      expectedChallengeId: challengeId,
      expectedGeneration: generation,
    });
    await interaction.editReply({ content: 'Security check bypass recorded.' });
  } catch (error) {
    console.error('Failed to bypass CAPTCHA challenge from Discord:', error);
    await interaction.editReply({
      content:
        error instanceof Error ? error.message : 'The security check bypass could not be recorded.',
    });
  }
}

export async function executeCaptchaAction(
  deps: InteractionDependencies,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  command: CaptchaCommand
): Promise<CaptchaOutcome> {
  if (!deps.application || !interaction.guildId)
    throw new Error('CAPTCHA application is unavailable.');
  const context = createDiscordActionContext({
    guildId: interaction.guildId,
    userId: interaction.user.id,
    requestId: interaction.id,
  });
  deps.application.caseConfirmations.recordVerified(context, command);
  return requireCaptchaOutcome(await deps.application.captcha.execute(context, command));
}
