import { deferConfigurationMutation } from '../configInteractionResponse';
import {
  operationConfirmationCommand,
  operationNeedsConfirmation,
  setupCommandSchema,
  type SetupCommand,
  type SettingsSection,
  type SetupOutcome,
  type SetupConfigurationState,
  type SetupHeuristics,
} from '@drasil/application';
import { requireSetupOutcome } from '../../application/adapters/setup';
import { createDiscordActionContext } from '../../application/context';
import { requireOperationsOutcome } from '../../application/adapters/operations';
import { ChatInputCommandInteraction } from 'discord.js';
import type { ConfigurationDependencies } from './dependencies';

export async function executeSetup(
  deps: ConfigurationDependencies,
  interaction: ChatInputCommandInteraction,
  guildId: string,
  command: SetupCommand
): Promise<SetupOutcome> {
  await deferConfigurationMutation(interaction);
  if (!deps.application) throw new Error('Setup application is unavailable.');
  return requireSetupOutcome(
    await deps.application.setup.execute(
      createDiscordActionContext({
        guildId,
        userId: interaction.user.id,
        requestId: interaction.id,
      }),
      command
    ),
    command
  );
}

export async function updateSettings(
  deps: ConfigurationDependencies,
  interaction: ChatInputCommandInteraction,
  guildId: string,
  section: SettingsSection,
  changes: unknown
): Promise<SetupConfigurationState> {
  const outcome = await executeSetup(
    deps,
    interaction,
    guildId,
    setupCommandSchema.parse({ kind: 'update_settings', section, changes })
  );
  if (!('server' in outcome)) throw new Error('Settings outcome mismatch.');
  return outcome.server;
}

export async function updateHeuristics(
  deps: ConfigurationDependencies,
  interaction: ChatInputCommandInteraction,
  guildId: string,
  changes: unknown
): Promise<SetupHeuristics> {
  const outcome = await executeSetup(
    deps,
    interaction,
    guildId,
    setupCommandSchema.parse({ kind: 'update_heuristics', changes })
  );
  if (!('settings' in outcome)) throw new Error('Heuristics outcome mismatch.');
  return outcome.settings;
}

export async function resetHeuristics(
  deps: ConfigurationDependencies,
  interaction: ChatInputCommandInteraction,
  guildId: string,
  scope: 'all' | 'keywords'
): Promise<SetupHeuristics> {
  const outcome = await executeSetup(deps, interaction, guildId, {
    kind: 'reset_heuristics',
    scope,
  });
  if (!('settings' in outcome)) throw new Error('Heuristics outcome mismatch.');
  return outcome.settings;
}

export async function executeQueueOperation(
  deps: ConfigurationDependencies,
  interaction: ChatInputCommandInteraction,
  guildId: string,
  kind: 'sync_moderation_queue' | 'clear_moderation_queue'
): Promise<number> {
  if (!deps.application) throw new Error('Operations application is unavailable.');
  const context = createDiscordActionContext({
    guildId,
    userId: interaction.user.id,
    requestId: interaction.id,
  });
  const command = { kind };
  // Config subcommands are authenticated explicit execution intents, with a
  // fresh Administrator check inside the operation before touching the queue.
  if (operationNeedsConfirmation(command)) {
    deps.application.caseConfirmations.recordVerified(
      context,
      operationConfirmationCommand(context, command)
    );
  }
  const outcome = requireOperationsOutcome(
    await deps.application.operations.execute(context, command)
  );
  return outcome.kind === 'clear_moderation_queue' ? outcome.removedCount : 0;
}
