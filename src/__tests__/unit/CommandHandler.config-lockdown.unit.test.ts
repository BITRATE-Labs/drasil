import { ChannelType, MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { adminGuild, buildHandler, commandReplies } from './commandHandlerTestHarness';

function lockdownCommand(command: string, readers: Record<string, jest.Mock> = {}) {
  return {
    commandName: 'config',
    user: { id: 'admin-1' },
    guild: adminGuild(),
    options: {
      getSubcommandGroup: jest.fn().mockReturnValue('lockdown'),
      getSubcommand: jest.fn().mockReturnValue(command),
      ...readers,
    },
    ...commandReplies(),
  } as unknown as ChatInputCommandInteraction;
}

describe('CommandHandler lockdown config commands (unit)', () => {
  it('defers /config lockdown view before loading settings', async () => {
    const getServerConfig = jest.fn().mockResolvedValue({
      verification_channel_id: 'verification-channel-1',
      settings: {
        case_role_lockdown_enabled: true,
      },
    });
    const { handler, configService } = buildHandler({ getServerConfig });
    const interaction = lockdownCommand('view');

    await handler.handleSlashCommand(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(configService.getServerConfig).toHaveBeenCalledWith('guild-1');
    expect((interaction.deferReply as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      configService.getServerConfig.mock.invocationCallOrder[0]
    );
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Case-role lockdown: `enabled`'),
      allowedMentions: { parse: [] },
    });
  });

  it('defers /config lockdown disable before saving settings', async () => {
    const { handler, configService } = buildHandler();
    const interaction = lockdownCommand('disable');

    await handler.handleSlashCommand(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      case_role_lockdown_enabled: false,
    });
    expect((interaction.deferReply as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      configService.updateServerSettings.mock.invocationCallOrder[0]
    );
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Case-role lockdown marked disabled. Existing Discord channel overwrites were not removed.',
    });
  });

  it('defers /config lockdown allow-list updates before saving settings', async () => {
    const { handler, configService } = buildHandler({
      getServerConfig: jest.fn().mockResolvedValue({
        verification_channel_id: 'verification-channel-1',
        settings: {},
      }),
    });
    const interaction = lockdownCommand('allow-add', {
      getChannel: jest
        .fn()
        .mockReturnValue({ id: 'media-channel-1', type: ChannelType.GuildMedia }),
    });

    await handler.handleSlashCommand(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(configService.updateSetupIfUnchanged).toHaveBeenCalledWith('guild-1', undefined, {
      lockdownAllowlist: { operation: 'add', targetKind: 'channel', targetId: 'media-channel-1' },
    });
    expect((interaction.deferReply as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      configService.updateSetupIfUnchanged.mock.invocationCallOrder[0]
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Channel <#media-channel-1> added to'),
      allowedMentions: { parse: [] },
    });
  });

  it('old slash apply requires a reviewed plan and cannot write', async () => {
    const lockdownService = {
      auditGuild: jest.fn(),
      applyGuild: jest.fn().mockResolvedValue({
        guildId: 'guild-1',
        checkedAt: new Date('2026-01-01T00:00:00.000Z'),
        enabled: false,
        allowedChannelIds: ['allowed-channel-1'],
        allowedCategoryIds: [],
        autoAllowedChannelIds: ['verification-channel-1'],
        issues: [
          {
            severity: 'warning',
            code: 'lockdown-warning',
            message: 'Warning should be listed after blockers.',
          },
          {
            severity: 'error',
            code: 'lockdown-error',
            message: 'Allowed channel is synced under a denied category.',
          },
        ],
        plannedActions: [],
        appliedActions: [],
        failedActions: [],
        syncedAllowedChannels: [
          { scope: 'channel', channelId: 'allowed-channel-1', channelName: 'welcome-center' },
        ],
        unsyncedAllowedChannels: [
          { scope: 'channel', channelId: 'allowed-channel-1', channelName: 'welcome-center' },
        ],
        errorCount: 1,
        warningCount: 1,
      }),
    };
    const { handler } = buildHandler({ caseRoleLockdownService: lockdownService });
    const interaction = lockdownCommand('apply', { getBoolean: jest.fn().mockReturnValue(true) });

    await handler.handleSlashCommand(interaction);

    expect(lockdownService.applyGuild).not.toHaveBeenCalled();
    const content = (interaction.editReply as jest.Mock).mock.calls[0][0].content as string;
    expect(content).toContain('plan_required');
    expect(content).toContain('/operations/restrictions');
  });
});
