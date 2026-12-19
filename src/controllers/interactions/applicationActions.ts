import { requireDetectionOutcome } from '../../application/adapters/detections';
import {
  readAutomaticModerationResponse,
  type DetectionCommand,
  type DetectionOutcome,
  type CaseCommand,
  type CaseOutcome,
  type ExpectedCaseRevision,
} from '@drasil/application';
import { requireCaseOutcome } from '../../application/adapters/cases';
import { createDiscordActionContext } from '../../application/context';
import {
  ButtonInteraction,
  ButtonBuilder,
  ActionRowBuilder,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';

import { ModerationQueueItemType } from '../../repositories/types';
import { parseAdminActionCustomId } from '../../utils/adminActionCustomIds';
import { reviewComponents } from '../../utils/caseReviewPresentation';
import type { InteractionDependencies } from './dependencies';
import { getModerationPermissions } from './permissions';

export async function executeDetectionAction(
  deps: InteractionDependencies,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  command: DetectionCommand
): Promise<DetectionOutcome> {
  if (!deps.application || !interaction.guildId)
    throw new Error('Detection application is unavailable.');
  const context = createDiscordActionContext({
    guildId: interaction.guildId,
    userId: interaction.user.id,
    requestId: interaction.id,
  });
  deps.application.caseConfirmations.recordVerified(context, command);
  return requireDetectionOutcome(await deps.application.detections.execute(context, command));
}

export async function resolveCaseControlBinding(
  deps: InteractionDependencies,
  interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction,
  guildId: string,
  userId: string
): Promise<string> {
  const parsed = parseAdminActionCustomId(interaction.customId);
  if (parsed?.verificationEventId) return parsed.verificationEventId;
  const history = await deps.verificationEventRepository.findByUserAndServer(userId, guildId);
  const matched = history.find(
    (event) =>
      (interaction.message?.id && event.notification_message_id === interaction.message.id) ||
      (interaction.channelId && event.thread_id === interaction.channelId)
  );
  if (matched) return matched.id;
  // Queue mirror cards reuse the legacy case buttons, so bind them through the stored queue card.
  const messageId = interaction.message?.id;
  const queue = deps.application?.queueRepository;
  if (messageId && queue) {
    // One query: opening a ban form cannot defer, so it must not scale with case history.
    const mirrors = await queue.listByServerAndTypes(guildId, [
      ModerationQueueItemType.CASE_MIRROR,
    ]);
    const card = mirrors.find(
      (item) =>
        item.queue_message_id === messageId &&
        history.some((event) => event.id === item.verification_event_id)
    );
    if (card?.verification_event_id) return card.verification_event_id;
  }
  throw new Error(
    'The case control is no longer bound to a stored case. Return to the case and retry.'
  );
}

export async function executeConfirmedCaseAction(
  deps: InteractionDependencies,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  command: CaseCommand,
  expectedCase?: ExpectedCaseRevision
): Promise<CaseOutcome> {
  if (!deps.application || !interaction.guildId)
    throw new Error('Case application is unavailable.');
  const context = createDiscordActionContext({
    guildId: interaction.guildId,
    userId: interaction.user.id,
    requestId: interaction.id,
  });
  deps.application.caseConfirmations.recordVerified(context, command);
  return requireCaseOutcome(await deps.application.cases.execute(context, command, expectedCase));
}

export function reviewReceipt(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  guildId: string
): { components?: ActionRowBuilder<ButtonBuilder>[] } {
  const permitted = getModerationPermissions().some((bit) =>
    interaction.memberPermissions?.has(bit)
  );
  return permitted ? { components: reviewComponents(guildId) } : {};
}

export async function readObservedAutomaticResponse(
  deps: InteractionDependencies,
  guildId: string,
  userId: string,
  detectionId: string
): Promise<ReturnType<typeof readAutomaticModerationResponse>> {
  const event = await deps.detectionEventsRepository?.findById(detectionId).catch(() => null);
  return event?.server_id === guildId && event.user_id === userId
    ? readAutomaticModerationResponse(event.metadata)
    : null;
}
