import { Interaction, MessageFlags } from 'discord.js';
import { isDiscordUnknownInteractionError } from '../../utils/discordErrors';
import type { EventDependencies } from './dependencies';

export async function handleReady(deps: EventDependencies): Promise<void> {
  if (!deps.client.user) {
    console.error('Client user not available');
    return;
  }

  console.log(`Logged in as ${deps.client.user.tag}!`);

  // Initialize services
  await ensureConfigInitialized(deps);

  await deps.commandHandler.registerCommands();
  deps.moderationQueueService?.start();
  deps.caseReviewReminderService?.start();
  deps.caseRoleReleaseReconciliationService?.start();
}

export async function handleInteraction(
  deps: EventDependencies,
  interaction: Interaction
): Promise<void> {
  try {
    if (interaction.isChatInputCommand()) {
      await deps.commandHandler.handleSlashCommand(interaction);
    } else if (interaction.isUserContextMenuCommand()) {
      await deps.commandHandler.handleUserContextMenuCommand(interaction);
    } else if (interaction.isMessageContextMenuCommand()) {
      await deps.commandHandler.handleMessageContextMenuCommand(interaction);
    } else if (interaction.isButton()) {
      await deps.interactionHandler.handleButtonInteraction(interaction);
    } else if (interaction.isStringSelectMenu()) {
      await deps.interactionHandler.handleStringSelectMenuInteraction(interaction);
    } else if (interaction.isModalSubmit()) {
      // Added check for modal submit
      await deps.interactionHandler.handleModalSubmit(interaction);
    }
  } catch (error) {
    if (isDiscordUnknownInteractionError(error)) {
      console.warn('Discord interaction is no longer valid (10062); skipping fallback response.');
      return;
    }

    console.error('Error handling interaction:', error);
    await trySendInteractionErrorResponse(interaction);
  }
}

async function trySendInteractionErrorResponse(interaction: Interaction): Promise<void> {
  try {
    if (!interaction.isRepliable() || interaction.replied || interaction.deferred) {
      return;
    }

    await interaction.reply({
      content: 'An error occurred while processing this interaction.',
      flags: MessageFlags.Ephemeral,
    });
  } catch (error) {
    if (isDiscordUnknownInteractionError(error)) {
      console.warn('Discord interaction expired before the error response could be sent (10062).');
      return;
    }

    console.warn('Failed to send interaction error response:', error);
  }
}

export function warmServerConfigCache(deps: EventDependencies, guildId: string): void {
  if (deps.serverConfigWarmups.has(guildId)) {
    return;
  }

  deps.serverConfigWarmups.add(guildId);
  void deps.configService
    .getServerConfig(guildId)
    .catch((error) => {
      console.warn(`Failed to warm server config cache for guild ${guildId}:`, error);
    })
    .finally(() => {
      deps.serverConfigWarmups.delete(guildId);
    });
}

export async function ensureConfigInitialized(deps: EventDependencies): Promise<void> {
  if (!deps.state.configInitializePromise) {
    const wrappedPromise = deps.configService.initialize().catch((error) => {
      // If initialization fails, allow a future call to retry.
      if (deps.state.configInitializePromise === wrappedPromise) {
        deps.state.configInitializePromise = null;
      }
      throw error;
    });

    deps.state.configInitializePromise = wrappedPromise;
  }

  await deps.state.configInitializePromise;
}
