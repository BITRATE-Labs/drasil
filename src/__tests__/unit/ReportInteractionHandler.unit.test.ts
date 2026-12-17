import { prepareReportClient } from './reportApplicationTestHarness';
import { GuildMember, User } from 'discord.js';
import { REPORT_USER_TYPED_MODAL_ID } from '../../controllers/ReportInteractionHandler';
import {
  REPORT_MESSAGE_MODAL_PREFIX,
  USER_REPORT_REASON_REQUIRED_SETTING_KEY,
} from '../../utils/userReportSettings';
import {
  buildMember,
  buildModalInteraction,
  setupReportInteractions,
} from './reportInteractionHandlerTestHarness';
import { expectDeferredBeforeGuildFetch } from '../fakes/interactionReplies';

function typedReportModal() {
  return buildModalInteraction(
    REPORT_USER_TYPED_MODAL_ID,
    'guild-1',
    { id: 'reporter-1' } as User,
    (id) => (id === 'report_target_user_input' ? '123456789012345678' : 'reported')
  );
}

describe('ReportInteractionHandler (unit)', () => {
  const { getContext, createHandler } = setupReportInteractions();

  function mockReportedMember() {
    const { client } = getContext();
    const member = buildMember('guild-1', '123456789012345678');
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: { fetch: jest.fn().mockResolvedValue(member) },
    });
    return member;
  }

  it('handles report modal submission', async () => {
    const { client, securityActionService } = getContext();

    const member = mockReportedMember();
    const handler = createHandler();
    const interaction = typedReportModal();

    prepareReportClient(client, interaction);

    await handler.handleReportUserModalSubmit(interaction);

    expect(securityActionService.handleUserReport).toHaveBeenCalledWith(
      member,
      interaction.user,
      'reported'
    );
    expectDeferredBeforeGuildFetch(interaction, client);
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Report submitted for @`test-user`.',
      allowedMentions: { parse: [] },
    });
  });

  it('returns a friendly report modal error when the member leaves before submission completes', async () => {
    const { client, securityActionService } = getContext();

    const member = buildMember('guild-1', '123456789012345678');
    const membersFetch = jest
      .fn()
      .mockResolvedValueOnce(member)
      .mockRejectedValueOnce(new Error('member left'));
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: membersFetch,
      },
    });
    const handler = createHandler();
    const interaction = typedReportModal();

    prepareReportClient(client, interaction);

    await handler.handleReportUserModalSubmit(interaction);

    expect(securityActionService.handleUserReport).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Could not find a user matching "123456789012345678" in this server.',
    });
  });

  it.each(
    ['message modal', 'typed modal'].flatMap((route) =>
      ['receipt', 'routing'].map((failure) => [route, failure])
    )
  )('preserves direct %s result when %s fails', async (route, failure) => {
    const { client, securityActionService } = getContext();

    Object.assign(client, {
      users: { fetch: jest.fn().mockResolvedValue({ id: 'user-2', username: 'target' }) },
      channels: { fetch: jest.fn().mockResolvedValue(null) },
    });
    const isMessage = route === 'message modal';
    const interaction = buildModalInteraction(
      isMessage
        ? `${REPORT_MESSAGE_MODAL_PREFIX}:message-1:channel-1:user-2:guild-1:0`
        : REPORT_USER_TYPED_MODAL_ID,
      'guild-1',
      { id: 'reporter-1' } as User,
      (id) => (id === 'report_target_user_input' ? '123456789012345678' : 'reported')
    );
    if (failure === 'receipt')
      (interaction.editReply as jest.Mock).mockRejectedValueOnce(new Error('receipt failed'));
    const submit = isMessage
      ? securityActionService.handleMessageReport
      : securityActionService.handleUserReport;
    if (failure === 'routing')
      submit.mockRejectedValueOnce(new Error('delivery failed after saving detection'));
    const handler = createHandler();
    prepareReportClient(client, interaction);
    if (isMessage) await handler.handleReportMessageModalSubmit(interaction);
    else await handler.handleReportUserModalSubmit(interaction);
    expect(submit).toHaveBeenCalledTimes(1);
    const calls = [
      ...(interaction.editReply as jest.Mock).mock.calls,
      ...(interaction.reply as jest.Mock).mock.calls,
      ...(interaction.followUp as jest.Mock).mock.calls,
    ];
    if (failure === 'routing')
      expect(calls).toContainEqual([
        expect.objectContaining({
          content:
            "Drasil couldn't finish submitting this report. Please ask a moderator to review it.",
        }),
      ]);
    else
      expect(
        calls.some(([payload]) =>
          /error occurred|couldn't finish submitting|try again/i.test(payload.content)
        )
      ).toBe(false);
  });

  it.each([true, false])(
    'submits Report Message modal with optional reason and resolved username %s',
    async (resolved) => {
      const { client, securityActionService } = getContext();

      const targetUser = { id: 'user-2', username: resolved ? 'tar`get' : 'user-2' } as User;
      (client as any).users = {
        fetch: resolved
          ? jest.fn().mockResolvedValue(targetUser)
          : jest.fn().mockRejectedValue(new Error('target unavailable')),
      };
      (client as any).channels = {
        fetch: jest.fn().mockResolvedValue({
          isTextBased: () => true,
          messages: {
            fetch: jest.fn().mockResolvedValue({
              content: 'suspicious message',
              attachments: new Map(),
            }),
          },
        }),
      };
      const handler = createHandler();
      const interaction = buildModalInteraction(
        `${REPORT_MESSAGE_MODAL_PREFIX}:message-1:channel-1:user-2:guild-1:0`,
        'guild-1',
        { id: 'reporter-1' } as User,
        () => 'message report reason'
      );

      prepareReportClient(client, interaction);

      await handler.handleReportMessageModalSubmit(interaction);

      expect(securityActionService.handleMessageReport).toHaveBeenCalledWith(
        expect.objectContaining({ id: targetUser.id, username: targetUser.username }),
        interaction.user,
        {
          messageId: 'message-1',
          channelId: 'channel-1',
          guildId: 'guild-1',
          content: 'suspicious message',
          reason: 'message report reason',
          interactionContext: 0,
        }
      );
      expect(interaction.editReply).toHaveBeenCalledWith({
        content: resolved
          ? "Report submitted for @`tar'get`."
          : 'Report submitted for user `user-2`.',
        allowedMentions: { parse: [] },
      });
    }
  );

  it('handles report modal submission with a modern username', async () => {
    const { client, securityActionService } = getContext();

    const member = {
      ...buildMember('guild-1', '123456789012345678'),
      displayName: 'Basic Bit',
      nickname: null,
      user: {
        id: '123456789012345678',
        username: 'basic_bit',
        globalName: 'Basic Bit',
        discriminator: '0',
        tag: 'basic_bit',
      },
    } as unknown as GuildMember;
    const memberCollection = {
      values: jest.fn(() => [member][Symbol.iterator]()),
    };
    const membersFetch = jest.fn().mockImplementation(async (id?: string) => {
      if (id === member.id) {
        return member;
      }
      return null;
    });
    const membersSearch = jest.fn().mockResolvedValue(memberCollection);
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: membersFetch,
        search: membersSearch,
      },
    });
    const handler = createHandler();
    const interaction = buildModalInteraction(
      REPORT_USER_TYPED_MODAL_ID,
      'guild-1',
      { id: 'reporter-1' } as User,
      (id) => (id === 'report_target_user_input' ? 'basic_bit' : 'reported')
    );

    prepareReportClient(client, interaction);

    await handler.handleReportUserModalSubmit(interaction);

    expect(membersSearch).toHaveBeenCalledWith({ query: 'basic_bit', limit: 100 });
    expect(securityActionService.handleUserReport).toHaveBeenCalledWith(
      member,
      interaction.user,
      'reported'
    );
  });

  it('handles report modal submission with an at-prefixed legacy username tag', async () => {
    const { client, securityActionService } = getContext();

    const member = {
      ...buildMember('guild-1', '123456789012345678'),
      user: {
        id: '123456789012345678',
        username: 'LegacyUser',
        globalName: null,
        discriminator: '1234',
        tag: 'LegacyUser#1234',
      },
    } as unknown as GuildMember;
    const memberCollection = {
      values: jest.fn(() => [member][Symbol.iterator]()),
    };
    const membersFetch = jest.fn().mockImplementation(async (id?: string) => {
      if (id === member.id) {
        return member;
      }
      return null;
    });
    const membersSearch = jest.fn().mockResolvedValue(memberCollection);
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: membersFetch,
        search: membersSearch,
      },
    });
    const handler = createHandler();
    const interaction = buildModalInteraction(
      REPORT_USER_TYPED_MODAL_ID,
      'guild-1',
      { id: 'reporter-1' } as User,
      (id) => (id === 'report_target_user_input' ? '@legacyuser#1234' : 'reported')
    );

    prepareReportClient(client, interaction);

    await handler.handleReportUserModalSubmit(interaction);

    expect(membersSearch).toHaveBeenCalledWith({ query: 'legacyuser', limit: 100 });
    expect(securityActionService.handleUserReport).toHaveBeenCalledWith(
      member,
      interaction.user,
      'reported'
    );
  });

  it('rejects ambiguous report modal name matches', async () => {
    const { client, securityActionService } = getContext();

    const firstMember = {
      ...buildMember('guild-1', '123456789012345678'),
      displayName: 'Same Name',
      nickname: null,
      user: {
        id: '123456789012345678',
        username: 'first_user',
        globalName: 'Same Name',
        discriminator: '0',
        tag: 'first_user',
      },
    } as unknown as GuildMember;
    const secondMember = {
      ...buildMember('guild-1', '223456789012345678'),
      displayName: 'Same Name',
      nickname: null,
      user: {
        id: '223456789012345678',
        username: 'second_user',
        globalName: 'Same Name',
        discriminator: '0',
        tag: 'second_user',
      },
    } as unknown as GuildMember;
    const memberCollection = {
      values: jest.fn(() => [firstMember, secondMember][Symbol.iterator]()),
    };
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn(),
        search: jest.fn().mockResolvedValue(memberCollection),
      },
    });
    const handler = createHandler();
    const interaction = buildModalInteraction(
      REPORT_USER_TYPED_MODAL_ID,
      'guild-1',
      { id: 'reporter-1' } as User,
      (id) => (id === 'report_target_user_input' ? 'Same Name' : 'reported')
    );

    prepareReportClient(client, interaction);

    await handler.handleReportUserModalSubmit(interaction);

    expect(securityActionService.handleUserReport).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Multiple users match that name. Please use their ID or @mention instead.',
    });
  });

  it('requires report modal reason when configured', async () => {
    const { configService, client, securityActionService } = getContext();

    configService.getServerConfig.mockResolvedValue({
      settings: {
        [USER_REPORT_REASON_REQUIRED_SETTING_KEY]: true,
      },
    } as any);
    const handler = createHandler();
    const interaction = buildModalInteraction(
      REPORT_USER_TYPED_MODAL_ID,
      'guild-1',
      { id: 'reporter-1' } as User,
      (id) => (id === 'report_target_user_input' ? '123456789012345678' : '   ')
    );

    prepareReportClient(client, interaction);

    await handler.handleReportUserModalSubmit(interaction);

    expect(securityActionService.handleUserReport).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Please include a reason for this report.',
    });
  });

  it('rejects report modal self-reports', async () => {
    const { client, securityActionService } = getContext();

    mockReportedMember();
    const handler = createHandler();
    const interaction = buildModalInteraction(
      REPORT_USER_TYPED_MODAL_ID,
      'guild-1',
      { id: '123456789012345678' } as User,
      (id) => (id === 'report_target_user_input' ? '123456789012345678' : 'reported')
    );

    prepareReportClient(client, interaction);

    await handler.handleReportUserModalSubmit(interaction);

    expect(securityActionService.handleUserReport).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'You cannot report yourself.',
    });
  });
});
