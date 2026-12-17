import { type ReportCommand, type ReportOutcome } from '@drasil/application';
import { createDiscordActionContext } from '../../application/context';
import { requireReportOutcome } from '../../application/adapters/reports';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  Client,
  MessageFlags,
  ModalSubmitInteraction,
} from 'discord.js';
import type { ReportIntakeAdminResponseMode, ReportIntakeThreadChannel } from './contracts';
import type { ReportInteractionDependencies } from './dependencies';

export async function respondToReportIntakeAdminInteraction(
  interaction: ButtonInteraction,
  response: { content: string; components?: ActionRowBuilder<ButtonBuilder>[] },
  mode: ReportIntakeAdminResponseMode
): Promise<void> {
  const responseWithMentions = {
    ...response,
    allowedMentions: { parse: [] },
  };

  if (mode === 'update') {
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(responseWithMentions);
      return;
    }

    await interaction.update(responseWithMentions);
    return;
  }

  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(responseWithMentions);
    return;
  }

  await interaction.reply({
    ...responseWithMentions,
    flags: MessageFlags.Ephemeral,
  });
}

export async function deferReportIntakeAdminInteraction(
  interaction: ButtonInteraction,
  mode: ReportIntakeAdminResponseMode
): Promise<void> {
  if (interaction.deferred || interaction.replied) {
    return;
  }

  if (mode === 'reply') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferUpdate();
}

export async function fetchReportIntakeThread(
  deps: ReportInteractionDependencies,
  threadId: string | null
): Promise<ReportIntakeThreadChannel | null> {
  if (!threadId) {
    return null;
  }

  const channels = (deps.client as { channels?: Client['channels'] }).channels;
  const channel = await channels?.fetch(threadId).catch(() => null);
  const isThread = Boolean(
    channel && 'isThread' in channel && typeof channel.isThread === 'function' && channel.isThread()
  );
  return isThread ? (channel as unknown as ReportIntakeThreadChannel) : null;
}

export async function executeReport(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  command: ReportCommand,
  guildId = interaction.guildId ?? '0'
): Promise<ReportOutcome> {
  if (!deps.reports) throw new Error('Report application is unavailable.');
  return requireReportOutcome(
    await deps.reports.execute(
      createDiscordActionContext({
        guildId,
        userId: interaction.user.id,
        requestId: interaction.id,
      }),
      command
    ),
    command.kind
  );
}

export function getThreadChannel(
  channel: ButtonInteraction['channel']
): ReportIntakeThreadChannel | null {
  const isThread = Boolean(
    channel && 'isThread' in channel && typeof channel.isThread === 'function' && channel.isThread()
  );
  return isThread ? (channel as unknown as ReportIntakeThreadChannel) : null;
}
