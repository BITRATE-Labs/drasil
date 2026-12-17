import type { ReportOutcome } from '@drasil/application';
import {
  ButtonInteraction,
  ChannelType,
  InteractionContextType,
  MessageFlags,
  ModalSubmitInteraction,
} from 'discord.js';
import { formatInlineIdentifier } from '../../utils/discordUserIdentity';
import { REPORT_MESSAGE_REASON_FIELD_ID } from '../../utils/userReportSettings';
import type { ReportInteractionDependencies } from './dependencies';
import { executeReport } from './responses';
import { REPORT_USER_TARGET_FIELD_ID, REPORT_USER_REASON_FIELD_ID } from './contracts';

function openingReceipt(
  outcome: Extract<ReportOutcome, { kind: 'start_report_intake' }>,
  guildId: string
): string {
  return outcome.status === 'opened'
    ? `Opened a private report thread: ${outcome.threadUrl}\nAdd what happened there.`
    : outcome.status === 'activation_failed'
      ? `Could not finish setting up the private report thread. Please ask a server admin to check Drasil thread permissions.${outcome.intake?.threadId ? `\nSaved report: https://discord.com/channels/${guildId}/${outcome.intake.threadId}` : ''}`
      : 'Could not open a private report thread. Please ask a server admin to check Drasil thread permissions.';
}

export async function handleReportUserInitiate(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  let openedThreadUrl: string | null = null;

  try {
    if (!deps.reportIntakeService) {
      await interaction.editReply({ content: 'Report intake tracking is not available.' });
      return;
    }

    const guildId = interaction.guildId;
    if (!guildId) {
      await interaction.editReply({
        content: 'Report intake threads can only be opened in a server.',
      });
      return;
    }

    if (interaction.channel?.type !== ChannelType.GuildText) {
      await interaction.editReply({
        content: 'Report intake threads can only be opened from a server text channel.',
      });
      return;
    }

    const guild = await deps.client.guilds.fetch(guildId);
    const reporter = await guild.members.fetch(interaction.user.id).catch(() => null);
    if (!reporter) {
      await interaction.editReply({
        content:
          'Could not open a report thread because your server membership could not be loaded.',
      });
      return;
    }

    const outcome = await executeReport(deps, interaction, {
      kind: 'start_report_intake',
      channelId: interaction.channel.id,
    });
    if (outcome.kind !== 'start_report_intake') return;
    if (outcome.status === 'existing' && outcome.intake) {
      await interaction.editReply({
        content: buildExistingReportIntakeMessage(guildId, outcome.intake.threadId),
      });
      return;
    }
    if (outcome.status === 'opened') openedThreadUrl = outcome.threadUrl ?? null;
    const content = openingReceipt(outcome, guildId);
    await interaction.editReply({ content });
  } catch (error) {
    console.error('Error opening report intake thread:', error);
    const content = openedThreadUrl
      ? `Opened a private report thread: ${openedThreadUrl}\nAdd what happened there.`
      : 'An error occurred while opening the report thread. Please try again later.';
    await interaction.editReply({ content }).catch((replyError) => {
      console.warn('Failed to update report intake interaction after setup error:', replyError);
    });
  }
}

interface MessageReportForm {
  messageId: string;
  channelId: string;
  targetUserId: string;
  guildId?: string;
  contextRaw: string;
  reason?: string;
}

async function readMessageReport(
  deps: ReportInteractionDependencies,
  interaction: ModalSubmitInteraction
): Promise<MessageReportForm | null> {
  const [, messageId, channelId, targetUserId, guildIdRaw, contextRaw] =
    interaction.customId.split(':');
  if (!messageId || !channelId || !targetUserId || !guildIdRaw || !contextRaw) {
    await interaction.reply({
      content: 'This report form is invalid. Please try reporting the message again.',
      flags: MessageFlags.Ephemeral,
    });
    return null;
  }

  const reason =
    interaction.fields.getTextInputValue(REPORT_MESSAGE_REASON_FIELD_ID).trim() || undefined;
  const guildId = guildIdRaw === '0' ? undefined : guildIdRaw;
  if (guildId) {
    const reasonRequired = await deps.reportSubmissionService.getReasonRequired(guildId);
    if (reasonRequired && !reason) {
      await interaction.reply({
        content: 'Please include a reason for this report.',
        flags: MessageFlags.Ephemeral,
      });
      return null;
    }
  }

  return { messageId, channelId, targetUserId, guildId, contextRaw, reason };
}

function reportOutcomeMessage(reportSubmitted: boolean): string {
  return reportSubmitted
    ? 'Report submitted.'
    : "Drasil couldn't finish submitting this report. Please ask a moderator to review it.";
}

export async function handleReportMessageModalSubmit(
  deps: ReportInteractionDependencies,
  interaction: ModalSubmitInteraction
): Promise<void> {
  const form = await readMessageReport(deps, interaction);
  if (!form) return;
  const { messageId, channelId, targetUserId, guildId, contextRaw, reason } = form;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  let reportSubmitted = false;
  try {
    const fetchedTargetUser = await deps.client.users.fetch(targetUserId).catch(() => null);
    const contextNumber = Number(contextRaw);
    const interactionContext =
      contextRaw === 'x' || Number.isNaN(contextNumber)
        ? undefined
        : (contextNumber as InteractionContextType);

    const outcome = await executeReport(
      deps,
      interaction,
      {
        kind: 'submit_message_report',
        targetUserId,
        messageId,
        channelId,
        reason: reason ?? null,
        ...(interactionContext === undefined ? {} : { interactionContext }),
      },
      guildId ?? '0'
    );
    if (outcome.kind !== 'submit_message_report') return;
    reportSubmitted = true;
    await interaction.editReply({
      content: fetchedTargetUser?.username
        ? `Report submitted for @${formatInlineIdentifier(fetchedTargetUser.username)}.`
        : `Report submitted for user ${formatInlineIdentifier(targetUserId)}.`,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error(`Failed to handle message report modal for ${targetUserId}:`, error);
    await interaction
      .editReply({
        content: reportOutcomeMessage(reportSubmitted),
      })
      .catch((replyError: unknown) =>
        console.warn('Failed to deliver direct report outcome:', replyError)
      );
  }
}

async function resolveReportTarget(
  deps: ReportInteractionDependencies,
  interaction: ModalSubmitInteraction,
  guildId: string,
  targetUserInputString: string,
  reason?: string
): Promise<string | null> {
  const reasonRequired = await deps.reportSubmissionService.getReasonRequired(guildId);
  if (reasonRequired && !reason) {
    await interaction.editReply({
      content: 'Please include a reason for this report.',
    });
    return null;
  }

  const targetUserResolution = await deps.userResolver.resolveGuildUserId(
    guildId,
    targetUserInputString
  );
  if (targetUserResolution.status === 'not_found') {
    await interaction.editReply({
      content: `Could not find a user matching "${targetUserInputString}".`,
    });
    return null;
  }

  if (targetUserResolution.status === 'ambiguous') {
    await interaction.editReply({
      content: 'Multiple users match that name. Please use their ID or @mention instead.',
    });
    return null;
  }

  const targetUserId = targetUserResolution.userId;

  if (targetUserId === interaction.user.id) {
    await interaction.editReply({
      content: 'You cannot report yourself.',
    });
    return null;
  }
  return targetUserId;
}

async function deliverReportOutcome(
  interaction: ModalSubmitInteraction,
  reportSubmitted: boolean
): Promise<void> {
  const content = reportOutcomeMessage(reportSubmitted);
  const warn = (replyError: unknown): void =>
    console.warn('Failed to deliver direct report outcome:', replyError);
  if (!interaction.replied && !interaction.deferred) {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(warn);
  } else if (interaction.deferred) {
    await interaction.editReply({ content }).catch(warn);
  } else {
    await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(warn);
  }
}

export async function handleReportUserModalSubmit(
  deps: ReportInteractionDependencies,
  interaction: ModalSubmitInteraction
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply({
      content: 'This action can only be performed in a server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  let reportSubmitted = false;
  try {
    const targetUserInputString = interaction.fields.getTextInputValue(REPORT_USER_TARGET_FIELD_ID);
    const reason =
      interaction.fields.getTextInputValue(REPORT_USER_REASON_FIELD_ID).trim() || undefined;

    if (!targetUserInputString) {
      await interaction.reply({
        content: 'Error: You must provide the user ID, mention, or username of the user to report.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const targetUserId = await resolveReportTarget(
      deps,
      interaction,
      interaction.guildId,
      targetUserInputString,
      reason
    );
    if (targetUserId === null) return;
    const outcome = await executeReport(deps, interaction, {
      kind: 'submit_user_report',
      targetUserId,
      targetLabel: targetUserInputString,
      reason: reason ?? null,
    });
    if (outcome.kind !== 'submit_user_report') return;
    const submission = outcome.result;
    if (submission.status === 'member_not_found') {
      await interaction.editReply({
        content: `Could not find a user matching "${targetUserInputString}" in this server.`,
      });
      return;
    }
    if (submission.status === 'reason_required') {
      await interaction.editReply({
        content: 'Please include a reason for this report.',
      });
      return;
    }
    if (submission.status === 'self_report') {
      await interaction.editReply({
        content: 'You cannot report yourself.',
      });
      return;
    }

    reportSubmitted = true;
    await interaction.editReply({
      content: submission.targetUsername
        ? `Report submitted for @${formatInlineIdentifier(submission.targetUsername)}.`
        : `Report submitted for user ${formatInlineIdentifier(targetUserId)}.`,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('[ReportInteractionHandler] Error handling report modal submission:', error);
    await deliverReportOutcome(interaction, reportSubmitted);
  }
}

function buildExistingReportIntakeMessage(guildId: string, threadId: string | null): string {
  // Threads opened before the Close Report button shipped do not have one, so always offer the
  // text fallback as well.
  const cancelHint = 'To cancel, choose Close Report or send `close report` in that thread.';

  if (threadId) {
    return `Continue your report here: https://discord.com/channels/${guildId}/${threadId}\n${cancelHint}`;
  }

  return `Continue in your existing report thread. ${cancelHint}`;
}
