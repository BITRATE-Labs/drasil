import { buildReportIntakePresentation } from '../../utils/reportIntakePresentation';
import { readReporterPresentation } from '../../utils/reportIntakePresentationMetadata';
import { requestSlashCommandConfirmation } from '../../utils/slashCommandConfirmations';
import {
  reportAnalysisMetadataSchema,
  projectReportIntakeState,
  type ReportCommand,
} from '@drasil/application';
import { createDiscordActionContext } from '../../application/context';
import { ReportThreadCloseError } from '../../application/adapters/reports';
import {
  ActionRowBuilder,
  ButtonInteraction,
  MessageFlags,
  ModalSubmitInteraction,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { ReportIntake } from '../../repositories/types';
import { formatInlineIdentifier } from '../../utils/discordUserIdentity';
import { canModerateReportIntake } from '../../utils/reportIntakeStaffAuthorization';
import {
  buildReportIntakeAdminActionCustomId,
  type ParsedReportIntakeAdminActionCustomId,
  parseReportIntakeAdminActionCustomId,
} from '../../utils/reportIntakeAdminActions';
import type { ReportInteractionDependencies } from './dependencies';
import type { ReportIntakeAdminResponseMode, ReportIntakeAdminContext } from './contracts';
import {
  respondToReportIntakeAdminInteraction,
  deferReportIntakeAdminInteraction,
} from './responses';
import {
  resolveReportIntakeAdminContext,
  showReportIntakeAdminMenu,
  showReportIntakeCloseConfirmation,
} from './adminMenu';
import { closeReportIntake, clearReportIntakeThreadButtons } from './closeout';

function isReviewAction(action: string): boolean {
  return (
    action === 'select_target' || action === 'resolve_review' || action === 'recover_submission'
  );
}

function isThreadAction(action: string): boolean {
  return ['thread_close', 'thread_confirm_close', 'thread_keep_open'].includes(action);
}

async function openIdentityReview(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  parsed: ParsedReportIntakeAdminActionCustomId,
  customId: string
): Promise<void> {
  const intake = await currentIdentityReview(deps, interaction, parsed);
  if (!intake) {
    await interaction.reply({
      content: 'Use the latest moderator review message.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const target = parsed.action === 'select_target';
  const recovery = parsed.action === 'recover_submission';
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(customId)
      .setTitle(
        target
          ? 'Confirm report target'
          : recovery
            ? 'Reconcile submission'
            : 'Resolve identity review'
      )
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId(target ? 'target' : 'reason')
            .setLabel(
              target
                ? 'Current server member ID'
                : recovery
                  ? 'Verified outcome and reason'
                  : 'Reason for resolving without a target'
            )
            .setStyle(target ? TextInputStyle.Short : TextInputStyle.Paragraph)
            .setRequired(true)
            .setMaxLength(target ? 20 : 1000)
        )
      )
      .addComponents(
        ...(recovery
          ? [
              new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder()
                  .setCustomId('verifiedOutcome')
                  .setLabel('Type not_applied or handled_separately')
                  .setStyle(TextInputStyle.Short)
                  .setRequired(true)
                  .setMaxLength(30)
              ),
            ]
          : [])
      )
  );
}

async function handleThreadControls(
  interaction: ButtonInteraction,
  parsed: ParsedReportIntakeAdminActionCustomId,
  context: ReportIntakeAdminContext
): Promise<boolean> {
  if (interaction.user.id !== context.intake.reporter_id && !context.canModerate) {
    await interaction.editReply({
      content: 'Only the reporter or a moderator can close this report.',
      components: [],
    });
    return true;
  }
  if (parsed.action === 'thread_keep_open') {
    await interaction.deleteReply();
    return true;
  }
  if (parsed.action === 'thread_close' && readReporterPresentation(context.intake)) {
    const state = projectReportIntakeState(context.intake);
    const review = state.status === 'submitted' || state.status === 'needs_admin_confirmation';
    const payload = buildReportIntakePresentation({
      kind: review ? 'close_review' : 'close_draft',
      actions: [
        {
          label: 'Keep open',
          customId: buildReportIntakeAdminActionCustomId('thread_keep_open', context.intake.id),
          primary: true,
        },
        {
          label: review ? 'Close thread' : 'Close report',
          customId: buildReportIntakeAdminActionCustomId('thread_confirm_close', context.intake.id),
        },
      ],
    });
    await interaction.editReply({
      content: payload.content,
      embeds: payload.embeds,
      components: payload.components,
    } as Parameters<ButtonInteraction['editReply']>[0]);
    return true;
  }
  return false;
}

async function runAdminAction(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  parsed: ParsedReportIntakeAdminActionCustomId,
  responseMode: ReportIntakeAdminResponseMode
): Promise<void> {
  await deferReportIntakeAdminInteraction(interaction, responseMode);

  const context = await resolveReportIntakeAdminContext(
    deps,
    interaction,
    parsed.intakeId,
    responseMode,
    // The in-thread close button is reporter-facing; closeIntakeForThread applies the
    // reporter-or-staff rule itself, so do not gate the lookup on moderation permissions.
    {
      requireModerator: !isThreadAction(parsed.action),
    }
  );
  if (!context) {
    return;
  }

  if (isThreadAction(parsed.action) && (await handleThreadControls(interaction, parsed, context)))
    return;
  if (parsed.action === 'menu') {
    await showReportIntakeAdminMenu(deps, interaction, context);
    return;
  }

  if (parsed.action === 'close') {
    await showReportIntakeCloseConfirmation(interaction, context.intake);
    return;
  }

  const closed = await closeReportIntake(deps, interaction, context);
  if (closed && parsed.action === 'thread_close') {
    await clearReportIntakeThreadButtons(interaction);
  }
}

export async function handleReportIntakeAdminAction(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  customId: string
): Promise<void> {
  const parsed = parseReportIntakeAdminActionCustomId(customId);
  const responseMode: ReportIntakeAdminResponseMode =
    !parsed || parsed.action === 'menu' || parsed.action === 'thread_close' ? 'reply' : 'update';

  try {
    if (!parsed) {
      await respondToReportIntakeAdminInteraction(
        interaction,
        { content: 'Unknown report admin action.', components: [] },
        responseMode
      );
      return;
    }

    if (isReviewAction(parsed.action)) {
      await openIdentityReview(deps, interaction, parsed, customId);
      return;
    }
    if (parsed.action === 'ban') {
      if (deps.showReportBan) await deps.showReportBan(interaction, parsed.intakeId);
      else
        await interaction.reply({
          content: 'Report ban actions are unavailable.',
          flags: MessageFlags.Ephemeral,
        });
      return;
    }

    if (parsed.action === 'cancel') {
      await respondToReportIntakeAdminInteraction(
        interaction,
        { content: 'Cancelled.', components: [] },
        'update'
      );
      return;
    }

    await runAdminAction(deps, interaction, parsed, responseMode);
  } catch (error) {
    console.error('Error handling report intake admin action:', error);
    await respondToReportIntakeAdminInteraction(
      interaction,
      {
        content:
          error instanceof ReportThreadCloseError
            ? error.message
            : 'An error occurred while processing this report admin action.',
        components: [],
      },
      responseMode
    ).catch((replyError) => {
      console.warn('Failed to respond to report intake admin action error:', replyError);
    });
  }
}

const staleIdentityReview = (
  intake: ReportIntake,
  parsed: ParsedReportIntakeAdminActionCustomId
): boolean => {
  const state = projectReportIntakeState(intake);
  if (parsed.action === 'recover_submission')
    return (
      !state.submission ||
      state.submission.token !== parsed.submissionToken ||
      !state.confirmedTargetUserId ||
      state.claimed ||
      intake.closed_at !== null ||
      parsed.evidenceRevision !== state.evidenceRevision
    );
  return Boolean(
    state.status !== 'needs_admin_confirmation' ||
    state.confirmedTargetUserId ||
    state.claimed ||
    parsed.evidenceRevision !== state.evidenceRevision ||
    state.presentationRevision !== state.evidenceRevision ||
    !parsed.promptMessageId ||
    parsed.promptMessageId !== state.promptMessageId
  );
};

const isReviewChannel = (
  intake: ReportIntake,
  interaction: ButtonInteraction | ModalSubmitInteraction
): boolean => {
  const analysis = reportAnalysisMetadataSchema.safeParse(
    intake.metadata && typeof intake.metadata === 'object' && !Array.isArray(intake.metadata)
      ? intake.metadata.analysis
      : null
  );
  const handoff = analysis.success ? analysis.data.handoff : null;
  return (
    interaction.channelId === intake.thread_id ||
    Boolean(handoff && 'channelId' in handoff && interaction.channelId === handoff.channelId)
  );
};

async function currentIdentityReview(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  parsed: ParsedReportIntakeAdminActionCustomId
): Promise<ReportIntake | null> {
  const intake = await deps.reportIntakeService?.findIntakeById(parsed.intakeId);
  if (!intake || !interaction.guildId || intake.server_id !== interaction.guildId) return null;
  if (staleIdentityReview(intake, parsed)) return null;
  if (!isReviewChannel(intake, interaction)) return null;
  const guild = await deps.client.guilds.fetch(interaction.guildId);
  return (await canModerateReportIntake(guild, interaction.user.id, deps.configService))
    ? intake
    : null;
}

interface ReviewConfirmation {
  command: ReportCommand;
  message: string;
}

interface ReviewBinding {
  intake: ReportIntake;
  threadId: string;
  revision: number;
  parsed: ParsedReportIntakeAdminActionCustomId;
}

async function prepareTargetConfirmation(
  deps: ReportInteractionDependencies,
  interaction: ModalSubmitInteraction,
  { intake, threadId, revision, parsed }: ReviewBinding
): Promise<ReviewConfirmation | null> {
  if (!parsed.promptMessageId) throw new Error('Missing report confirmation binding');
  const targetUserId = interaction.fields.getTextInputValue('target').trim();
  const guild = await deps.client.guilds.fetch(intake.server_id);
  const member = /^\d{17,20}$/.test(targetUserId)
    ? await guild.members.fetch({ user: targetUserId, force: true }).catch(() => null)
    : null;
  if (
    !member ||
    member.id !== targetUserId ||
    targetUserId === intake.reporter_id ||
    targetUserId === interaction.user.id
  ) {
    await interaction.editReply({
      content: 'Choose a current server member other than the reporter or yourself.',
    });
    return null;
  }
  const command: ReportCommand = {
    kind: 'confirm_intake_candidate',
    intakeId: intake.id,
    threadId,
    promptMessageId: parsed.promptMessageId,
    expectedEvidenceRevision: revision,
    targetUserId,
  };
  const message = `Submit this report for ${formatInlineIdentifier(member.user.username)} (${targetUserId})? Saved evidence will be submitted using the existing report policy.`;
  return { command, message };
}

async function prepareReviewResolution(
  interaction: ModalSubmitInteraction,
  { intake, revision, parsed }: ReviewBinding
): Promise<ReviewConfirmation | null> {
  const reason = interaction.fields.getTextInputValue('reason').trim();
  if (!reason) {
    await interaction.editReply({ content: 'Include a reason for resolving this review.' });
    return null;
  }
  const recovery = parsed.action === 'recover_submission';
  const verifiedOutcome = recovery
    ? interaction.fields.getTextInputValue('verifiedOutcome').trim()
    : null;
  if (recovery && verifiedOutcome !== 'not_applied' && verifiedOutcome !== 'handled_separately') {
    await interaction.editReply({
      content:
        'Record the verified outcome as not_applied or handled_separately. A submission still in progress cannot be resolved.',
    });
    return null;
  }
  const command: ReportCommand = {
    kind: 'close_report_intake',
    intakeId: intake.id,
    closeMode:
      recovery && parsed.submissionToken && verifiedOutcome
        ? {
            kind: 'resolve_submission',
            token: parsed.submissionToken,
            reason,
            verifiedOutcome: verifiedOutcome as 'not_applied' | 'handled_separately',
          }
        : { kind: 'resolve_review', reason },
    promptMessageId: parsed.promptMessageId,
    expectedEvidenceRevision: revision,
  };
  const message = recovery
    ? `Reconcile the recorded submission first. If no completed receipt exists and the call has settled, resolve review using your verified outcome (${verifiedOutcome}). This does not retry submission or clear the selected target. Reason: ${reason}`
    : `Resolve this identity review without selecting a target? Saved evidence remains recorded. Reason: ${reason}`;
  return { command, message };
}

export async function handleReportIntakeReviewModal(
  deps: ReportInteractionDependencies,
  interaction: ModalSubmitInteraction
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const parsed = parseReportIntakeAdminActionCustomId(interaction.customId);
    if (!parsed || !isReviewAction(parsed.action)) {
      await interaction.editReply({ content: 'This report review form is invalid.' });
      return;
    }
    const intake = await currentIdentityReview(deps, interaction, parsed);
    if (
      !intake ||
      !intake.thread_id ||
      (!parsed.promptMessageId && !parsed.submissionToken) ||
      parsed.evidenceRevision === undefined
    ) {
      await interaction.editReply({ content: 'Use the latest moderator review message.' });
      return;
    }
    const binding = {
      intake,
      threadId: intake.thread_id,
      revision: parsed.evidenceRevision,
      parsed,
    };
    const confirmation =
      parsed.action === 'select_target'
        ? await prepareTargetConfirmation(deps, interaction, binding)
        : await prepareReviewResolution(interaction, binding);
    if (!confirmation) return;
    const { command, message } = confirmation;
    await requestSlashCommandConfirmation(interaction, {
      message,
      confirmLabel: parsed.action === 'select_target' ? 'Submit report' : 'Resolve review',
      execute: async (button) => {
        await button.deferUpdate();
        if (!deps.reports) throw new Error('Report application is unavailable.');
        const result = await deps.reports.execute(
          createDiscordActionContext({
            guildId: intake.server_id,
            userId: button.user.id,
            requestId: button.id,
          }),
          command
        );
        const content =
          result.kind === 'denied'
            ? 'The report or your permissions changed. Use the latest moderator review message.'
            : result.outcome.kind === 'confirm_intake_candidate'
              ? result.outcome.message
              : result.outcome.kind === 'close_report_intake'
                ? result.outcome.result.message
                : 'Report action completed.';
        await button.editReply({ content, components: [], allowedMentions: { parse: [] } });
      },
    });
  } catch (error) {
    console.error('Failed to prepare report identity review:', error);
    await interaction.editReply({
      content: 'Could not prepare this report action. Use the latest moderator review message.',
      components: [],
    });
  }
}
