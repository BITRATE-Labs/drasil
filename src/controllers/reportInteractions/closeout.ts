import { createDiscordActionContext } from '../../application/context';
import { ButtonInteraction } from 'discord.js';
import type { ReportInteractionDependencies } from './dependencies';
import type { ReportIntakeAdminContext } from './contracts';
import { respondToReportIntakeAdminInteraction } from './responses';

/**
 * Single close path shared by the moderator confirmation flow and the in-thread Close Report
 * button. Authorization is delegated to ReportIntakeService.closeIntakeForThread, which allows
 * the reporter who owns the intake or a report-intake staff member.
 *
 * @returns whether the intake was closed (including "already closed", which is a no-op close)
 */
export async function closeReportIntake(
  deps: ReportInteractionDependencies,
  interaction: ButtonInteraction,
  context: ReportIntakeAdminContext
): Promise<boolean> {
  if (!deps.reportIntakeService || !context.intake.thread_id) {
    await respondToReportIntakeAdminInteraction(
      interaction,
      { content: 'This report intake cannot be closed from this button.', components: [] },
      'update'
    );
    return false;
  }

  if (!context.thread) {
    await respondToReportIntakeAdminInteraction(
      interaction,
      {
        content: 'Could not load this report thread, so the report was not closed.',
        components: [],
      },
      'update'
    );
    return false;
  }

  if (!interaction.deferred && !interaction.replied) {
    await interaction.deferUpdate();
  }

  if (!deps.reports) throw new Error('Report application is unavailable.');
  const action = await deps.reports.execute(
    createDiscordActionContext({
      guildId: context.intake.server_id,
      userId: interaction.user.id,
      requestId: interaction.id,
    }),
    { kind: 'close_report_intake', intakeId: context.intake.id }
  );
  if (action.kind === 'denied') {
    await respondToReportIntakeAdminInteraction(
      interaction,
      { content: 'Only the reporter or a moderator can close this report.', components: [] },
      'update'
    );
    return false;
  }
  const outcome = action.outcome;
  if (outcome.kind !== 'close_report_intake') return false;
  const result = outcome.result;

  if (!result.closed) {
    await respondToReportIntakeAdminInteraction(
      interaction,
      { content: result.message, components: [] },
      'update'
    );
    return false;
  }

  await respondToReportIntakeAdminInteraction(
    interaction,
    { content: result.message, components: [] },
    'update'
  ).catch((error: unknown) => console.warn('Failed to deliver report closeout:', error));
  return true;
}

/**
 * Drop the buttons from the intake thread message so a closed report does not invite a second
 * click. Best-effort: the close already succeeded by the time this runs.
 */
export async function clearReportIntakeThreadButtons(
  interaction: ButtonInteraction
): Promise<void> {
  const message = interaction.message as { edit?: (payload: unknown) => Promise<unknown> } | null;
  if (typeof message?.edit !== 'function') {
    return;
  }

  await message.edit({ components: [] }).catch((error) => {
    console.warn('Failed to clear report intake thread buttons after close:', error);
  });
}
