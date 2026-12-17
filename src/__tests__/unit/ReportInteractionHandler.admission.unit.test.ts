import { prepareReportClient } from './reportApplicationTestHarness';
import { MessageFlags, User } from 'discord.js';
import { REPORT_USER_INITIATE_CUSTOM_ID } from '../../controllers/ReportInteractionHandler';
import { buildReportIntakeAdminActionsCustomId } from '../../utils/reportIntakeAdminActions';
import {
  buildMember,
  createReportIntakeService,
  buildInteraction,
  setupReportInteractions,
} from './reportInteractionHandlerTestHarness';

describe('ReportInteractionHandler (unit)', () => {
  const { getContext, createHandler } = setupReportInteractions();

  function mockIntakeThread(guildId?: string) {
    const { client, threadManager } = getContext();
    const reporter = buildMember('guild-1', 'reporter-1');
    const thread = {
      id: 'report-thread-1',
      ...(guildId === undefined ? {} : { guildId }),
      url: 'https://discord.com/channels/report-thread-1',
      delete: jest.fn().mockResolvedValue(undefined),
    };
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: { fetch: jest.fn().mockResolvedValue(reporter) },
    });
    threadManager.createReportIntakeThread.mockResolvedValueOnce(thread as any);
    return { thread, reporter };
  }

  function admittedReport() {
    const reportIntakeService = createReportIntakeService();
    reportIntakeService.openIntakeFromThread.mockResolvedValue({ id: 'intake-1' } as any);
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction(REPORT_USER_INITIATE_CUSTOM_ID, 'guild-1', {
      id: 'reporter-1',
    } as User);
    return { reportIntakeService, handler, interaction };
  }

  it('opens a private report intake thread from the report button', async () => {
    const { client, configService, threadManager } = getContext();

    const reporter = buildMember('guild-1', 'reporter-1');
    const adminChannel = { send: jest.fn().mockResolvedValue(undefined) };
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockResolvedValue(reporter),
      },
    });
    (configService.getAdminChannel as jest.Mock).mockResolvedValueOnce(adminChannel);
    const reportIntakeService = createReportIntakeService();
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction(REPORT_USER_INITIATE_CUSTOM_ID, 'guild-1', {
      id: 'reporter-1',
    } as User);

    prepareReportClient(client, interaction);

    await handler.handleReportUserInitiate(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(threadManager.createReportIntakeThread).toHaveBeenCalledWith(
      interaction.channel,
      reporter
    );
    expect(reportIntakeService.findOpenIntakeForReporter).toHaveBeenCalledWith({
      serverId: 'guild-1',
      reporterId: 'reporter-1',
    });
    expect(reportIntakeService.openIntakeFromThread).toHaveBeenCalledWith({
      serverId: 'guild-1',
      reporter,
      threadId: 'report-thread-1',
      channelId: expect.any(String),
    });
    expect(threadManager.activateReportIntakeThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'report-thread-1' }),
      reporter,
      'intake-1'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Opened a private report thread: https://discord.com/channels/report-thread-1\nAdd what happened there.',
    });
    expect(adminChannel.send).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [
          expect.objectContaining({
            data: expect.objectContaining({ title: 'Report thread opened' }),
          }),
        ],
        allowedMentions: { parse: [], roles: [], users: [], repliedUser: false },
      })
    );
    const adminMessage = (adminChannel.send as jest.Mock).mock.calls[0][0];
    const adminButton = adminMessage.components[0].toJSON().components[0];
    expect(adminButton).toMatchObject({
      custom_id: buildReportIntakeAdminActionsCustomId('intake-1'),
      label: 'Admin Actions',
    });
    expect(interaction.showModal).not.toHaveBeenCalled();
  });

  it('does not create a report intake thread when intake tracking is unavailable', async () => {
    const { client, threadManager } = getContext();

    const handler = createHandler(undefined);
    const interaction = buildInteraction(REPORT_USER_INITIATE_CUSTOM_ID, 'guild-1', {
      id: 'reporter-1',
    } as User);

    prepareReportClient(client, interaction);

    await handler.handleReportUserInitiate(interaction);

    expect(threadManager.createReportIntakeThread).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Report intake tracking is not available.',
    });
  });

  it.each(['admitted', 'refused', 'throw'])(
    'retains the existing report link and reports admission repair when %s',
    async (result) => {
      const { client, threadManager } = getContext();

      const reporter = buildMember('guild-1', 'reporter-1');
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        members: {
          fetch: jest.fn().mockResolvedValue(reporter),
        },
      });
      const reportIntakeService = createReportIntakeService();
      reportIntakeService.findOpenIntakeForReporter.mockResolvedValue({
        id: 'intake-1',
        thread_id: 'existing-thread-1',
      } as any);
      const handler = createHandler(reportIntakeService);
      if (result === 'throw')
        threadManager.activateReportIntakeThread.mockRejectedValueOnce(
          new Error('Permission check failed')
        );
      else threadManager.activateReportIntakeThread.mockResolvedValueOnce(result === 'admitted');
      const interaction = buildInteraction(REPORT_USER_INITIATE_CUSTOM_ID, 'guild-1', {
        id: 'reporter-1',
      } as User);

      prepareReportClient(client, interaction);
      jest.mocked(client.channels.fetch).mockResolvedValue({
        id: 'existing-thread-1',
        guildId: 'guild-1',
        isThread: () => true,
      } as never);

      await handler.handleReportUserInitiate(interaction);

      expect(threadManager.createReportIntakeThread).not.toHaveBeenCalled();
      expect(reportIntakeService.openIntakeFromThread).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith({
        content:
          result === 'admitted'
            ? 'Continue your report here: https://discord.com/channels/guild-1/existing-thread-1\nTo cancel, choose Close Report or send `close report` in that thread.'
            : 'Could not finish setting up the private report thread. Please ask a server admin to check Drasil thread permissions.\nSaved report: https://discord.com/channels/guild-1/existing-thread-1',
      });
      expect(reportIntakeService.markOpenFailed).not.toHaveBeenCalled();
    }
  );

  it('cleans up the report intake thread when persistence fails', async () => {
    const { client } = getContext();

    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { thread } = mockIntakeThread();
    const reportIntakeService = createReportIntakeService();
    reportIntakeService.openIntakeFromThread.mockRejectedValue(new Error('database unavailable'));
    const handler = createHandler(reportIntakeService);
    const interaction = buildInteraction(REPORT_USER_INITIATE_CUSTOM_ID, 'guild-1', {
      id: 'reporter-1',
    } as User);

    try {
      prepareReportClient(client, interaction);
      await handler.handleReportUserInitiate(interaction);
    } finally {
      consoleError.mockRestore();
    }

    expect(thread.delete).toHaveBeenCalledWith(
      'Report intake setup failed before reporter activation.'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'An error occurred while opening the report thread. Please try again later.',
    });
  });

  it('preserves the intake and thread when activation fails after admission may have started', async () => {
    const { client, threadManager } = getContext();

    const { thread } = mockIntakeThread('guild-1');
    threadManager.activateReportIntakeThread.mockResolvedValueOnce(false);
    const { reportIntakeService, handler, interaction } = admittedReport();

    prepareReportClient(client, interaction);

    await handler.handleReportUserInitiate(interaction);

    expect(reportIntakeService.markOpenFailed).not.toHaveBeenCalled();
    expect(thread.delete).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Could not finish setting up the private report thread. Please ask a server admin to check Drasil thread permissions.',
    });
  });

  it('keeps an activated report intake thread when the success reply fails', async () => {
    const { client, threadManager } = getContext();

    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { thread, reporter } = mockIntakeThread('guild-1');
    const { reportIntakeService, handler, interaction } = admittedReport();
    (interaction.editReply as jest.Mock)
      .mockRejectedValueOnce(new Error('interaction expired'))
      .mockResolvedValueOnce(undefined);

    try {
      prepareReportClient(client, interaction);
      await handler.handleReportUserInitiate(interaction);
    } finally {
      consoleError.mockRestore();
    }

    expect(threadManager.activateReportIntakeThread).toHaveBeenCalledWith(
      thread,
      reporter,
      'intake-1'
    );
    expect(thread.delete).not.toHaveBeenCalled();
    expect(reportIntakeService.markOpenFailed).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        'Opened a private report thread: https://discord.com/channels/report-thread-1\nAdd what happened there.',
    });
  });
});
