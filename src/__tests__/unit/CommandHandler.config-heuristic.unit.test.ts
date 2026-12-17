import { MessageFlags } from 'discord.js';
import { adminGuild, buildHandler, configurationCommand } from './commandHandlerTestHarness';

describe('CommandHandler heuristic config commands (unit)', () => {
  it('handles /config heuristic set-threshold', async () => {
    const updateHeuristicSettings = jest.fn().mockResolvedValue({
      messageThreshold: 8,
      timeWindowMs: 10_000,
      suspiciousKeywords: ['free nitro'],
    });
    const { handler, configService } = buildHandler({ updateHeuristicSettings });

    const interaction = configurationCommand(adminGuild(), 'heuristic', 'set-threshold', {
      getInteger: jest.fn().mockReturnValue(8),
    });

    await handler.handleSlashCommand(interaction);

    expect(configService.updateHeuristicSettings).toHaveBeenCalledWith('guild-1', {
      messageThreshold: 8,
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Updated heuristic threshold'),
    });
  });

  it('handles /config heuristic keywords-remove when keyword is missing', async () => {
    const getHeuristicSettings = jest.fn().mockResolvedValue({
      messageThreshold: 5,
      timeWindowMs: 10_000,
      suspiciousKeywords: ['free nitro'],
    });
    const { handler, configService } = buildHandler({ getHeuristicSettings });

    const interaction = configurationCommand(adminGuild(), 'heuristic', 'keywords-remove', {
      getString: jest.fn().mockReturnValue('unknown keyword'),
    });

    await handler.handleSlashCommand(interaction);

    expect(configService.updateHeuristicSettings).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: expect.stringContaining('is not in the configured list'),
      flags: MessageFlags.Ephemeral,
    });
  });

  it('rejects empty keyword input for /config heuristic keywords-remove', async () => {
    const { handler, configService } = buildHandler();

    const interaction = configurationCommand(adminGuild(), 'heuristic', 'keywords-remove', {
      getString: jest.fn().mockReturnValue('   '),
    });

    await handler.handleSlashCommand(interaction);

    expect(configService.getHeuristicSettings).not.toHaveBeenCalled();
    expect(configService.updateHeuristicSettings).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Keyword cannot be empty.',
      flags: MessageFlags.Ephemeral,
    });
  });
});
