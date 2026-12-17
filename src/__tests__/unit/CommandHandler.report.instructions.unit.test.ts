import { prepareReportClient } from './reportApplicationTestHarness';
import { ChannelType, MessageFlags } from 'discord.js';
import {
  ReportInstructionsError,
  ReportInstructionsManager,
  ReportInstructionsRollbackRequiredError,
} from '../../controllers/ReportInstructionsManager';
import {
  buildHandler,
  restoreUserInstallReportingEnvAfterEach,
  adminGuild,
} from './commandHandlerTestHarness';
import { configureReportButton } from './reportCommandFixtures';

function existingInstructions() {
  return {
    id: 'message-1',
    author: { id: 'client-1' },
    components: [{ components: [{ customId: 'report_user_initiate' }] }],
    embeds: [{ title: 'Report a User' }],
    edit: jest.fn().mockResolvedValue(undefined),
  };
}

function reportChannel(fetch: jest.Mock) {
  return {
    id: 'channel-1',
    type: ChannelType.GuildText,
    messages: { fetch },
    send: jest.fn().mockResolvedValue({ id: 'message-2' }),
    toString: () => '<#channel-1>',
  } as any;
}

function repostCommand(getChannel: () => unknown) {
  return {
    commandName: 'setupreportbutton',
    user: { id: 'admin' },
    guild: {
      id: 'guild-1',
      members: { fetch: jest.fn().mockResolvedValue({ permissions: { has: () => true } }) },
    },
    options: { getChannel, getBoolean: () => true },
    deferReply: jest.fn(),
    editReply: jest.fn(),
  };
}

function expectExistingInstructionsUpdated(
  targetChannel: { send: jest.Mock },
  configService: ReturnType<typeof buildHandler>['configService'],
  interaction: { editReply: jest.Mock }
) {
  expect(targetChannel.send).not.toHaveBeenCalled();
  expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
    report_instructions_channel_id: 'channel-1',
    report_instructions_message_channel_id: 'channel-1',
    report_instructions_message_id: 'message-1',
  });
  expect(interaction.editReply).toHaveBeenCalledWith({
    content: 'Report instructions updated successfully in <#channel-1>.',
  });
}

function reportInstructionsCommand(
  targetChannel: ReturnType<typeof reportChannel>,
  getServerConfig: jest.Mock
) {
  const updateServerSettings = jest.fn().mockResolvedValue({});
  const { client, handler, configService } = buildHandler({
    getServerConfig,
    updateServerSettings,
  });
  const guild = adminGuild() as any;
  const interaction = configureReportButton(guild, targetChannel);
  prepareReportClient(client, interaction);
  return { handler, configService, interaction };
}

function storedInstructions() {
  return jest.fn().mockResolvedValue({
    settings: {
      report_instructions_channel_id: 'channel-1',
      report_instructions_message_id: 'message-1',
    },
  });
}

describe('CommandHandler report commands (unit)', () => {
  restoreUserInstallReportingEnvAfterEach();

  it('updates the existing report instructions message instead of sending a duplicate', async () => {
    const existingMessage = existingInstructions();
    const targetChannel = reportChannel(jest.fn().mockResolvedValue(existingMessage));
    const getServerConfig = storedInstructions();
    const { handler, configService, interaction } = reportInstructionsCommand(
      targetChannel,
      getServerConfig
    );

    await handler.handleSlashCommand(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(targetChannel.messages.fetch).toHaveBeenCalledWith({
      message: 'message-1',
      force: true,
    });
    expect(existingMessage.edit).toHaveBeenCalledWith({
      embeds: expect.any(Array),
      components: expect.any(Array),
    });
    const messagePayload = (existingMessage.edit as jest.Mock).mock.calls[0][0] as any;
    const embedJson = messagePayload.embeds[0].toJSON();
    expect(embedJson.title).toBe('Report a User');
    expect(embedJson.description).toContain(
      'Open a private thread to explain what happened and add evidence.'
    );
    expect(embedJson.description).not.toContain('picker');
    const buttonJson = messagePayload.components[0].toJSON().components[0];
    expect(buttonJson).toMatchObject({
      custom_id: 'report_user_initiate',
      label: 'Report a user',
    });
    expectExistingInstructionsUpdated(targetChannel, configService, interaction);
  });

  it('passes /setupreportbutton repost:true to the shared manager', async () => {
    const upsert = jest
      .spyOn(ReportInstructionsManager.prototype, 'upsertReportInstructionsMessage')
      .mockResolvedValue({ action: 'reposted', messageId: 'replacement' });
    const { client, handler } = buildHandler();
    const channel = {
      id: 'channel-1',
      type: ChannelType.GuildText,
      toString: () => '<#channel-1>',
    };
    const interaction = repostCommand(() => channel);
    prepareReportClient(client, interaction);
    await handler.handleSlashCommand(interaction as any);
    expect(upsert).toHaveBeenCalledWith('guild-1', channel, {
      repost: true,
      expectedMessageId: null,
      expectedChannelId: null,
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Report instructions reposted successfully in <#channel-1>.',
    });
  });

  it.each([
    [
      new Error('database host=private.example ' + 'query'.repeat(1000)),
      'Report panel setup failed. Check channel permissions and retry.',
    ],
    [
      new ReportInstructionsError('Refresh setup before reposting.'),
      'Report panel setup needs attention: Refresh setup before reposting.',
    ],
    [
      new ReportInstructionsRollbackRequiredError(),
      'Report panel setup needs attention: A report panel was published, but saving or rolling it back could not be confirmed. Existing panels were retained. Retry setup to recover the message.',
    ],
  ])('only exposes curated report setup errors (%s)', async (error, content) => {
    jest
      .spyOn(ReportInstructionsManager.prototype, 'upsertReportInstructionsMessage')
      .mockRejectedValue(error);
    const { client, handler } = buildHandler();
    const interaction = repostCommand(() => ({ id: 'channel-1', type: ChannelType.GuildText }));
    prepareReportClient(client, interaction);
    await handler.handleSlashCommand(interaction as any);
    expect(interaction.editReply).toHaveBeenCalledWith({ content, allowedMentions: { parse: [] } });
  });

  it('recreates report instructions when the stored message no longer exists', async () => {
    const targetChannel = reportChannel(jest.fn().mockRejectedValue({ code: 10008 }));
    const getServerConfig = storedInstructions();
    const { handler, configService, interaction } = reportInstructionsCommand(
      targetChannel,
      getServerConfig
    );

    await handler.handleSlashCommand(interaction);

    expect(targetChannel.send).toHaveBeenCalledWith({
      embeds: expect.any(Array),
      components: expect.any(Array),
    });
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      report_instructions_channel_id: 'channel-1',
      report_instructions_message_channel_id: 'channel-1',
      report_instructions_message_id: 'message-2',
      report_instructions_pending_publication: null,
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Report instructions recreated successfully in <#channel-1>.',
    });
  });

  it('reuses an existing bot-authored report instructions message without stored metadata', async () => {
    const existingMessage = existingInstructions();
    const targetChannel = reportChannel(jest.fn().mockResolvedValue([existingMessage]));
    const getServerConfig = jest.fn().mockResolvedValue({ settings: {} });
    const { handler, configService, interaction } = reportInstructionsCommand(
      targetChannel,
      getServerConfig
    );

    await handler.handleSlashCommand(interaction);

    expect(targetChannel.messages.fetch).toHaveBeenCalledWith({ limit: 50 });
    expect(existingMessage.edit).toHaveBeenCalledWith({
      embeds: expect.any(Array),
      components: expect.any(Array),
    });
    expectExistingInstructionsUpdated(targetChannel, configService, interaction);
  });
});
