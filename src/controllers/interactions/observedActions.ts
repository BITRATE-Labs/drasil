import {
  ButtonInteraction,
  ButtonBuilder,
  MessageFlags,
  ActionRowBuilder,
  ButtonStyle,
} from 'discord.js';
import { AdminActionType } from '../../repositories/types';
import type { InteractionDependencies } from './dependencies';
import {
  getObservedModerationPermissions,
  hasAnyPermission,
  replyPermissionDenied,
} from './permissions';
import { showLegacyAdminActionConfirmation } from './confirmations';
import { showModerationForm } from './moderationForms';
import {
  readObservedAutomaticResponse,
  executeConfirmedCaseAction,
  executeDetectionAction,
} from './applicationActions';

function parseObservedActionCustomId(customId: string): {
  action: string;
  userId: string;
  detectionEventId: string;
} | null {
  const [, action, userId, detectionEventId] = customId.split(':');
  if (!action || !userId || !detectionEventId) {
    return null;
  }
  return { action, userId, detectionEventId };
}

export async function handleObservedButtonInteraction(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  customId: string
): Promise<void> {
  const parsed = parseObservedActionCustomId(customId);
  if (!parsed) {
    await interaction.reply({
      content: 'Unknown observed action.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const moderationPermissions = getObservedModerationPermissions();
  let canModerate: boolean | null = null;
  const hasModerationPermission = async (): Promise<boolean> => {
    canModerate ??= await hasAnyPermission(deps, interaction, guildId, moderationPermissions);
    return canModerate;
  };

  switch (parsed.action) {
    case 'open':
    case 'restrict':
      if (!(await hasModerationPermission())) {
        await replyPermissionDenied(interaction, 'You need moderation permissions to open a case.');
        return;
      }
      await showLegacyAdminActionConfirmation(deps, interaction, {
        action: 'observed_open',
        surface: 'observed',
        userId: parsed.userId,
        detectionEventId: parsed.detectionEventId,
      });
      return;

    case 'ban':
      await showModerationForm(deps, interaction, guildId, parsed.userId, 'ban', {
        kind: 'observed',
        detectionEventId: parsed.detectionEventId,
      });
      return;

    case 'dismiss_menu':
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (!(await hasModerationPermission())) {
        await replyPermissionDenied(
          interaction,
          'You need moderation permissions to dismiss an alert.',
          { clearComponents: true }
        );
        return;
      }
      await interaction.editReply({
        content:
          'Dismiss only closes this alert. False Positive records that this specific detection was incorrect; future independent detections can still notify.',
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`observed:dismiss:${parsed.userId}:${parsed.detectionEventId}`)
              .setLabel('Dismiss Alert')
              .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
              .setCustomId(`observed:false_positive:${parsed.userId}:${parsed.detectionEventId}`)
              .setLabel('False Positive')
              .setStyle(ButtonStyle.Success)
          ),
        ],
      });
      return;

    case 'close_report':
    case 'dismiss':
    case 'false_positive':
      await confirmObservedDismissal(deps, interaction, parsed, hasModerationPermission);
      return;
    case 'undo_dismiss':
      if (!(await hasModerationPermission())) {
        await replyPermissionDenied(
          interaction,
          'You need moderation permissions to undo a dismissal.',
          { clearComponents: true }
        );
        return;
      }
      await showLegacyAdminActionConfirmation(deps, interaction, {
        action: 'observed_undo_dismiss',
        surface: 'observed',
        userId: parsed.userId,
        detectionEventId: parsed.detectionEventId,
      });
      return;

    case 'history':
      if (!(await hasModerationPermission())) {
        await replyPermissionDenied(
          interaction,
          'You need moderation permissions to view history.'
        );
        return;
      }
      await deps.notificationManager.handleHistoryButtonClick(interaction, parsed.userId);
      return;

    default:
      await interaction.reply({
        content: 'Unknown observed action.',
        flags: MessageFlags.Ephemeral,
      });
  }
}

async function confirmObservedDismissal(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  parsed: NonNullable<ReturnType<typeof parseObservedActionCustomId>>,
  hasModerationPermission: () => Promise<boolean>
): Promise<void> {
  if (!(await hasModerationPermission())) {
    await replyPermissionDenied(
      interaction,
      parsed.action === 'close_report'
        ? 'You need moderation permissions to close a report.'
        : 'You need moderation permissions to dismiss an alert.',
      { clearComponents: true }
    );
    return;
  }
  await showLegacyAdminActionConfirmation(deps, interaction, {
    action:
      parsed.action === 'false_positive'
        ? 'observed_false_positive'
        : parsed.action === 'close_report'
          ? 'observed_close_report'
          : 'observed_dismiss',
    surface: 'observed',
    userId: parsed.userId,
    detectionEventId: parsed.detectionEventId,
  });
}

export async function openObservedCase(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  userId: string,
  detectionEventId: string
): Promise<void> {
  const outcome = await executeConfirmedCaseAction(deps, interaction, {
    kind: 'open_case_from_observed_detection',
    targetUserId: userId,
    detectionEventId,
    reportId: null,
  });
  if (outcome.kind !== 'open_case_from_observed_detection')
    throw new Error('Case outcome mismatch.');
  const opened = outcome.succeeded;
  await interaction.followUp({
    content: opened
      ? `Opened a verification case for <@${userId}>.`
      : `This observed alert for <@${userId}> was already actioned.`,
    flags: MessageFlags.Ephemeral,
  });
}

export async function dismissObservedDetection(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  userId: string,
  detectionEventId: string,
  actionType: AdminActionType.DISMISS | AdminActionType.FALSE_POSITIVE,
  kind: 'alert' | 'report' = 'alert'
): Promise<void> {
  const outcome = await executeDetectionAction(deps, interaction, {
    kind:
      actionType === AdminActionType.FALSE_POSITIVE
        ? 'mark_observed_detection_false_positive'
        : 'dismiss_observed_detection',
    targetUserId: userId,
    detectionEventId,
  });
  if (
    outcome.kind !== 'dismiss_observed_detection' &&
    outcome.kind !== 'mark_observed_detection_false_positive'
  )
    throw new Error('Detection outcome mismatch.');
  const dismissed = outcome.succeeded;
  const response =
    actionType === AdminActionType.DISMISS
      ? await readObservedAutomaticResponse(deps, guildId, userId, detectionEventId)
      : null;
  await interaction.editReply({
    content: !dismissed
      ? `This observed alert for <@${userId}> was already actioned.`
      : response
        ? `Closed the review alert for <@${userId}>. Its recorded outcome stays in history.`
        : actionType === AdminActionType.FALSE_POSITIVE
          ? `Marked the detection for <@${userId}> as a false positive.`
          : kind === 'report'
            ? `Closed the report for <@${userId}>.`
            : `Dismissed the observed alert for <@${userId}>.`,
    components: [],
  });
}

export async function undoObservedDismissal(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  userId: string,
  detectionEventId: string
): Promise<void> {
  const outcome = await executeDetectionAction(deps, interaction, {
    kind: 'undo_observed_detection_action',
    targetUserId: userId,
    detectionEventId,
  });
  if (outcome.kind !== 'undo_observed_detection_action')
    throw new Error('Detection outcome mismatch.');
  const undoneAction = outcome.undoneAction;
  await interaction.editReply({
    content: !undoneAction
      ? `This observed alert for <@${userId}> does not have a dismissal to undo.`
      : undoneAction === AdminActionType.FALSE_POSITIVE
        ? `Undid the dismissal and reverted the false-positive indication for <@${userId}>.`
        : `Undid the dismissal for <@${userId}>.`,
    components: [],
  });
}
