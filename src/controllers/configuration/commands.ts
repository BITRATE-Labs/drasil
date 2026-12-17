import { type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import { replyToConfiguration } from '../configInteractionResponse';
import type { ConfigurationDependencies } from './dependencies';

export interface ConfigurationCommand {
  deps: ConfigurationDependencies;
  interaction: ChatInputCommandInteraction;
  guildId: string;
  subcommand: string;
}

type HandleFailure = (context: ConfigurationCommand, error: unknown) => Promise<void>;

export function configurationCommand(
  run: (context: ConfigurationCommand) => Promise<void>,
  onFailure: HandleFailure
): (
  deps: ConfigurationDependencies,
  interaction: ChatInputCommandInteraction,
  guildId: string
) => Promise<void> {
  return async (
    deps: ConfigurationDependencies,
    interaction: ChatInputCommandInteraction,
    guildId: string
  ): Promise<void> => {
    const subcommand = interaction.options.getSubcommand(true);
    const context = { deps, interaction, guildId, subcommand };
    try {
      await run(context);
    } catch (error) {
      await onFailure(context, error);
    }
  };
}

export function settingsFailure(
  section: string,
  fallback = 'An error occurred while processing ' + section + ' settings.'
): HandleFailure {
  return async ({ interaction }, error) => {
    const detail = error instanceof Error ? error.message : fallback;
    await replyToConfiguration(interaction, {
      content: 'Failed to process ' + section + ' settings: ' + detail,
      flags: MessageFlags.Ephemeral,
    });
  };
}
