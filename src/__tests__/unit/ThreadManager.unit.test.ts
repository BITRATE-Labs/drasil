import { ChannelType, Client, Collection } from 'discord.js';
import {
  VERIFICATION_THREAD_TYPE,
  VERIFICATION_THREAD_TYPE_METADATA_KEY,
} from '../../services/ThreadManager';
import {
  DISCORD_MESSAGE_CONTENT_MAX_LENGTH,
  DEFAULT_VERIFICATION_PROMPT_TEMPLATE,
  renderVerificationPromptTemplate,
} from '../../utils/verificationPromptTemplate';
import { parseAdminActionCustomId } from '../../utils/adminActionCustomIds';
import { buildMember, extractComponentCustomIds, setupThreads } from './threadManagerTestHarness';

describe('ThreadManager (unit)', () => {
  const {
    getContext,
    createManager,
    createPendingEvent,
    pendingThreadWithFailedSend,
    pendingThread,
  } = setupThreads();

  function deniedThreadAccess() {
    const { thread } = getContext();
    (thread.members.add as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Missing Access'), { code: 50001 })
    );
    const manager = createManager();
    (manager as any).wait = jest.fn().mockResolvedValue(undefined);
    const member = buildMember('guild-1', 'user-1');
    return { manager, member };
  }

  async function linkedVerificationThread() {
    const { verificationEventRepository } = getContext();
    const manager = createManager({ user: { id: 'bot-1' } } as unknown as Client);
    const member = buildMember('guild-1', 'user-1');
    const event = await createPendingEvent();
    await verificationEventRepository.update(event.id, { thread_id: 'thread-1' });
    event.thread_id = 'thread-1';
    return { manager, member, event };
  }

  function mockLatestBotMessage(message: Record<string, unknown>) {
    const { thread } = getContext();
    (thread.messages.fetch as jest.Mock).mockResolvedValueOnce(
      new Map([['message-1', { author: { id: 'bot-1', bot: true }, ...message }]])
    );
  }

  it('creates a verification thread and stores thread_id', async () => {
    const { verificationEventRepository, channel, thread } = getContext();

    const { manager, member, event } = await pendingThread();

    const createdThread = await manager.createVerificationThread(member, event);
    const storedEvent = await verificationEventRepository.findById(event.id);

    expect(channel.threads.create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: ChannelType.PrivateThread,
      })
    );
    expect(thread.setInvitable).toHaveBeenCalledWith(false, expect.any(String));
    expect(createdThread?.id).toBe('thread-1');
    expect(storedEvent?.thread_id).toBe('thread-1');
    expect(event.metadata).toMatchObject({ initial_verification_prompt_message_id: 'message-1' });
    expect(storedEvent?.metadata).toMatchObject({
      [VERIFICATION_THREAD_TYPE_METADATA_KEY]: VERIFICATION_THREAD_TYPE,
    });
    expect(thread.members.add).toHaveBeenCalledWith(member.id);
    expect(thread.send).toHaveBeenCalledWith({
      content: renderVerificationPromptTemplate(DEFAULT_VERIFICATION_PROMPT_TEMPLATE, {
        userMention: `<@${member.id}>`,
        serverName: member.guild.name,
      }),
      allowedMentions: {
        parse: [],
        users: [member.id],
        roles: [],
        repliedUser: false,
      },
      components: expect.any(Array),
    });
    const prompt = thread.send.mock.calls[0][0] as { components: unknown[] };
    const customIds = extractComponentCustomIds(prompt.components);
    expect(customIds).toHaveLength(1);
    expect(parseAdminActionCustomId(customIds[0])).toEqual({
      surface: 'case',
      action: 'menu',
      userId: member.id,
      verificationEventId: 'ver-1',
    });
  });

  it('does not create a verification thread while the member is pending screening', async () => {
    const { channel, verificationEventRepository } = getContext();

    const manager = createManager();

    const member = buildMember('guild-1', 'user-1', 'Test Guild', true);
    const event = await createPendingEvent();

    await expect(manager.createVerificationThread(member, event)).rejects.toThrow(
      'membership screening/onboarding'
    );
    expect(channel.threads.create).not.toHaveBeenCalled();
    const storedEvent = await verificationEventRepository.findById(event.id);
    expect(storedEvent?.thread_id).toBeNull();
  });

  it('retries adding the flagged user before sending the verification prompt', async () => {
    const { thread } = getContext();

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    (thread.members.add as jest.Mock)
      .mockRejectedValueOnce(new Error('Missing Access'))
      .mockResolvedValueOnce(undefined);
    const manager = createManager();
    (manager as any).wait = jest.fn().mockResolvedValue(undefined);
    const member = buildMember('guild-1', 'user-1');
    const fetch = jest.fn().mockResolvedValue(member);
    (member as any).fetch = fetch;
    const event = await createPendingEvent();

    try {
      const createdThread = await manager.createVerificationThread(member, event);

      expect(createdThread?.id).toBe('thread-1');
      expect(thread.members.add).toHaveBeenCalledTimes(2);
      expect((manager as any).wait).toHaveBeenCalledWith(750);
      expect(fetch).toHaveBeenCalledWith(true);
      expect(thread.send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining(`<@${member.id}>`) })
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('explains parent-channel access when Discord denies adding the flagged user', async () => {
    const { channel, thread } = getContext();

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    channel.permissionsFor = jest.fn().mockReturnValue({
      has: jest.fn().mockReturnValue(false),
    });
    const { manager, member } = deniedThreadAccess();
    const event = await createPendingEvent();

    try {
      await expect(manager.createVerificationThread(member, event)).rejects.toMatchObject({
        code: 'parent_channel_access_denied',
        message: expect.stringContaining(
          'cannot currently view parent channel verification-channel'
        ),
      });
      expect(thread.members.add).toHaveBeenCalledTimes(4);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('describes missing access after parent access is visible as propagation', async () => {
    const { channel } = getContext();

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    channel.permissionsFor = jest.fn().mockReturnValue({
      has: jest.fn().mockReturnValue(true),
    });
    const { manager, member } = deniedThreadAccess();
    const event = await createPendingEvent();

    try {
      await expect(manager.createVerificationThread(member, event)).rejects.toMatchObject({
        code: 'parent_channel_access_pending',
        message: expect.stringContaining('not that the bot lost access'),
      });
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('explains pending screening when the refreshed member is still pending', async () => {
    const { thread } = getContext();

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { manager, member } = deniedThreadAccess();
    const pendingMember = buildMember('guild-1', 'user-1', 'Test Guild', true);
    const fetch = jest.fn().mockResolvedValue(pendingMember);
    (member as any).fetch = fetch;
    const event = await createPendingEvent();

    try {
      await expect(manager.createVerificationThread(member, event)).rejects.toMatchObject({
        code: 'membership_screening_pending',
        message: expect.stringContaining('membership screening/onboarding'),
      });
      expect(fetch).toHaveBeenCalledWith(true);
      expect(thread.members.add).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('does not claim propagation when parent-channel access cannot be checked', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { manager, member } = deniedThreadAccess();
    const event = await createPendingEvent();

    try {
      await expect(manager.createVerificationThread(member, event)).rejects.toMatchObject({
        code: 'parent_channel_access_unverified',
        message: expect.stringContaining('parent-channel access could not be verified'),
      });
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('keeps a created verification thread linked when prompt send fails', async () => {
    const { verificationEventRepository, channel } = getContext();

    const { errorSpy, manager, member, event } = await pendingThreadWithFailedSend();

    try {
      await expect(manager.createVerificationThread(member, event)).rejects.toThrow(
        'Failed to send initial verification prompt'
      );
      const storedEvent = await verificationEventRepository.findById(event.id);

      expect(event.thread_id).toBe('thread-1');
      expect(channel.threads.create).toHaveBeenCalled();
      expect(storedEvent?.thread_id).toBe('thread-1');
      expect(storedEvent?.metadata).toMatchObject({
        [VERIFICATION_THREAD_TYPE_METADATA_KEY]: VERIFICATION_THREAD_TYPE,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('repairs an existing verification thread by adding the user and sending a missing prompt', async () => {
    const { channel, thread } = getContext();

    const { manager, member, event } = await linkedVerificationThread();

    const result = await manager.repairVerificationThread(member, event);

    expect(channel.threads.fetch).toHaveBeenCalledWith('thread-1');
    expect(thread.members.add).toHaveBeenCalledWith(member.id);
    expect(thread.messages.fetch).toHaveBeenCalledWith({ limit: 100 });
    expect(thread.send).toHaveBeenCalledWith({
      content: renderVerificationPromptTemplate(DEFAULT_VERIFICATION_PROMPT_TEMPLATE, {
        userMention: `<@${member.id}>`,
        serverName: member.guild.name,
      }),
      allowedMentions: {
        parse: [],
        users: [member.id],
        roles: [],
        repliedUser: false,
      },
      components: expect.any(Array),
    });
    const prompt = thread.send.mock.calls[0][0] as { components: unknown[] };
    const customIds = extractComponentCustomIds(prompt.components);
    expect(customIds).toHaveLength(1);
    expect(parseAdminActionCustomId(customIds[0])).toEqual({
      surface: 'case',
      action: 'menu',
      userId: member.id,
      verificationEventId: 'ver-1',
    });
    expect(result).toEqual({
      threadId: 'thread-1',
      threadCreated: false,
      userAdded: true,
      promptSent: true,
      promptAlreadyPresent: false,
    });
  });

  it('does not duplicate the verification prompt during repair', async () => {
    const { thread } = getContext();

    mockLatestBotMessage({
      id: 'message-1',
      channelId: thread.id,
      guildId: 'guild-1',
      type: 0,
      embeds: [],
      attachments: new Collection(),
      content: renderVerificationPromptTemplate(DEFAULT_VERIFICATION_PROMPT_TEMPLATE, {
        userMention: '<@user-1>',
        serverName: 'Test Guild',
      }),
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              customId: 'admin_actions:m:c:user-1',
              style: 1,
              label: 'Admin Actions',
            },
          ],
        },
      ],
    });
    const { manager, member, event } = await linkedVerificationThread();

    const result = await manager.repairVerificationThread(member, event);

    expect(thread.members.add).toHaveBeenCalledWith(member.id);
    expect(thread.send).not.toHaveBeenCalled();
    expect(result.promptAlreadyPresent).toBe(true);
    expect(result.promptSent).toBe(false);
  });

  it('sends a missing prompt when repair finds unrelated bot messages', async () => {
    const { thread } = getContext();

    mockLatestBotMessage({
      content: 'Case responder routing updated.',
      components: [],
    });
    const { manager, member, event } = await linkedVerificationThread();

    const result = await manager.repairVerificationThread(member, event);

    expect(thread.members.add).toHaveBeenCalledWith(member.id);
    expect(thread.send).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining(`<@${member.id}>`) })
    );
    expect(result.promptAlreadyPresent).toBe(false);
    expect(result.promptSent).toBe(true);
  });

  it('uses custom verification prompt template when configured', async () => {
    const { configService, thread } = getContext();

    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings: {
        verification_prompt_template:
          'Welcome {user_mention} to {server_name}.\nTell us about yourself.',
      },
    });

    const manager = createManager();

    const member = buildMember('guild-1', 'user-1', 'My @everyone Server');
    const event = await createPendingEvent();

    await manager.createVerificationThread(member, event);

    expect(thread.send).toHaveBeenCalledWith({
      content: 'Welcome <@user-1> to My @\u200beveryone Server.\nTell us about yourself.',
      allowedMentions: {
        parse: [],
        users: [member.id],
        roles: [],
        repliedUser: false,
      },
      components: expect.any(Array),
    });
  });

  it('falls back to default template and logs warning when config load fails', async () => {
    const { configService, thread } = getContext();

    (configService.getServerConfig as jest.Mock).mockRejectedValue(new Error('config failure'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const { manager, member, event } = await pendingThread();

      await manager.createVerificationThread(member, event);

      expect(thread.send).toHaveBeenCalledWith({
        content: renderVerificationPromptTemplate(DEFAULT_VERIFICATION_PROMPT_TEMPLATE, {
          userMention: `<@${member.id}>`,
          serverName: member.guild.name,
        }),
        allowedMentions: {
          parse: [],
          users: [member.id],
          roles: [],
          repliedUser: false,
        },
        components: expect.any(Array),
      });
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('truncates rendered prompt to Discord content limit', async () => {
    const { configService, thread } = getContext();

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const repeatedPlaceholder = '{user_mention}'.repeat(250);
      (configService.getServerConfig as jest.Mock).mockResolvedValue({
        settings: {
          verification_prompt_template: repeatedPlaceholder,
        },
      });

      const { manager, member, event } = await pendingThread();

      await manager.createVerificationThread(member, event);

      const sendPayload = (thread.send as jest.Mock).mock.calls[0][0] as {
        content: string;
      };
      expect(sendPayload.content.length).toBeLessThanOrEqual(DISCORD_MESSAGE_CONTENT_MAX_LENGTH);
      expect(sendPayload.content).toContain(
        '[Verification prompt truncated to fit Discord message limits.]'
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Verification prompt exceeded Discord content limit')
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('falls back to admin channel when verification channel is missing', async () => {
    const { thread, configService } = getContext();

    const channel = {
      threads: {
        create: jest.fn().mockResolvedValue(thread),
      },
    };
    (configService.getVerificationChannel as jest.Mock).mockResolvedValue(undefined);
    (configService.getAdminChannel as jest.Mock).mockResolvedValue(channel);

    const { manager, member, event } = await pendingThread();

    await manager.createVerificationThread(member, event);

    expect(channel.threads.create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: ChannelType.PrivateThread,
      })
    );
    expect(thread.setInvitable).toHaveBeenCalledWith(false, expect.any(String));
  });
});
