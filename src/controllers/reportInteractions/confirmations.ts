import { readReporterPresentation, reportRoot } from '../../utils/reportIntakePresentationMetadata';
import { projectReportIntakeState } from '@drasil/application';
import { ButtonInteraction, ComponentType, Guild, MessageFlags } from 'discord.js';
import {
  getReportConfirmationUnavailableMessage,
  getReportConfirmationMessageIds,
  REPORT_INTAKE_CONFIRM_CUSTOM_ID_PREFIX,
  REPORT_INTAKE_REJECT_CUSTOM_ID_PREFIX,
} from '../../services/ReportIntakeService';
import { ReportIntake } from '../../repositories/types';
import { canModerateReportIntake } from '../../utils/reportIntakeStaffAuthorization';
import type { ReportInteractionDependencies } from './dependencies';
import { executeReport, getThreadChannel } from './responses';

async function readSelection(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  customId: string
): Promise<{
  intake: ReportIntake;
  intakeId: string;
  targetUserId: string;
  promptToken?: string;
} | null> {
  if (!deps.reportIntakeService) {
    await interaction.editReply({ content: 'Report intake tracking is not available.' });
    return null;
  }

  const [, intakeId, targetUserId, promptToken] = customId.split(':');
  if (!intakeId || !targetUserId) {
    await interaction.editReply({ content: 'This report confirmation button is invalid.' });
    return null;
  }
  if (targetUserId === interaction.user.id) {
    await interaction.editReply({ content: 'You cannot report yourself.' });
    return null;
  }

  const context = await resolveReportConfirmationContext(deps, interaction, intakeId);
  if (!context) return null;
  if (
    readReporterPresentation(context.intake) &&
    promptToken !== reportRoot(context.intake).last_confirmation_prompt_token
  ) {
    await interaction.editReply({
      content: 'Use the latest confirmation message in this thread.',
    });
    return null;
  }
  const guild = context.guild;
  const targetMember = await guild.members
    .fetch({ user: targetUserId, force: true })
    .catch(() => null);
  if (!targetMember) {
    await interaction.editReply({
      content: 'The confirmed target is no longer available in this server.',
    });
    return null;
  }
  return { intake: context.intake, intakeId, targetUserId, promptToken };
}

export async function handleReportIntakeConfirm(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  customId: string
): Promise<void> {
  if (customId.startsWith(`${REPORT_INTAKE_REJECT_CUSTOM_ID_PREFIX}:`)) {
    await deps.actions.handleReportIntakeReject(interaction, customId);
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  let selectionAccepted = false;
  let submissionSucceeded = false;
  let statusRecorded = false;

  try {
    const selection = await readSelection(deps, interaction, customId);
    if (!selection) return;
    const { intake, intakeId, targetUserId, promptToken } = selection;
    const outcome = await executeReport(deps, interaction, {
      kind: 'confirm_intake_candidate',
      ...(promptToken ? { promptToken } : {}),
      intakeId,
      targetUserId,
      threadId: interaction.channelId,
      promptMessageId: interaction.message.id,
      ...(projectReportIntakeState(intake).staged
        ? { expectedEvidenceRevision: intake.evidence_revision }
        : {}),
    });
    if (outcome.kind !== 'confirm_intake_candidate') return;
    if (outcome.status !== 'submitted') {
      await interaction.editReply({ content: outcome.message });
      return;
    }
    selectionAccepted = true;
    submissionSucceeded = true;
    statusRecorded = outcome.statusRecorded === true;
    const acknowledgement = statusRecorded
      ? 'Report submitted.'
      : "Report submitted. Drasil couldn't record its final status. Please ask a moderator to review this thread.";
    await interaction
      .editReply({ content: acknowledgement })
      .catch((error: unknown) => console.warn('Failed to deliver report receipt:', error));
  } catch (error) {
    console.error(
      'Error confirming report intake target:',
      { selectionAccepted, submissionSucceeded, statusRecorded },
      error
    );
    await interaction
      .editReply({
        content: submissionSucceeded
          ? "Report submitted. Drasil couldn't record its final status. Please ask a moderator to review this thread."
          : "Drasil couldn't finish submitting this report. Please ask a moderator to review this thread.",
      })
      .catch((replyError: unknown) =>
        console.warn('Failed to deliver report outcome:', replyError)
      );
  }
}

export async function handleReportIntakeReject(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  customId: string
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    if (!deps.reportIntakeService) {
      await interaction.editReply({ content: 'Report intake tracking is not available.' });
      return;
    }

    const [, intakeId, promptToken] = customId.split(':');
    if (!intakeId || !promptToken) {
      await interaction.editReply({ content: 'This report answer button is invalid.' });
      return;
    }

    const context = await resolveReportConfirmationContext(deps, interaction, intakeId);
    if (!context) return;

    const outcome = await executeReport(deps, interaction, {
      kind: 'reject_intake_candidates',
      intakeId,
      threadId: interaction.channelId,
      promptMessageId: interaction.message.id,
      ...(projectReportIntakeState(context.intake).staged
        ? { expectedEvidenceRevision: context.intake.evidence_revision }
        : {}),
      promptToken,
    });
    if (outcome.kind !== 'reject_intake_candidates') return;
    const result = outcome.result;
    await interaction.editReply({ content: result.message }).catch((error: unknown) => {
      console.warn('Failed to deliver report selection result:', error);
    });

    if (result.rejected && !projectReportIntakeState(context.intake).staged) {
      const threadChannel = getThreadChannel(interaction.channel);
      if (threadChannel) {
        await threadChannel
          .send({
            content:
              'No report submitted. Add a username, user ID, message link, or another screenshot.',
            allowedMentions: { parse: [] },
          })
          .catch((error: unknown) => {
            console.warn('Failed to deliver saved report rejection follow-up:', error);
          });
      }
    }
  } catch (error) {
    console.error('Error rejecting report intake target:', error);
    await interaction.editReply({
      content: 'An error occurred while recording that answer. Please try again later.',
    });
  }
}

function matchesReportThread(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  intake: ReportIntake
): boolean {
  return !(
    !deps.client.user ||
    interaction.message.author.id !== deps.client.user.id ||
    interaction.channelId !== intake.thread_id ||
    interaction.channel?.id !== intake.thread_id ||
    !getThreadChannel(interaction.channel)
  );
}

async function resolveReportConfirmationContext(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  intakeId: string
): Promise<{ intake: ReportIntake; guild: Guild; canModerate: boolean } | null> {
  const intake = await deps.reportIntakeService?.findIntakeById(intakeId);
  if (!intake || !interaction.guildId || intake.server_id !== interaction.guildId) {
    await interaction.editReply({ content: 'This report could not be found.' });
    return null;
  }
  if (!matchesReportThread(deps, interaction, intake)) {
    await interaction.editReply({
      content: 'This confirmation does not match the report thread.',
    });
    return null;
  }
  const guild =
    (interaction.guild as Guild | null) ?? (await deps.client.guilds.fetch(interaction.guildId));
  const canModerate =
    intake.reporter_id === interaction.user.id
      ? false
      : await canModerateReportIntake(guild, interaction.user.id, deps.configService);
  if (intake.reporter_id !== interaction.user.id && !canModerate) {
    await interaction.editReply({
      content: 'Only the reporter or a moderator can change this selection.',
    });
    return null;
  }
  if (!(await confirmationIsCurrent(deps, interaction, intake))) return null;
  return { intake, guild, canModerate };
}

async function confirmationIsCurrent(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  intake: ReportIntake
): Promise<boolean> {
  const stateUnavailable = getReportConfirmationUnavailableMessage(intake);
  const enabledControl = interaction.message.components.some(
    (row) =>
      row.type === ComponentType.ActionRow &&
      row.components.some(
        (button) =>
          button.type === ComponentType.Button &&
          'customId' in button &&
          button.customId === interaction.customId &&
          !button.disabled
      )
  );
  if (!stateUnavailable && !enabledControl) {
    await interaction.editReply({
      content: 'Use the latest confirmation message in this thread.',
    });
    return false;
  }
  const metadata = intake.metadata;
  const currentId =
    metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? metadata.last_confirmation_prompt_message_id
      : null;
  const stalePrompt = typeof currentId === 'string' && currentId !== interaction.message.id;
  const unavailable =
    stateUnavailable ??
    (stalePrompt ? 'Use the latest confirmation message in this thread.' : null);
  if (unavailable) {
    const ids = stalePrompt
      ? [interaction.message.id]
      : getReportConfirmationMessageIds(intake, interaction.message.id);
    await deps.threadManager
      .retireReportConfirmationPrompts(intake, ids)
      .catch((error: unknown) =>
        console.warn('Failed to retire stale report confirmation:', error)
      );
    await interaction.editReply({ content: unavailable });
    return false;
  }
  return true;
}

export function isReportIntakeConfirmCustomId(customId: string): boolean {
  return (
    customId.startsWith(`${REPORT_INTAKE_CONFIRM_CUSTOM_ID_PREFIX}:`) ||
    customId.startsWith(`${REPORT_INTAKE_REJECT_CUSTOM_ID_PREFIX}:`)
  );
}
