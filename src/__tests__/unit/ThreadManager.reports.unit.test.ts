import { ChannelType, Client, Collection, Guild, GuildMember, Message } from 'discord.js';
import {
  CASE_STAFF_ROUTING_METADATA_KEY,
  REPORT_REVIEW_THREAD_TYPE,
  ThreadManager,
  VERIFICATION_THREAD_TYPE_METADATA_KEY,
} from '../../services/ThreadManager';
import { DetectionType, ReportIntake } from '../../repositories/types';
import { parseReportIntakeAdminActionCustomId } from '../../utils/reportIntakeAdminActions';
import { buildMember, extractComponentLabels, setupThreads } from './threadManagerTestHarness';

function suspiciousDirectMessageReport() {
  return {
    label: 'SUSPICIOUS' as const,
    confidence: 1.0,
    reasons: ['Reported by user reporter-1. Reason: suspicious DM'],
    triggerSource: DetectionType.USER_REPORT,
    triggerContent: 'suspicious DM',
  };
}

function adminCaseDetection() {
  return {
    label: 'SUSPICIOUS' as const,
    confidence: 1.0,
    reasons: ['Admin case opened by <@admin-1>.'],
    triggerSource: DetectionType.ADMIN_CASE,
    triggerContent: 'Opened by <@admin-1>',
  };
}

describe('ThreadManager (unit)', () => {
  const {
    getContext,
    createManager,
    createPendingEvent,
    pendingThreadWithFailedSend,
    pendingThread,
  } = setupThreads();

  function expectModeratorActions() {
    const { thread } = getContext();
    const prompt = thread.send.mock.calls[0][0] as { components: unknown[] };
    expect(extractComponentLabels(prompt.components)).toEqual([
      'Verify',
      'Ban...',
      'Close',
      'Other Actions',
    ]);
  }

  it.each([
    'valid',
    'foreign author',
    'foreign guild',
    'foreign thread',
    'mixed controls',
    'foreign intake',
  ])('retires only scoped bot confirmation controls: %s', async (variant) => {
    const edit = jest.fn().mockResolvedValue(undefined);
    const message = {
      id: 'prompt-1',
      guildId: variant === 'foreign guild' ? 'other-guild' : 'guild-1',
      channelId: variant === 'foreign thread' ? 'other-thread' : 'thread-1',
      author: { id: variant === 'foreign author' ? 'other-bot' : 'bot-1' },
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              customId: `report_intake_confirm:${variant === 'foreign intake' ? 'other-intake' : 'intake-1'}:user-1`,
            },
            ...(variant === 'mixed controls' ? [{ type: 2, customId: 'unrelated_action' }] : []),
          ],
        },
      ],
      edit,
    };
    const fetch = jest.fn().mockResolvedValue(message);
    const client = {
      user: { id: 'bot-1' },
      channels: {
        fetch: jest.fn().mockResolvedValue({
          id: 'thread-1',
          guildId: 'guild-1',
          isThread: () => true,
          messages: { fetch },
        }),
      },
    };
    const manager = createManager(client as unknown as Client);
    await manager.retireReportConfirmationPrompts(
      { id: 'intake-1', thread_id: 'thread-1', server_id: 'guild-1' } as ReportIntake,
      ['prompt-1']
    );
    expect(fetch).toHaveBeenCalledWith({ message: 'prompt-1', force: true });
    if (variant === 'valid') expect(edit).toHaveBeenCalledWith({ components: [] });
    else expect(edit).not.toHaveBeenCalled();
  });

  it('creates a moderator-only report review thread without adding the reported user', async () => {
    const { verificationEventRepository, channel, thread } = getContext();

    const { manager, member, event } = await pendingThread();

    const createdThread = await manager.createReportReviewThread(
      member,
      event,
      suspiciousDirectMessageReport()
    );
    const storedEvent = await verificationEventRepository.findById(event.id);

    expect(channel.threads.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Report review: test-user',
        type: ChannelType.PrivateThread,
      })
    );
    expect(createdThread?.id).toBe('thread-1');
    expect(storedEvent?.thread_id).toBe('thread-1');
    expect(storedEvent?.metadata).toMatchObject({
      [VERIFICATION_THREAD_TYPE_METADATA_KEY]: REPORT_REVIEW_THREAD_TYPE,
    });
    expect(thread.members.add).not.toHaveBeenCalled();
    expect(thread.setInvitable).toHaveBeenCalledWith(false, expect.any(String));
    expect(thread.send).toHaveBeenCalledWith({
      content: expect.stringContaining('No case was opened automatically.'),
      allowedMentions: {
        parse: [],
        users: [],
        roles: [],
        repliedUser: false,
      },
      components: expect.any(Array),
    });
    expectModeratorActions();
  });

  it('keeps a created report review thread linked when prompt send fails', async () => {
    const { verificationEventRepository, channel } = getContext();

    const { errorSpy, manager, member, event } = await pendingThreadWithFailedSend();

    try {
      await expect(
        manager.createReportReviewThread(member, event, suspiciousDirectMessageReport())
      ).rejects.toThrow('Failed to send report review thread prompt');
      const storedEvent = await verificationEventRepository.findById(event.id);

      expect(channel.threads.create).toHaveBeenCalled();
      expect(storedEvent?.thread_id).toBe('thread-1');
      expect(storedEvent?.metadata).toMatchObject({
        [VERIFICATION_THREAD_TYPE_METADATA_KEY]: REPORT_REVIEW_THREAD_TYPE,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('creates an admin evidence thread from the notification message', async () => {
    const { thread, verificationEventRepository } = getContext();

    const { manager, member, event } = await pendingThread();
    const notificationMessage = {
      startThread: jest.fn().mockResolvedValue(thread),
      fetch: jest.fn().mockResolvedValue({ thread: null }),
    } as any;

    const createdThread = await manager.createPrivateEvidenceThread(
      member,
      event,
      adminCaseDetection(),
      notificationMessage
    );
    const storedEvent = await verificationEventRepository.findById(event.id);

    expect(notificationMessage.startThread).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Evidence: test-user' })
    );
    expect(createdThread?.id).toBe('thread-1');
    expect(storedEvent?.private_evidence_thread_id).toBe('thread-1');
    expect(thread.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Admin-only evidence thread for <@user-1> (user-1).'),
        allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
        components: expect.any(Array),
      })
    );
    expectModeratorActions();
  });

  it('recovers an already-attached admin evidence thread when duplicate start fails', async () => {
    const { thread, verificationEventRepository } = getContext();

    const { manager, member, event } = await pendingThread();
    const notificationMessage = {
      startThread: jest
        .fn()
        .mockRejectedValue(new Error('Thread already created for this message')),
      fetch: jest.fn().mockResolvedValueOnce({ thread: null }).mockResolvedValueOnce({ thread }),
    } as any;

    const recoveredThread = await manager.createPrivateEvidenceThread(
      member,
      event,
      adminCaseDetection(),
      notificationMessage
    );
    const storedEvent = await verificationEventRepository.findById(event.id);

    expect(notificationMessage.startThread).toHaveBeenCalled();
    expect(notificationMessage.fetch).toHaveBeenCalledTimes(2);
    expect(recoveredThread?.id).toBe('thread-1');
    expect(storedEvent?.private_evidence_thread_id).toBe('thread-1');
  });

  it('creates an inactive report intake thread before adding the reporter', async () => {
    const { channel, thread } = getContext();

    const manager = createManager();
    const reporter = buildMember('guild-1', 'reporter-1');

    const createdThread = await manager.createReportIntakeThread(channel as any, reporter);

    expect(channel.threads.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Report intake: test-user',
        type: ChannelType.PrivateThread,
      })
    );
    expect(createdThread?.id).toBe('thread-1');
    expect(thread.setInvitable).toHaveBeenCalledWith(false, expect.any(String));
    expect(thread.members.add).not.toHaveBeenCalled();
    expect(thread.send).not.toHaveBeenCalled();
  });

  it('activates a report intake thread by adding the reporter and welcome message', async () => {
    const { thread } = getContext();

    const manager = createManager();
    const reporter = buildMember('guild-1', 'reporter-1');

    const activated = await manager.activateReportIntakeThread(thread, reporter, 'intake-1');

    expect(activated).toBe(true);
    expect(thread.members.add).toHaveBeenCalledWith('reporter-1');
    expect(thread.send).toHaveBeenCalledWith({
      content: expect.stringContaining('Describe what happened and who you want to report.'),
      nonce: thread.id,
      enforceNonce: true,
      components: expect.any(Array),
      allowedMentions: {
        parse: [],
        users: ['reporter-1'],
        roles: [],
        repliedUser: false,
      },
    });
    const message = (thread.send as jest.Mock).mock.calls[0][0];
    const buttons = message.components[0].toJSON().components;
    expect(buttons.map((button: { label: string }) => button.label)).toEqual([
      'Close Report',
      'Admin Actions',
    ]);
    expect(parseReportIntakeAdminActionCustomId(buttons[0].custom_id)).toEqual({
      action: 'thread_close',
      intakeId: 'intake-1',
    });
    expect(parseReportIntakeAdminActionCustomId(buttons[1].custom_id)).toEqual({
      action: 'menu',
      intakeId: 'intake-1',
    });
  });

  it('keeps an admitted reporter thread when its scheduled opening card fails', async () => {
    const {
      configService,
      verificationEventRepository,
      userRepository,
      serverRepository,
      serverMemberRepository,
      thread,
    } = getContext();

    const presentation = {
      reconcile: jest.fn().mockRejectedValue(new Error('Report presentation changed')),
      presentClaim: jest.fn(),
    };
    const manager = new ThreadManager(
      {} as Client,
      configService,
      verificationEventRepository,
      userRepository,
      serverRepository,
      serverMemberRepository,
      presentation
    );
    const reporter = buildMember('guild-1', 'reporter-1');
    expect(await manager.activateReportIntakeThread(thread, reporter, 'intake-1')).toBe(true);
    expect(thread.members.add).toHaveBeenCalledWith('reporter-1');
    expect(presentation.reconcile).toHaveBeenCalledWith('intake-1');
    expect(thread.send).not.toHaveBeenCalled();
  });

  it.each(['failed', 'accepted response lost', 'delivered'])(
    'recovers a legacy welcome after initial delivery was %s without duplicating it',
    async (initial) => {
      const { thread, configService } = getContext();

      const manager = createManager({ user: { id: 'bot' } } as Client);
      const reporter = buildMember('guild-1', 'reporter-1');
      Object.assign(thread, { archived: false, fetch: jest.fn().mockResolvedValue(thread) });
      if (initial !== 'delivered') thread.send.mockRejectedValueOnce(new Error('Send failed'));
      expect(await manager.activateReportIntakeThread(thread, reporter, 'intake-1')).toBe(
        initial === 'delivered'
      );
      const content = (thread.send as jest.Mock).mock.calls[0][0].content as string;
      const welcome = {
        id: 'welcome',
        channelId: thread.id,
        author: { id: 'bot' },
        content,
        createdTimestamp: Date.now(),
      } as Message;
      const history = new Collection<string, Message>();
      (thread.members.fetch as jest.Mock).mockResolvedValue({ id: reporter.id });
      if (initial !== 'failed') history.set(welcome.id, welcome);
      (thread.messages.fetch as jest.Mock).mockResolvedValue(history);

      expect(await manager.activateReportIntakeThread(thread, reporter, 'intake-1', 'resume')).toBe(
        true
      );
      expect(thread.send).toHaveBeenCalledTimes(initial === 'failed' ? 2 : 1);
      history.set(welcome.id, welcome);
      expect(await manager.activateReportIntakeThread(thread, reporter, 'intake-1', 'resume')).toBe(
        true
      );
      expect(thread.send).toHaveBeenCalledTimes(initial === 'failed' ? 2 : 1);
      expect(thread.setArchived).not.toHaveBeenCalled();
      expect(thread.members.add).toHaveBeenCalledTimes(1);
      expect(configService.getServerConfig).toHaveBeenCalledTimes(3);
      for (const [payload] of (thread.send as jest.Mock).mock.calls)
        expect(payload).toMatchObject({ nonce: thread.id, enforceNonce: true });
    }
  );

  it.each(['present', 'absent', 'unavailable'])(
    'resumes staged reporter admission with %s membership without refreshing cards',
    async (membership) => {
      const {
        configService,
        verificationEventRepository,
        userRepository,
        serverRepository,
        serverMemberRepository,
        thread,
      } = getContext();

      const presentation = { reconcile: jest.fn(), presentClaim: jest.fn() };
      const manager = new ThreadManager(
        {} as Client,
        configService,
        verificationEventRepository,
        userRepository,
        serverRepository,
        serverMemberRepository,
        presentation
      );
      const reporter = buildMember('guild-1', 'reporter-1');
      (thread.members.fetch as jest.Mock).mockResolvedValue(
        membership === 'present' ? { id: reporter.id } : null
      );
      if (membership === 'unavailable')
        (thread.members.fetch as jest.Mock).mockRejectedValue(new Error('Membership unavailable'));
      expect(
        await manager.activateReportIntakeThread(thread, reporter, 'intake-1', 'resume_staged')
      ).toBe(true);
      expect(thread.members.fetch).toHaveBeenCalledWith({ member: reporter.id, force: true });
      expect(thread.members.add).toHaveBeenCalledTimes(membership === 'present' ? 0 : 1);
      expect(configService.getServerConfig).toHaveBeenCalledTimes(1);
      expect(presentation.reconcile).not.toHaveBeenCalled();
      expect(thread.messages.fetch).not.toHaveBeenCalled();
      expect(thread.send).not.toHaveBeenCalled();
      expect(thread.setArchived).not.toHaveBeenCalled();
    }
  );

  it('repairs responder access on resume after reporter admission succeeded', async () => {
    const { configService, thread } = getContext();

    const guild = {
      id: 'guild-1',
      roles: {
        fetch: jest.fn().mockResolvedValue({ members: new Map([['staff-1', { id: 'staff-1' }]]) }),
      },
    } as unknown as Guild;
    const reporter = { ...buildMember('guild-1', 'reporter-1'), guild } as GuildMember;
    (configService.getServerConfig as jest.Mock)
      .mockRejectedValueOnce(new Error('Settings unavailable'))
      .mockResolvedValue({
        settings: {
          case_responder_role_ids: ['123456789012345678'],
          case_responder_routing_mode: 'ping_and_add_members',
          case_responder_thread_member_cap: 5,
        },
      });
    const manager = createManager();
    expect(
      await manager.activateReportIntakeThread(thread, reporter, 'intake-1', 'resume_staged')
    ).toBe(true);
    expect(thread.members.add).toHaveBeenCalledWith(reporter.id);
    expect(thread.members.add).not.toHaveBeenCalledWith('staff-1');
    (thread.members.fetch as jest.Mock).mockResolvedValue({ id: reporter.id });
    (thread.members.add as jest.Mock).mockClear();

    expect(
      await manager.activateReportIntakeThread(thread, reporter, 'intake-1', 'resume_staged')
    ).toBe(true);

    expect(thread.members.add).toHaveBeenCalledWith('staff-1');
    expect(thread.members.add).not.toHaveBeenCalledWith(reporter.id);
    expect(thread.send).not.toHaveBeenCalled();
    expect(thread.setArchived).not.toHaveBeenCalled();
  });

  it.each(['archived', 'history unavailable', 'history incomplete'])(
    'does not send a replacement legacy welcome when %s',
    async (failure) => {
      const { thread } = getContext();

      const manager = createManager({ user: { id: 'bot' } } as Client);
      Object.assign(thread, {
        archived: failure === 'archived',
        fetch: jest.fn().mockResolvedValue(thread),
      });
      const history = new Collection<string, Message>();
      if (failure === 'history incomplete')
        for (let index = 0; index < 100; index++)
          history.set(String(index), {
            id: String(index),
            author: { id: 'reporter' },
            createdTimestamp: Date.now(),
          } as Message);
      (thread.messages.fetch as jest.Mock).mockResolvedValue(history);
      if (failure === 'history unavailable')
        (thread.messages.fetch as jest.Mock).mockRejectedValue(new Error('Forbidden'));
      expect(
        await manager.activateReportIntakeThread(
          thread,
          buildMember('guild-1', 'reporter-1'),
          'intake-1',
          'resume'
        )
      ).toBe(false);
      expect(thread.send).not.toHaveBeenCalled();
      expect(thread.setArchived).not.toHaveBeenCalled();
    }
  );

  it('adds configured case responder role members to private report review threads', async () => {
    const { configService, thread, verificationEventRepository } = getContext();

    const staffMember = { id: 'staff-1' };
    const guild = {
      id: 'guild-1',
      name: 'Test Guild',
      members: {
        fetch: jest.fn().mockResolvedValue(undefined),
      },
      roles: {
        fetch: jest.fn().mockResolvedValue({
          members: new Map([['staff-1', staffMember]]),
        }),
      },
    } as any;
    const member = {
      ...buildMember('guild-1', 'user-1'),
      guild,
    } as GuildMember;
    (configService.getServerConfig as jest.Mock).mockResolvedValue({
      settings: {
        case_responder_role_ids: ['123456789012345678'],
        case_responder_routing_mode: 'ping_and_add_members',
        case_responder_thread_member_cap: 5,
      },
    });

    const manager = createManager();
    const event = await createPendingEvent();

    await manager.createReportReviewThread(member, event, suspiciousDirectMessageReport());

    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(thread.members.add).toHaveBeenCalledWith('staff-1');
    expect(thread.members.add).not.toHaveBeenCalledWith(member.id);
    const storedEvent = await verificationEventRepository.findById(event.id);
    expect(storedEvent?.metadata).toMatchObject({
      [CASE_STAFF_ROUTING_METADATA_KEY]: {
        addedUserIds: ['staff-1'],
        warnings: [],
      },
    });
  });
});
