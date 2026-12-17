import { prepareReportClient } from './reportApplicationTestHarness';
import { ChannelType } from 'discord.js';
import { ReportInstructionsManager } from '../../controllers/ReportInstructionsManager';
import {
  buildHandler,
  restoreUserInstallReportingEnvAfterEach,
  adminGuild,
} from './commandHandlerTestHarness';
import { configureReportButton } from './reportCommandFixtures';

function previousInstructions() {
  return {
    author: { id: 'bot-1' },
    embeds: [{ title: 'Report a User' }],
    components: [{ components: [{ customId: 'report_user_initiate' }] }],
    delete: jest.fn().mockResolvedValue(undefined),
  };
}

function clientWithInstructions(oldMessage: unknown) {
  return {
    user: { id: 'bot-1' },
    channels: {
      fetch: jest
        .fn()
        .mockResolvedValue({ messages: { fetch: jest.fn().mockResolvedValue(oldMessage) } }),
    },
  } as any;
}

function oldInstructionSettings() {
  return {
    settings: {
      report_instructions_channel_id: 'old-channel-1',
      report_instructions_message_id: 'old-message-1',
    },
  };
}

describe('CommandHandler report commands (unit)', () => {
  restoreUserInstallReportingEnvAfterEach();

  it('deletes old report instructions when moving them to a new channel', async () => {
    const oldMessage = {
      author: { id: 'client-1' },
      components: [{ components: [{ customId: 'report_user_initiate' }] }],
      embeds: [{ title: 'Report a User' }],
      delete: jest.fn().mockResolvedValue(undefined),
    };
    const oldChannel = {
      messages: {
        fetch: jest.fn().mockResolvedValue(oldMessage),
      },
    };
    const targetChannel = {
      id: 'new-channel-1',
      type: ChannelType.GuildText,
      messages: {
        fetch: jest.fn().mockResolvedValue({ find: () => undefined }),
      },
      send: jest.fn().mockResolvedValue({ id: 'new-message-1' }),
      toString: () => '<#new-channel-1>',
    } as any;
    const getServerConfig = jest.fn().mockResolvedValue(oldInstructionSettings());
    const updateServerSettings = jest.fn().mockResolvedValue({});
    const { client, handler, configService } = buildHandler({
      getServerConfig,
      updateServerSettings,
    });
    client.channels = {
      fetch: jest.fn().mockResolvedValue(oldChannel),
    };

    const guild = adminGuild() as any;
    const interaction = configureReportButton(guild, targetChannel);

    prepareReportClient(client, interaction);

    await handler.handleSlashCommand(interaction);

    expect(client.channels.fetch).toHaveBeenCalledWith('old-channel-1');
    expect(oldChannel.messages.fetch).toHaveBeenCalledWith({
      message: 'old-message-1',
      force: true,
    });
    expect(oldMessage.delete).toHaveBeenCalledTimes(1);
    expect(targetChannel.send).toHaveBeenCalledWith({
      embeds: expect.any(Array),
      components: expect.any(Array),
    });
    expect(configService.updateServerSettings).toHaveBeenNthCalledWith(2, 'guild-1', {
      report_instructions_channel_id: 'new-channel-1',
      report_instructions_message_channel_id: 'new-channel-1',
      report_instructions_message_id: 'new-message-1',
      report_instructions_cleanup_channel_id: 'old-channel-1',
      report_instructions_cleanup_message_id: 'old-message-1',
      report_instructions_pending_publication: null,
    });
    expect(configService.updateServerSettings).toHaveBeenNthCalledWith(3, 'guild-1', {
      report_instructions_cleanup_channel_id: null,
      report_instructions_cleanup_message_id: null,
    });
    expect(targetChannel.send.mock.invocationCallOrder[0]).toBeLessThan(
      updateServerSettings.mock.invocationCallOrder[1]
    );
    expect(updateServerSettings.mock.invocationCallOrder[1]).toBeLessThan(
      oldMessage.delete.mock.invocationCallOrder[0]
    );
  });

  it('preserves old report instructions when publishing the replacement fails', async () => {
    const oldMessage = previousInstructions();
    const client = clientWithInstructions(oldMessage);
    const configService = {
      getServerConfig: jest.fn().mockResolvedValue(oldInstructionSettings()),
      updateServerSettings: jest.fn(),
    } as any;
    const targetChannel = {
      id: 'new-channel-1',
      messages: { fetch: jest.fn().mockResolvedValue({ find: jest.fn(() => undefined) }) },
      send: jest.fn().mockRejectedValue(new Error('missing permission')),
    } as any;

    await expect(
      new ReportInstructionsManager(client, configService).upsertReportInstructionsMessage(
        'guild-1',
        targetChannel
      )
    ).rejects.toThrow('missing permission');

    expect(configService.updateServerSettings).toHaveBeenCalledTimes(1);
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      report_instructions_pending_publication: {
        channel_id: 'new-channel-1',
        after_message_id: null,
      },
    });
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(oldMessage.delete).not.toHaveBeenCalled();
  });

  it('removes a newly published report message when saving its coordinates fails', async () => {
    const sentMessage = {
      delete: jest.fn().mockResolvedValue(undefined),
      id: 'new-message-1',
    };
    const client = { channels: { fetch: jest.fn() }, user: { id: 'bot-1' } } as any;
    const configService = {
      getServerConfig: jest.fn().mockResolvedValue({ settings: {} }),
      updateServerSettings: jest
        .fn()
        .mockResolvedValueOnce({})
        .mockRejectedValue(new Error('database unavailable')),
    } as any;
    const targetChannel = {
      id: 'new-channel-1',
      messages: { fetch: jest.fn().mockResolvedValue({ find: jest.fn(() => undefined) }) },
      send: jest.fn().mockResolvedValue(sentMessage),
    } as any;

    await expect(
      new ReportInstructionsManager(client, configService).upsertReportInstructionsMessage(
        'guild-1',
        targetChannel
      )
    ).rejects.toThrow('database unavailable');

    expect(sentMessage.delete).toHaveBeenCalledTimes(1);
  });

  it('preserves old report instructions when clearing settings fails', async () => {
    const oldMessage = previousInstructions();
    const client = clientWithInstructions(oldMessage);
    const configService = {
      getServerConfig: jest.fn().mockResolvedValue(oldInstructionSettings()),
      updateServerSettings: jest.fn().mockRejectedValue(new Error('database unavailable')),
    } as any;

    await expect(
      new ReportInstructionsManager(client, configService).clearReportInstructions('guild-1')
    ).rejects.toThrow('database unavailable');

    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      report_instructions_channel_id: null,
      report_instructions_message_channel_id: null,
      report_instructions_message_id: null,
      report_instructions_cleanup_channel_id: 'old-channel-1',
      report_instructions_cleanup_message_id: 'old-message-1',
    });
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(oldMessage.delete).not.toHaveBeenCalled();
  });

  it('retains durable cleanup metadata when report-message deletion fails transiently', async () => {
    const client = {
      user: { id: 'bot-1' },
      channels: {
        fetch: jest.fn().mockRejectedValue(new Error('Discord unavailable')),
      },
    } as any;
    const configService = {
      getServerConfig: jest.fn().mockResolvedValue(oldInstructionSettings()),
      updateServerSettings: jest.fn().mockResolvedValue({}),
    } as any;

    await expect(
      new ReportInstructionsManager(client, configService).clearReportInstructions('guild-1')
    ).rejects.toThrow('Retry setup to finish cleanup');

    expect(configService.updateServerSettings).toHaveBeenCalledTimes(1);
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      report_instructions_channel_id: null,
      report_instructions_message_channel_id: null,
      report_instructions_message_id: null,
      report_instructions_cleanup_channel_id: 'old-channel-1',
      report_instructions_cleanup_message_id: 'old-message-1',
    });
  });

  it('retries durable report-message cleanup after the active routing metadata was cleared', async () => {
    const oldMessage = previousInstructions();
    const client = clientWithInstructions(oldMessage);
    const configService = {
      getServerConfig: jest.fn().mockResolvedValue({
        settings: {
          report_instructions_channel_id: null,
          report_instructions_message_id: null,
          report_instructions_cleanup_channel_id: 'old-channel-1',
          report_instructions_cleanup_message_id: 'old-message-1',
        },
      }),
      updateServerSettings: jest.fn().mockResolvedValue({}),
    } as any;

    await expect(
      new ReportInstructionsManager(client, configService).clearReportInstructions('guild-1')
    ).resolves.toEqual({ action: 'cleared' });

    expect(oldMessage.delete).toHaveBeenCalledTimes(1);
    expect(configService.updateServerSettings).toHaveBeenNthCalledWith(1, 'guild-1', {
      report_instructions_cleanup_channel_id: null,
      report_instructions_cleanup_message_id: null,
    });
  });

  it('serializes report instruction updates across manager instances for the same guild', async () => {
    let releaseFirstSend!: () => void;
    let markFirstSendStarted!: () => void;
    const firstSendStarted = new Promise<void>((resolve) => {
      markFirstSendStarted = resolve;
    });
    const firstSendRelease = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    const oldMessage = previousInstructions();
    const client = clientWithInstructions(oldMessage);
    let settings: Record<string, string | null> = {};
    const configService = {
      getServerConfig: jest.fn(async () => ({ settings: { ...settings } })),
      updateServerSettings: jest.fn(
        async (_guildId: string, patch: Record<string, string | null>) => {
          settings = { ...settings, ...patch };
          return {};
        }
      ),
    } as any;
    const firstChannel = {
      id: 'first-channel',
      messages: { fetch: jest.fn().mockResolvedValue({ find: jest.fn(() => undefined) }) },
      send: jest.fn(async () => {
        markFirstSendStarted();
        await firstSendRelease;
        return { id: 'first-message' };
      }),
    } as any;
    const secondChannel = {
      id: 'second-channel',
      messages: { fetch: jest.fn().mockResolvedValue({ find: jest.fn(() => undefined) }) },
      send: jest.fn().mockResolvedValue({ id: 'second-message' }),
    } as any;
    const firstManager = new ReportInstructionsManager(client, configService);
    const secondManager = new ReportInstructionsManager(client, configService);

    const firstUpdate = firstManager.upsertReportInstructionsMessage(
      'guild-serialized',
      firstChannel
    );
    await firstSendStarted;
    const secondUpdate = secondManager.upsertReportInstructionsMessage(
      'guild-serialized',
      secondChannel
    );
    await Promise.resolve();

    expect(configService.getServerConfig).toHaveBeenCalledTimes(1);
    expect(secondChannel.send).not.toHaveBeenCalled();

    releaseFirstSend();
    await expect(firstUpdate).resolves.toEqual({ action: 'sent', messageId: 'first-message' });
    await expect(secondUpdate).resolves.toEqual({ action: 'sent', messageId: 'second-message' });
    expect(configService.getServerConfig).toHaveBeenCalledTimes(2);
    expect(oldMessage.delete).toHaveBeenCalledTimes(1);
    expect(settings).toMatchObject({
      report_instructions_channel_id: 'second-channel',
      report_instructions_message_id: 'second-message',
      report_instructions_cleanup_channel_id: null,
      report_instructions_cleanup_message_id: null,
    });
  });
});
