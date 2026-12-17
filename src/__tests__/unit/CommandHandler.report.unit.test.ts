import { prepareReportClient } from './reportApplicationTestHarness';
import {
  ChatInputCommandInteraction,
  UserContextMenuCommandInteraction,
  InteractionContextType,
  MessageFlags,
  type MessageContextMenuCommandInteraction,
} from 'discord.js';
import { USER_REPORT_REASON_REQUIRED_SETTING_KEY } from '../../utils/userReportSettings';
import {
  buildHandler,
  commandReplies,
  guildWithTarget,
  restoreUserInstallReportingEnvAfterEach,
} from './commandHandlerTestHarness';

function directReport(
  route: string,
  targetUser: { id: string; username: string },
  fetch: jest.Mock
) {
  return {
    commandName: route === 'slash' ? 'report' : 'Report User',
    user: { id: 'reporter-1' },
    targetUser,
    guild: { id: 'guild-1', members: { fetch } },
    options: {
      getUser: jest.fn().mockReturnValue(targetUser),
      getString: jest.fn().mockReturnValue('reported'),
    },
    ...commandReplies(),
  };
}

async function submitDirectReport(
  { client, handler }: ReturnType<typeof buildHandler>,
  interaction: ReturnType<typeof directReport>
) {
  prepareReportClient(client, interaction);
  if (interaction.commandName === 'report')
    await handler.handleSlashCommand(interaction as unknown as ChatInputCommandInteraction);
  else
    await handler.handleUserContextMenuCommand(
      interaction as unknown as UserContextMenuCommandInteraction
    );
}

function reportCommand(guild: unknown, targetUser: { id: string; tag: string }, reason: string) {
  return {
    commandName: 'report',
    user: { id: 'reporter-1' },
    guild,
    options: {
      getUser: jest.fn().mockReturnValue(targetUser),
      getString: jest.fn().mockReturnValue(reason),
    },
    ...commandReplies(),
  } as unknown as ChatInputCommandInteraction;
}

function reportWithoutMemberLookup() {
  return {
    id: 'guild-1',
    members: { fetch: jest.fn().mockResolvedValue({ find: () => undefined }) },
  };
}

function reasonRequired() {
  return jest
    .fn()
    .mockResolvedValue({ settings: { [USER_REPORT_REASON_REQUIRED_SETTING_KEY]: true } });
}

function reportHandlerRequiringReason() {
  const handleUserReport = jest.fn().mockResolvedValue(true);
  const getServerConfig = reasonRequired();
  return buildHandler({ handleUserReport, getServerConfig });
}

function expectReportReceipt(
  interaction: ChatInputCommandInteraction | UserContextMenuCommandInteraction
) {
  expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  expect(interaction.editReply).toHaveBeenCalledWith({
    content: 'Report submitted for user `user-2`.',
    allowedMentions: { parse: [] },
  });
}

function reportMessage(guildId: string | null, context: InteractionContextType, content: string) {
  return {
    commandName: 'Report Message',
    user: { id: 'reporter-1' },
    targetMessage: { id: 'message-1', author: { id: 'user-2', username: 'target' }, content },
    channelId: 'channel-1',
    guildId,
    context,
    ...commandReplies(),
    showModal: jest.fn().mockResolvedValue(undefined),
  } as unknown as MessageContextMenuCommandInteraction;
}

describe('CommandHandler report commands (unit)', () => {
  restoreUserInstallReportingEnvAfterEach();

  it.each(
    ['slash', 'user context'].flatMap((route) =>
      ['receipt', 'routing'].map((failure) => [route, failure])
    )
  )('preserves direct %s outcome when %s fails after saving evidence', async (route, failure) => {
    const saved: string[] = [];
    const handleUserReport = jest.fn(async () => {
      saved.push('detection');
      if (failure === 'routing') throw new Error('delivery failed after saving detection');
    });
    const commands = buildHandler({ handleUserReport });
    const targetUser = { id: 'user-2', username: 'target' };
    const interaction = directReport(
      route,
      targetUser,
      jest.fn().mockResolvedValue({ id: 'user-2' })
    );
    if (failure === 'receipt')
      interaction.editReply.mockRejectedValueOnce(new Error('receipt failed'));
    await submitDirectReport(commands, interaction);
    expect(handleUserReport).toHaveBeenCalledTimes(1);
    expect(saved).toEqual(['detection']);
    if (failure === 'routing')
      expect(interaction.editReply).toHaveBeenCalledWith({
        content:
          "Drasil couldn't finish submitting this report. Please ask a moderator to review it.",
      });
    else
      expect(
        [...interaction.editReply.mock.calls, ...interaction.reply.mock.calls].some(([payload]) =>
          /error occurred|couldn't finish submitting|try again/i.test(payload.content)
        )
      ).toBe(false);
  });

  it.each(
    ['slash', 'user context'].flatMap((route) =>
      [true, false].map((hasUsername) => [route, hasUsername] as const)
    )
  )(
    'direct %s receipt uses the resolved username when available: %s',
    async (route, hasUsername) => {
      const commands = buildHandler({
        handleUserReport: jest.fn().mockResolvedValue(true),
      });
      const targetUser = { id: 'user-2', username: 'picker-label' };
      const targetMember = { id: 'user-2', user: { username: hasUsername ? 'tar`get' : '' } };
      const fetch = jest.fn().mockResolvedValue(targetMember);
      const interaction = directReport(route, targetUser, fetch);
      await submitDirectReport(commands, interaction);
      expect(interaction.editReply).toHaveBeenCalledWith({
        content: hasUsername
          ? "Report submitted for @`tar'get`."
          : 'Report submitted for user `user-2`.',
        allowedMentions: { parse: [] },
      });
      expect(fetch).toHaveBeenCalledWith('user-2');
    }
  );

  it('handles /report with Discord user picker target', async () => {
    const handleUserReport = jest.fn().mockResolvedValue(true);
    const { client, handler, securityActionService } = buildHandler({ handleUserReport });

    const targetUser = { id: 'user-2', tag: 'target#0001' };
    const targetMember = { id: targetUser.id };
    const interaction = reportCommand(guildWithTarget(targetMember), targetUser, 'reported reason');

    prepareReportClient(client, interaction);

    await handler.handleSlashCommand(interaction);

    expect(securityActionService.handleUserReport).toHaveBeenCalledWith(
      targetMember,
      interaction.user,
      'reported reason'
    );
    expectReportReceipt(interaction);
  });

  it('fails closed when current report settings cannot be loaded', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const handleUserReport = jest.fn().mockResolvedValue(true);
    const getServerConfig = jest.fn().mockRejectedValue(new Error('config unavailable'));
    const { client, handler, securityActionService } = buildHandler({
      handleUserReport,
      getServerConfig,
    });

    const targetUser = { id: 'user-2', tag: 'target#0001' };
    const interaction = reportCommand(guildWithTarget({ id: targetUser.id }), targetUser, '   ');

    prepareReportClient(client, interaction);

    await handler.handleSlashCommand(interaction);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        "Drasil couldn't finish submitting this report. Please ask a moderator to review it.",
    });

    expect(securityActionService.handleUserReport).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('requires /report reason when configured', async () => {
    const { client, handler, securityActionService } = reportHandlerRequiringReason();

    const guild = reportWithoutMemberLookup();
    const interaction = reportCommand(guild, { id: 'user-2', tag: 'target#0001' }, '   ');

    prepareReportClient(client, interaction);

    await handler.handleSlashCommand(interaction);

    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(securityActionService.handleUserReport).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Please include a reason for this report.',
    });
  });

  it('rejects /report self-reports', async () => {
    const handleUserReport = jest.fn().mockResolvedValue(true);
    const getServerConfig = jest.fn();
    const { client, handler, securityActionService } = buildHandler({
      handleUserReport,
      getServerConfig,
    });

    const guild = reportWithoutMemberLookup();
    const interaction = reportCommand(
      guild,
      { id: 'reporter-1', tag: 'reporter#0001' },
      'self report'
    );

    prepareReportClient(client, interaction);

    await handler.handleSlashCommand(interaction);

    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(getServerConfig).not.toHaveBeenCalled();
    expect(securityActionService.handleUserReport).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'You cannot report yourself.',
    });
  });

  it('handles Report User context command in a guild', async () => {
    const handleUserReport = jest.fn().mockResolvedValue(true);
    const { client, handler, securityActionService } = buildHandler({ handleUserReport });

    const targetUser = {
      id: 'user-2',
      username: 'target',
      globalName: 'Target User',
    } as any;
    const targetMember = { id: targetUser.id } as any;
    const guild = guildWithTarget(targetMember);

    const interaction = {
      commandName: 'Report User',
      user: { id: 'reporter-1' },
      targetUser,
      guild,
      ...commandReplies(),
    } as any;

    prepareReportClient(client, interaction);

    await handler.handleUserContextMenuCommand(interaction);

    expect(securityActionService.handleUserReport).toHaveBeenCalledWith(
      targetMember,
      interaction.user
    );
    expectReportReceipt(interaction);
  });

  it('rejects Report User context command when a report reason is required', async () => {
    const { client, handler, securityActionService } = reportHandlerRequiringReason();

    const guild = reportWithoutMemberLookup();

    const interaction = {
      commandName: 'Report User',
      user: { id: 'reporter-1' },
      targetUser: { id: 'user-2', username: 'target' },
      guild,
      ...commandReplies(),
    } as any;

    prepareReportClient(client, interaction);

    await handler.handleUserContextMenuCommand(interaction);

    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(securityActionService.handleUserReport).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'This server requires a report reason. Please use `/report` instead.',
    });
  });

  it('opens a Report Message modal when user-install reporting is enabled', async () => {
    process.env.DRASIL_USER_INSTALL_REPORTING_ENABLED = 'true';
    const handleMessageReport = jest.fn().mockResolvedValue(true);
    const { client, handler, securityActionService } = buildHandler({ handleMessageReport });

    const interaction = reportMessage(null, InteractionContextType.PrivateChannel, 'suspicious DM');

    prepareReportClient(client, interaction);

    await handler.handleMessageContextMenuCommand(interaction);

    expect(securityActionService.handleMessageReport).not.toHaveBeenCalled();
    expect(interaction.showModal).toHaveBeenCalledTimes(1);

    const modalJson = (interaction.showModal as jest.Mock).mock.calls[0][0].toJSON();
    expect(modalJson.custom_id).toBe('rmm:message-1:channel-1:user-2:0:2');
    expect(modalJson.components[0].components[0]).toMatchObject({
      custom_id: 'report_message_reason',
      required: false,
    });
  });

  it('requires the modal reason for guild Report Message when report reasons are required', async () => {
    process.env.DRASIL_USER_INSTALL_REPORTING_ENABLED = 'true';
    const handleMessageReport = jest.fn().mockResolvedValue(true);
    const getServerConfig = reasonRequired();
    const { client, handler, securityActionService } = buildHandler({
      getServerConfig,
      handleMessageReport,
    });

    const interaction = reportMessage(
      'guild-1',
      InteractionContextType.Guild,
      'suspicious server message'
    );

    prepareReportClient(client, interaction);

    await handler.handleMessageContextMenuCommand(interaction);

    expect(getServerConfig).toHaveBeenCalledWith('guild-1');
    expect(securityActionService.handleMessageReport).not.toHaveBeenCalled();
    expect(interaction.showModal).toHaveBeenCalledTimes(1);

    const modalJson = (interaction.showModal as jest.Mock).mock.calls[0][0].toJSON();
    expect(modalJson.custom_id).toBe('rmm:message-1:channel-1:user-2:guild-1:0');
    expect(modalJson.components[0].components[0]).toMatchObject({
      custom_id: 'report_message_reason',
      required: true,
    });
  });

  it('rejects Report Message context command when user-install reporting is disabled', async () => {
    delete process.env.DRASIL_USER_INSTALL_REPORTING_ENABLED;
    const handleMessageReport = jest.fn().mockResolvedValue(true);
    const { client, handler, securityActionService } = buildHandler({ handleMessageReport });

    const interaction = {
      commandName: 'Report Message',
      user: { id: 'reporter-1' },
      targetMessage: {
        id: 'message-1',
        author: { id: 'user-2', username: 'target' },
        content: 'suspicious DM',
      },
      reply: jest.fn().mockResolvedValue(undefined),
    } as any;

    prepareReportClient(client, interaction);

    await handler.handleMessageContextMenuCommand(interaction);

    expect(securityActionService.handleMessageReport).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'User-installable message reporting is not enabled for this Drasil deployment.',
      flags: MessageFlags.Ephemeral,
    });
  });
});
