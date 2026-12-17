import {
  EmbedBuilder,
  Message,
  User,
  ThreadChannel,
  ButtonInteraction,
  MessageFlags,
} from 'discord.js';
import {
  CaptchaChallenge,
  VerificationStatus,
  AdminActionType,
  VerificationEvent,
} from '../../repositories/types';
import { DetectionHistoryFormatter } from '../../utils/DetectionHistoryFormatter';
import { isTrapCheckResolution } from '../../utils/verificationResolution';
import type { VerificationThreadAnalysisResult } from '../GPTService';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import type { NotificationDependencies } from './dependencies';
import { getMessageForVerificationEvent } from './channels';

/**
 * Log an admin action to the notification message
 * @param message The original notification message
 * @param actionTaken The action that was taken
 * @param admin The admin who took the action
 * @param thread Optional verification thread that was created
 */
export async function logActionToMessage(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent,
  actionTaken: AdminActionType,
  admin: Pick<User, 'id'>,
  thread?: ThreadChannel
): Promise<boolean> {
  try {
    if (!verificationEvent.notification_message_id) {
      throw new Error('No notification message ID found for verification event');
    }

    const message = await getMessageForVerificationEvent(deps, verificationEvent);

    // Get the existing embed
    const existingEmbed = message.embeds[0];

    // Create a new embed based on the existing one
    const updatedEmbed = EmbedBuilder.from(existingEmbed);

    const trapReceipt =
      actionTaken === AdminActionType.VERIFY && isTrapCheckResolution(verificationEvent);
    const actionTime = trapReceipt ? verificationEvent.resolved_at?.getTime() : undefined;
    deps.presentationBuilder.upsertAdminActionLog(
      updatedEmbed,
      actionTaken,
      admin.id,
      Math.floor((actionTime ?? Date.now()) / 1000),
      thread?.url,
      Boolean(message.guildId),
      trapReceipt ? verificationEvent : undefined
    );

    // Update the message embed. Let button updates be handled separately.
    await message.edit({ allowedMentions: { parse: [] }, embeds: [updatedEmbed] });
    return true;
  } catch (error) {
    // A deleted presentation cannot block durable moderation closeout.
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 10008 || error.code === 10003)
    )
      return true;
    console.error('Failed to log action to message:', error);
    return false;
  }
}

export async function updateVerificationThreadAnalysis(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent,
  analysis: VerificationThreadAnalysisResult,
  analyzedMessageCount: number
): Promise<boolean> {
  try {
    const message = await getMessageForVerificationEvent(deps, verificationEvent);
    const existingEmbed = message.embeds[0];
    const updatedEmbed = EmbedBuilder.from(existingEmbed);

    deps.presentationBuilder.upsertThreadAnalysisField(
      updatedEmbed,
      analysis,
      analyzedMessageCount
    );

    await message.edit({ allowedMentions: { parse: [] }, embeds: [updatedEmbed] });
    return true;
  } catch (error) {
    console.error('Failed to update verification thread analysis:', error);
    return false;
  }
}

/**
 * Handle the history button interaction by sending a private ephemeral message with full detection history
 * @param interaction The button interaction
 * @param userId The Discord user ID whose history to show
 * @returns Promise resolving to whether the history was successfully sent
 */
export async function handleHistoryButtonClick(
  deps: NotificationDependencies,
  interaction: ButtonInteraction,
  userId: string
): Promise<boolean> {
  try {
    if (!interaction.guildId) {
      await interaction.reply({
        content: 'This command can only be used in a server.',
        flags: MessageFlags.Ephemeral,
      });
      return false;
    }

    if (!interaction.deferred && !interaction.replied) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    // Get all detection events for this user in this server
    const detectionEvents = await deps.detectionEventsRepository.findByServerAndUser(
      interaction.guildId,
      userId
    );

    if (detectionEvents.length === 0) {
      await interaction.editReply({
        content: 'No detection history found.',
      });
      return true;
    }

    // Format the history using the utility class
    const fileContent = DetectionHistoryFormatter.formatHistory(
      userId,
      detectionEvents,
      interaction.guildId
    );

    // Create a Buffer from the file content
    const buffer = Buffer.from(fileContent, 'utf-8');

    // Send the file as an ephemeral message
    await interaction.editReply({
      content: `Detection history for <@${userId}>:`,
      files: [
        {
          name: `detection_history_${userId}.txt`,
          attachment: buffer,
        },
      ],
    });

    return true;
  } catch (error) {
    console.error('Failed to handle history button click:', error);
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({
        content: 'Failed to fetch detection history. Please try again later.',
      });
    } else {
      await interaction.reply({
        content: 'Failed to fetch detection history. Please try again later.',
        flags: MessageFlags.Ephemeral,
      });
    }
    return false;
  }
}

export async function updateNotificationButtons(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent,
  newStatus: VerificationStatus
): Promise<void> {
  try {
    if (!verificationEvent.notification_message_id) {
      throw new Error('No notification message ID found for verification event');
    }

    const message = await getMessageForVerificationEvent(deps, verificationEvent);
    const messageEmbeds = (message as { embeds?: Message['embeds'] }).embeds ?? [];
    const updatedEmbed = messageEmbeds.length > 0 ? EmbedBuilder.from(messageEmbeds[0]) : null;

    if (updatedEmbed) {
      deps.presentationBuilder.upsertResolvedCasePresentation(
        updatedEmbed,
        verificationEvent,
        newStatus
      );
      deps.presentationBuilder.upsertVerificationActionFailureField(
        updatedEmbed,
        verificationEvent
      );
      deps.presentationBuilder.upsertAccountQuarantinePresentation(updatedEmbed, verificationEvent);
    }

    const serverConfig = await deps.configService
      .getServerConfig(verificationEvent.server_id)
      .catch(() => null);
    const responseSettings = serverConfig
      ? getDetectionResponseSettings(serverConfig.settings)
      : null;

    await message.edit({
      allowedMentions: { parse: [] },
      components: deps.presentationBuilder.createAdminNotificationActionRows(
        verificationEvent.user_id,
        {
          guildId: verificationEvent.server_id,
          verificationEventId: verificationEvent.id,
          verificationStatus: newStatus,
          caseKind: verificationEvent.case_kind,
          caseMembershipState: deps.presentationBuilder.getCaseMembershipState(verificationEvent),
          caseAttentionState: verificationEvent.attention_state,
          includeBanAction: responseSettings?.moderatorBanActionEnabled ?? true,
        }
      ),
      ...(updatedEmbed ? { embeds: [updatedEmbed] } : {}),
    });
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 10008 || error.code === 10003)
    )
      return;
    throw error;
  }
}

export async function updateCaptchaChallengePresentation(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent,
  challenge: CaptchaChallenge
): Promise<boolean> {
  if (!verificationEvent.notification_message_id) {
    return true;
  }
  try {
    const message = await getMessageForVerificationEvent(deps, verificationEvent);
    if (!message.embeds[0]) {
      return false;
    }
    const updatedEmbed = EmbedBuilder.from(message.embeds[0]);
    deps.presentationBuilder.upsertCaptchaChallengePresentation(updatedEmbed, challenge);
    await message.edit({ allowedMentions: { parse: [] }, embeds: [updatedEmbed] });
    return true;
  } catch (error) {
    console.warn(
      `Failed to update browser security-check presentation for case ${verificationEvent.id}:`,
      error
    );
    return false;
  }
}
