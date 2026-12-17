import { reportAnalysisMetadataSchema, projectReportIntakeState } from '@drasil/application';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  Guild,
  PermissionFlagsBits,
} from 'discord.js';
import { ReportIntake, ReportIntakeStatus } from '../../repositories/types';
import { canModerateReportIntake } from '../../utils/reportIntakeStaffAuthorization';
import {
  buildReportIntakeAdminBanCustomId,
  buildReportIntakeReviewCustomId,
  buildReportIntakeAdminCancelCustomId,
  buildReportIntakeAdminCloseCustomId,
  buildReportIntakeAdminConfirmCloseCustomId,
  isReportIntakeActionChannel,
} from '../../utils/reportIntakeAdminActions';
import type { ReportInteractionDependencies } from './dependencies';
import type { ReportIntakeAdminResponseMode, ReportIntakeAdminContext } from './contracts';
import {
  respondToReportIntakeAdminInteraction,
  getThreadChannel,
  fetchReportIntakeThread,
} from './responses';

async function mismatchedReportChannel(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  intake: ReportIntake
): Promise<boolean> {
  const savedAnalysis = reportAnalysisMetadataSchema.safeParse(
    intake.metadata && typeof intake.metadata === 'object' && !Array.isArray(intake.metadata)
      ? intake.metadata.analysis
      : null
  );
  const handoff = savedAnalysis.success ? savedAnalysis.data.handoff : null;
  const reviewChannelId = handoff && 'channelId' in handoff ? handoff.channelId : null;
  const currentChannelId = interaction.channelId;
  return Boolean(
    intake.thread_id &&
    currentChannelId &&
    currentChannelId !== intake.thread_id &&
    currentChannelId !== reviewChannelId &&
    !(await isReportIntakeActionChannel(
      deps.configService,
      guildId,
      currentChannelId,
      intake.thread_id
    ))
  );
}

export async function resolveReportIntakeAdminContext(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  intakeId: string,
  responseMode: ReportIntakeAdminResponseMode,
  options: { requireModerator: boolean } = { requireModerator: true }
): Promise<ReportIntakeAdminContext | null> {
  if (!deps.reportIntakeService) {
    await respondToReportIntakeAdminInteraction(
      interaction,
      { content: 'Report intake tracking is not available.', components: [] },
      responseMode
    );
    return null;
  }

  const guildId = interaction.guildId;
  if (!guildId) {
    await respondToReportIntakeAdminInteraction(
      interaction,
      { content: 'Report admin actions can only be used in a server.', components: [] },
      responseMode
    );
    return null;
  }

  const intake = await deps.reportIntakeService.findIntakeById(intakeId);
  if (!intake || intake.server_id !== guildId) {
    await respondToReportIntakeAdminInteraction(
      interaction,
      { content: 'This report intake could not be found.', components: [] },
      responseMode
    );
    return null;
  }

  if (await mismatchedReportChannel(deps, interaction, guildId, intake)) {
    await respondToReportIntakeAdminInteraction(
      interaction,
      { content: 'This report action does not match the current thread.', components: [] },
      responseMode
    );
    return null;
  }

  const guild = (interaction.guild as Guild | null) ?? (await deps.client.guilds.fetch(guildId));
  const canModerate = await canModerateReportIntake(guild, interaction.user.id, deps.configService);
  if (options.requireModerator && !canModerate) {
    await respondToReportIntakeAdminInteraction(
      interaction,
      { content: 'You need moderation permissions to use report admin actions.', components: [] },
      responseMode
    );
    return null;
  }

  const currentThread = getThreadChannel(interaction.channel);
  const thread =
    currentThread && (!intake.thread_id || currentThread.id === intake.thread_id)
      ? currentThread
      : await fetchReportIntakeThread(deps, intake.thread_id);

  return { intake, thread, canModerate };
}

async function reviewControls(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  context: ReportIntakeAdminContext,
  state: ReturnType<typeof projectReportIntakeState>
): Promise<ActionRowBuilder<ButtonBuilder>[] | null> {
  const reviewRows: ActionRowBuilder<ButtonBuilder>[] = [];
  if (state.submission && state.confirmedTargetUserId && !context.intake.closed_at) {
    if (interaction.message.author.id !== deps.client.user?.id) return null;
    reviewRows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildReportIntakeReviewCustomId(
              'recover_submission',
              state.id,
              state.evidenceRevision,
              state.submission.token
            )
          )
          .setLabel('Reconcile submission')
          .setStyle(ButtonStyle.Primary)
      )
    );
  } else if (state.status === 'needs_admin_confirmation' && state.staged) {
    if (
      !state.promptMessageId ||
      state.presentationRevision !== state.evidenceRevision ||
      interaction.message.id !== state.promptMessageId ||
      interaction.message.author.id !== deps.client.user?.id
    ) {
      await interaction.editReply({
        content: 'Use the latest moderator review message.',
        components: [],
      });
      return null;
    }
    reviewRows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildReportIntakeReviewCustomId(
              'select_target',
              state.id,
              state.evidenceRevision,
              state.promptMessageId
            )
          )
          .setLabel('Confirm target')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(
            buildReportIntakeReviewCustomId(
              'resolve_review',
              state.id,
              state.evidenceRevision,
              state.promptMessageId
            )
          )
          .setLabel('Resolve review')
          .setStyle(ButtonStyle.Secondary)
      )
    );
  }
  return reviewRows;
}

function reportBanUnavailable(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  context: ReportIntakeAdminContext,
  banEnabled: boolean
): string | null {
  const { intake } = context;
  if (intake.status !== ReportIntakeStatus.SUBMITTED)
    return 'Only submitted reports can be banned.';
  if (!intake.confirmed_target_user_id) return 'Confirm the report target before banning.';
  if (
    intake.metadata &&
    typeof intake.metadata === 'object' &&
    !Array.isArray(intake.metadata) &&
    intake.metadata.report_ban_operation_id
  )
    return 'A ban is already being processed for this report.';
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.BanMembers))
    return 'Requires Ban Members permission.';
  if (!banEnabled) return 'Moderator ban actions are disabled for this server.';
  if (!deps.showReportBan) return 'Report ban actions are unavailable.';
  return null;
}

export async function showReportIntakeAdminMenu(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  context: ReportIntakeAdminContext
): Promise<void> {
  const state = projectReportIntakeState(context.intake);
  const reviewRows = await reviewControls(deps, interaction, context, state);
  if (!reviewRows) return;
  const config = await deps.configService.getServerConfig(context.intake.server_id);
  const banEnabled = getDetectionResponseSettings(config.settings).moderatorBanActionEnabled;
  const banUnavailableReason = reportBanUnavailable(deps, interaction, context, banEnabled);
  await respondToReportIntakeAdminInteraction(
    interaction,
    {
      content: [
        buildReportIntakeAdminMenuMessage(context.intake),
        state.submission
          ? `Submission: ${state.submission.state.replace('_', ' ')}. Reconcile recorded completion before resolving; a call still in progress cannot be closed without completion proof.`
          : null,
        banUnavailableReason ? `Ban unavailable: ${banUnavailableReason}` : null,
      ]
        .filter(Boolean)
        .join('\n'),
      components: [
        ...reviewRows,
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(buildReportIntakeAdminCloseCustomId(context.intake.id))
            .setLabel('Close Report')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(!context.intake.thread_id),
          new ButtonBuilder()
            .setCustomId(buildReportIntakeAdminBanCustomId(context.intake.id))
            .setLabel('Ban')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(Boolean(banUnavailableReason))
        ),
      ],
    },
    'reply'
  );
}

export async function showReportIntakeCloseConfirmation(
  interaction: ButtonInteraction,
  intake: ReportIntake
): Promise<void> {
  const unselected =
    !intake.confirmed_target_user_id &&
    (intake.status === ReportIntakeStatus.COLLECTING_EVIDENCE ||
      intake.status === ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION);
  const consequence = unselected
    ? 'No report has been submitted.'
    : intake.status === ReportIntakeStatus.SUBMITTED
      ? 'The submitted report will remain recorded.'
      : intake.confirmed_target_user_id
        ? 'The selected person and saved evidence will remain recorded.'
        : 'Saved evidence will remain recorded.';
  await respondToReportIntakeAdminInteraction(
    interaction,
    {
      content: `Close this report thread? ${consequence}`,
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(buildReportIntakeAdminConfirmCloseCustomId(intake.id))
            .setLabel('Close report')
            .setStyle(ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId(buildReportIntakeAdminCancelCustomId(intake.id))
            .setLabel('Keep open')
            .setStyle(ButtonStyle.Secondary)
        ),
      ],
    },
    'update'
  );
}

function buildReportIntakeAdminMenuMessage(intake: ReportIntake): string {
  const targetLine = intake.confirmed_target_user_id
    ? `Target: <@${intake.confirmed_target_user_id}>`
    : 'Target: not confirmed yet.';

  return [
    `Admin actions for report intake \`${intake.id}\`.`,
    `Reporter: <@${intake.reporter_id}>`,
    targetLine,
    `Status: ${intake.status}`,
  ].join('\n');
}
