import { handleCaptchaImageInteraction } from '../captchaImageInteractions';
import { createBotCaptchaImageActions } from '../../application/adapters/captchaImage';
import { ModalSubmitInteraction } from 'discord.js';
import { REPORT_MESSAGE_MODAL_PREFIX } from '../../utils/userReportSettings';
import { SETUP_VERIFICATION_MODAL_ID } from '../../constants/setupVerificationWizard';
import { REPORT_USER_TYPED_MODAL_ID } from '../ReportInteractionHandler';
import {
  parseOpenCaseContextModalCustomId,
  parseOpenCaseMessageContextModalCustomId,
} from '../CaseCommandHandler';
import { isModerationReasonForm } from '../../utils/moderationReasonForms';
import type { InteractionDependencies } from './dependencies';
import { CAPTCHA_BYPASS_MODAL_PREFIX, handleCaptchaBypassModalSubmit } from './captcha';
import { handleModerationActionConfirmationModalSubmit } from './moderationForms';
import { handleOpenCaseContextModalSubmit } from './caseActions';
import { ACCOUNT_QUARANTINE_MODAL_PREFIX, handleAccountQuarantineModalSubmit } from './quarantine';

export async function handleModalSubmit(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction
): Promise<void> {
  if (
    await handleCaptchaImageInteraction(
      interaction,
      deps.application?.captchaImage ?? createBotCaptchaImageActions(null)
    )
  )
    return;
  if (interaction.customId.startsWith(`${CAPTCHA_BYPASS_MODAL_PREFIX}:`)) {
    await handleCaptchaBypassModalSubmit(deps, interaction);
    return;
  }
  if (isModerationReasonForm(interaction.customId)) {
    await handleModerationActionConfirmationModalSubmit(deps, interaction);
    return;
  }

  const openCaseMessageContext = parseOpenCaseMessageContextModalCustomId(interaction.customId);
  if (openCaseMessageContext) {
    await handleOpenCaseContextModalSubmit(deps, interaction, openCaseMessageContext);
    return;
  }

  const openCaseTargetUserId = parseOpenCaseContextModalCustomId(interaction.customId);
  if (openCaseTargetUserId) {
    await handleOpenCaseContextModalSubmit(deps, interaction, {
      targetUserId: openCaseTargetUserId,
    });
    return;
  }

  if (deps.reportInteractionHandler.isReportIntakeAdminActionCustomId(interaction.customId)) {
    await deps.reportInteractionHandler.handleReportIntakeReviewModal(interaction);
    return;
  }
  switch (interaction.customId) {
    case REPORT_USER_TYPED_MODAL_ID:
      await deps.reportInteractionHandler.handleReportUserModalSubmit(interaction);
      return;
    case SETUP_VERIFICATION_MODAL_ID:
      await deps.setupVerificationModalHandler.handleSetupVerificationModalSubmit(interaction);
      return;
    default:
      if (interaction.customId.startsWith(`${ACCOUNT_QUARANTINE_MODAL_PREFIX}:`)) {
        await handleAccountQuarantineModalSubmit(deps, interaction);
        return;
      }
      if (interaction.customId.startsWith(`${REPORT_MESSAGE_MODAL_PREFIX}:`)) {
        await deps.reportInteractionHandler.handleReportMessageModalSubmit(interaction);
        return;
      }
      console.log(
        `[InteractionHandler] Ignoring unknown modal submission: ${interaction.customId}`
      );
  }
}
