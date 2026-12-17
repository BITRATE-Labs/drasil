import { mock } from 'jest-mock-extended';
import { WelcomeMessageCleanupService } from '../../services/WelcomeMessageCleanupService';
import { Events, Message, MessageType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { DetectionType } from '../../repositories/types';
import {
  buildHandler,
  buildMessage,
  buildCleanMessageDetection,
  buildReadOnlyConfigService,
  buildMember,
  idleDetection,
} from './eventHandlerTestHarness';

function messageAnalytics() {
  return {
    getStatus: jest.fn(),
    captureGuildEvent: jest.fn(),
    captureUserEvent: jest.fn().mockResolvedValue(undefined),
    shutdown: jest.fn(),
  };
}

function recentMessageConfig() {
  return buildReadOnlyConfigService({
    settings: {
      detection_response_mode: 'notify_only',
      gpt_message_check_count: 3,
      min_confidence_threshold: 70,
    },
  });
}

async function handleIntakeFailure(
  detectionOrchestrator: ReturnType<typeof idleDetection>,
  reportIntakeService: { handleThreadMessage: jest.Mock },
  message: ReturnType<typeof buildMessage>
) {
  const handler = buildHandler({ detectionOrchestrator, reportIntakeService });
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await (handler as any).handleMessage(message);
  } finally {
    errorSpy.mockRestore();
  }
}

function recentMessages(messages: { content_preview: string }[]) {
  return {
    findRecentByServerAndUser: jest.fn().mockResolvedValue(messages),
    recordMessage: jest.fn().mockResolvedValue(undefined),
    pruneExpired: jest.fn().mockResolvedValue(0),
  };
}

async function handleWithRecentMessages(
  detectionOrchestrator: Record<string, jest.Mock>,
  productAnalyticsService: ReturnType<typeof messageAnalytics>,
  messages: Parameters<typeof recentMessages>[0]
) {
  const configService = recentMessageConfig();
  const messageContextRepository = recentMessages(messages);
  const handler = buildHandler({
    detectionOrchestrator,
    configService,
    messageContextRepository,
    productAnalyticsService,
  });
  await (handler as any).handleMessage(buildMessage(new PermissionsBitField()));
}

describe('EventHandler (unit)', () => {
  it('collects configured bot messages before the bot-message moderation exclusion', async () => {
    const welcomeCleanup = mock<WelcomeMessageCleanupService>();
    welcomeCleanup.collect.mockResolvedValue(undefined);
    const handler = buildHandler({ welcomeCleanup });
    const message = { author: { bot: true } } as Message;
    await handler['handleMessage'](message);
    expect(welcomeCleanup.collect).toHaveBeenCalledWith(message);
  });

  it('uses only durable staged scheduling for accepted staged evidence', async () => {
    const reportIntakeService = { handleThreadMessage: jest.fn().mockResolvedValue(true) };
    const reportIntakeAgentService = { scheduleAnalysisForThreadMessage: jest.fn() };
    const handler = buildHandler({
      reportIntakeService,
      reportIntakeAgentService,
      configService: {
        getServerConfig: jest
          .fn()
          .mockResolvedValue({ settings: { report_intake_staged_enabled: true } }),
      },
    });
    const message = buildMessage(new PermissionsBitField()) as Message;
    Object.assign(message, { channel: { isThread: () => true } });
    await (handler as any).handleMessage(message);
    expect(reportIntakeService.handleThreadMessage).toHaveBeenCalledWith(message);
    expect(reportIntakeAgentService.scheduleAnalysisForThreadMessage).not.toHaveBeenCalled();
  });

  it('routes report edits and deletions through recoverable listeners', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const reportIntakeService = {
      handleThreadMessageUpdate: jest.fn().mockResolvedValue(true),
      handleThreadMessageDelete: jest.fn().mockResolvedValue(true),
    };
    const handler = buildHandler({ client, reportIntakeService });
    await handler.setupEventHandlers();
    const update = client.on.mock.calls.find(([event]) => event === Events.MessageUpdate)?.[1];
    const deletion = client.on.mock.calls.find(([event]) => event === Events.MessageDelete)?.[1];
    const message = buildMessage(new PermissionsBitField());
    Object.assign(message, { id: 'message-1', guildId: 'guild-1' });
    await update?.(null, message);
    await deletion?.(message);
    expect(reportIntakeService.handleThreadMessageUpdate).toHaveBeenCalledWith(message);
    expect(reportIntakeService.handleThreadMessageDelete).toHaveBeenCalledWith({
      guildId: 'guild-1',
      threadId: message.channelId,
      messageId: message.id,
    });
  });

  it.each([Events.MessageUpdate, Events.MessageDelete])(
    'contains failed report evidence %s events',
    async (event) => {
      const client = { on: jest.fn(), user: { id: 'bot-1' } };
      const error = new Error('evidence write failed');
      const reportIntakeService = {
        handleThreadMessageUpdate: jest.fn().mockRejectedValue(error),
        handleThreadMessageDelete: jest.fn().mockRejectedValue(error),
      };
      const handler = buildHandler({ client, reportIntakeService });
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      await handler.setupEventHandlers();
      const listener = client.on.mock.calls.find(([registered]) => registered === event)?.[1];
      const message = { id: 'message', guildId: 'guild', channelId: 'thread' };
      await expect(
        event === Events.MessageUpdate ? listener?.(null, message) : listener?.(message)
      ).resolves.toBeUndefined();
      expect(consoleError).toHaveBeenCalledWith(
        `Unexpected error in recoverable Discord event "${event}":`,
        error
      );
      consoleError.mockRestore();
    }
  );

  it('schedules report intake agent analysis after intake thread evidence is recorded', async () => {
    const reportIntakeService = { handleThreadMessage: jest.fn().mockResolvedValue(true) };
    const reportIntakeAgentService = { scheduleAnalysisForThreadMessage: jest.fn() };
    const detectionOrchestrator = buildCleanMessageDetection();
    const handler = buildHandler({
      reportIntakeService,
      reportIntakeAgentService,
      detectionOrchestrator,
    });
    const message = buildMessage(new PermissionsBitField()) as any;
    message.channel = { isThread: jest.fn().mockReturnValue(true), name: 'report-intake-test' };

    await (handler as any).handleMessage(message);

    expect(reportIntakeService.handleThreadMessage).toHaveBeenCalledWith(message);
    expect(reportIntakeAgentService.scheduleAnalysisForThreadMessage).toHaveBeenCalledWith(message);
    expect(detectionOrchestrator.detectMessage).not.toHaveBeenCalled();
  });

  it('skips automatic message detection for moderation members', async () => {
    const detectionOrchestrator = idleDetection();
    const configService = buildReadOnlyConfigService(
      {
        settings: {
          automatic_detection_exempt_moderators: true,
          detection_response_mode: 'notify_only',
          min_confidence_threshold: 70,
        },
      },
      {
        settings: {
          automatic_detection_exempt_moderators: true,
          detection_response_mode: 'notify_only',
        },
      }
    );
    const handler = buildHandler({ detectionOrchestrator, configService });

    await (handler as any).handleMessage(
      buildMessage(new PermissionsBitField(PermissionFlagsBits.KickMembers))
    );

    expect(configService.initialize).toHaveBeenCalled();
    expect(detectionOrchestrator.detectMessage).not.toHaveBeenCalled();
  });

  it('runs automatic message detection for moderation members when exemption is disabled', async () => {
    const detectionOrchestrator = buildCleanMessageDetection();
    const configService = buildReadOnlyConfigService(
      {
        settings: {
          automatic_detection_exempt_moderators: false,
          detection_response_mode: 'notify_only',
          min_confidence_threshold: 70,
        },
      },
      {
        settings: {
          automatic_detection_exempt_moderators: false,
          detection_response_mode: 'notify_only',
        },
      }
    );
    const handler = buildHandler({ detectionOrchestrator, configService });

    await (handler as any).handleMessage(
      buildMessage(new PermissionsBitField(PermissionFlagsBits.KickMembers))
    );

    expect(detectionOrchestrator.detectMessage).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'free nitro',
      expect.objectContaining({
        hasModerationPermissions: true,
        moderationPermissions: expect.arrayContaining(['kick_members']),
      })
    );
  });

  it('runs automatic message detection for regular members', async () => {
    const detectionOrchestrator = buildCleanMessageDetection();
    const handler = buildHandler({ detectionOrchestrator });

    await (handler as any).handleMessage(buildMessage(new PermissionsBitField()));

    expect(detectionOrchestrator.detectMessage).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'free nitro',
      expect.objectContaining({
        serverId: 'guild-1',
        userId: 'user-1',
        username: 'test-user',
      })
    );
  });

  it('skips automatic detection for Discord system messages', async () => {
    const detectionOrchestrator = idleDetection();
    const handler = buildHandler({ detectionOrchestrator });
    const message = buildMessage(new PermissionsBitField()) as any;
    message.system = true;
    message.type = MessageType.UserJoin;

    await (handler as any).handleMessage(message);

    expect(detectionOrchestrator.detectMessage).not.toHaveBeenCalled();
  });

  it('runs automatic message detection for Discord reply messages', async () => {
    const detectionOrchestrator = buildCleanMessageDetection();
    const handler = buildHandler({ detectionOrchestrator });
    const message = buildMessage(new PermissionsBitField()) as any;
    message.type = MessageType.Reply;

    await (handler as any).handleMessage(message);

    expect(detectionOrchestrator.detectMessage).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'free nitro',
      expect.objectContaining({
        serverId: 'guild-1',
        userId: 'user-1',
      })
    );
  });

  it('records report intake thread messages before automatic detection', async () => {
    const detectionOrchestrator = idleDetection();
    const reportIntakeService = {
      handleThreadMessage: jest.fn().mockResolvedValue(true),
    };
    const message = buildMessage(new PermissionsBitField()) as any;
    message.channel = { id: 'thread-1', isThread: jest.fn().mockReturnValue(true) };
    const handler = buildHandler({ detectionOrchestrator, reportIntakeService });

    await (handler as any).handleMessage(message);

    expect(reportIntakeService.handleThreadMessage).toHaveBeenCalledWith(message);
    expect(detectionOrchestrator.detectMessage).not.toHaveBeenCalled();
  });

  it('records report intake thread messages from detection-exempt moderators', async () => {
    const detectionOrchestrator = idleDetection();
    const configService = {
      initialize: jest.fn(),
      getCachedServerConfig: jest.fn().mockReturnValue({
        settings: { automatic_detection_exempt_moderators: true },
      }),
      getServerConfig: jest
        .fn()
        .mockResolvedValue({ settings: { automatic_detection_exempt_moderators: true } }),
    };
    const reportIntakeService = {
      handleThreadMessage: jest.fn().mockResolvedValue(true),
    };
    const message = buildMessage(new PermissionsBitField(PermissionFlagsBits.KickMembers)) as any;
    message.channel = { id: 'thread-1', isThread: jest.fn().mockReturnValue(true) };
    const handler = buildHandler({ detectionOrchestrator, configService, reportIntakeService });

    await (handler as any).handleMessage(message);

    expect(reportIntakeService.handleThreadMessage).toHaveBeenCalledWith(message);
    expect(configService.initialize).not.toHaveBeenCalled();
    expect(detectionOrchestrator.detectMessage).not.toHaveBeenCalled();
  });

  it('continues automatic detection when report intake handling fails', async () => {
    const detectionOrchestrator = buildCleanMessageDetection();
    const reportIntakeService = {
      handleThreadMessage: jest.fn().mockRejectedValue(new Error('database unavailable')),
    };
    const message = buildMessage(new PermissionsBitField()) as any;
    message.channel = { id: 'thread-1', isThread: jest.fn().mockReturnValue(true) };
    await handleIntakeFailure(detectionOrchestrator, reportIntakeService, message);

    expect(reportIntakeService.handleThreadMessage).toHaveBeenCalledWith(message);
    expect(detectionOrchestrator.detectMessage).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'free nitro',
      expect.objectContaining({
        serverId: 'guild-1',
        userId: 'user-1',
      })
    );
  });

  it('does not run automatic detection for likely report intake threads when intake handling fails', async () => {
    const detectionOrchestrator = idleDetection();
    const reportIntakeService = {
      handleThreadMessage: jest.fn().mockRejectedValue(new Error('database unavailable')),
    };
    const message = buildMessage(new PermissionsBitField()) as any;
    message.channel = {
      id: 'thread-1',
      name: 'Report intake: test-user',
      isThread: jest.fn().mockReturnValue(true),
    };
    await handleIntakeFailure(detectionOrchestrator, reportIntakeService, message);

    expect(reportIntakeService.handleThreadMessage).toHaveBeenCalledWith(message);
    expect(detectionOrchestrator.detectMessage).not.toHaveBeenCalled();
  });

  it('passes recent user messages and same-channel context into message detection', async () => {
    const detectionOrchestrator = buildCleanMessageDetection();
    const messageContextRepository = recentMessages([
      {
        content_preview: 'hello everyone',
      },
    ]);
    const handler = buildHandler({ detectionOrchestrator, messageContextRepository });
    const permissions = new PermissionsBitField();
    const firstMessage = buildMessage(permissions) as any;
    firstMessage.id = 'message-1';
    firstMessage.content = 'hello everyone';
    firstMessage.createdTimestamp = Date.now() - 1000;
    firstMessage.channelId = 'channel-1';
    firstMessage.channel.messages = { cache: new Map() };

    await (handler as any).handleMessage(firstMessage);

    const triggerMessage = buildMessage(permissions) as any;
    triggerMessage.id = 'message-2';
    triggerMessage.createdTimestamp = Date.now();
    triggerMessage.channelId = 'channel-1';
    triggerMessage.channel.messages = {
      cache: new Map([
        [
          'same-user-message',
          {
            id: 'same-user-message',
            author: { bot: false, id: 'user-1' },
            content: 'same user context should stay in recentMessages only',
            createdTimestamp: Date.now() - 750,
          },
        ],
        [
          'other-message',
          {
            id: 'other-message',
            author: { bot: false, id: 'other-user' },
            content: 'We are joking about giveaways',
            createdTimestamp: Date.now() - 500,
          },
        ],
      ]),
    };

    await (handler as any).handleMessage(triggerMessage);

    expect(detectionOrchestrator.detectMessage).toHaveBeenLastCalledWith(
      'guild-1',
      'user-1',
      'free nitro',
      expect.objectContaining({
        recentMessages: ['hello everyone'],
        channelContext: ['other_user: We are joking about giveaways'],
      })
    );
    expect(messageContextRepository.recordMessage).toHaveBeenCalled();
  });

  it('forces GPT for messages inside the configured first-message window', async () => {
    const detectionOrchestrator = {
      detectMessage: jest.fn().mockResolvedValue({
        label: 'OK',
        confidence: 0.6,
        reasons: [],
        triggerSource: DetectionType.SUSPICIOUS_CONTENT,
        triggerContent: 'free nitro',
        gptAnalysis: {
          result: 'OK',
          confidence: 0.8,
          reasons: ['Context looks legitimate'],
          reasonCodes: ['normal_context'],
          primarySignal: 'none',
          summary: 'Context looks legitimate.',
          model: 'test-model',
          promptVersion: 'test-prompt',
          isFallback: false,
        },
        gptTriggerReasons: ['first_recent_messages'],
      }),
      detectNewJoin: jest.fn(),
    };
    const productAnalyticsService = messageAnalytics();
    await handleWithRecentMessages(detectionOrchestrator, productAnalyticsService, []);

    expect(detectionOrchestrator.detectMessage).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'free nitro',
      expect.objectContaining({
        recentMessages: [],
      }),
      { forceGpt: true }
    );
    expect(productAnalyticsService.captureUserEvent).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'message detection forced gpt analyzed',
      expect.objectContaining({
        detection_type: DetectionType.SUSPICIOUS_CONTENT,
        detection_label: 'OK',
        confidence: 0.6,
        confidence_bucket: '50-69',
        detection_response_mode: 'notify_only',
        gpt_force_reason: 'first_recent_messages',
        gpt_force_net_new: true,
        gpt_trigger_reasons: ['first_recent_messages'],
        recent_message_count: 0,
        gpt_message_check_count: 3,
        gpt_used: true,
        gpt_result: 'OK',
        gpt_confidence: 0.8,
        gpt_confidence_bucket: '70-89',
        gpt_primary_signal: 'none',
        gpt_reason_codes: ['normal_context'],
        gpt_is_fallback: false,
      }),
      { detectionEventId: undefined }
    );
  });

  it('does not force GPT after the configured first-message window is full', async () => {
    const detectionOrchestrator = buildCleanMessageDetection();
    const productAnalyticsService = messageAnalytics();
    await handleWithRecentMessages(detectionOrchestrator, productAnalyticsService, [
      { content_preview: 'message 1' },
      { content_preview: 'message 2' },
      { content_preview: 'message 3' },
    ]);

    expect(detectionOrchestrator.detectMessage).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'free nitro',
      expect.objectContaining({
        recentMessages: ['message 1', 'message 2', 'message 3'],
      })
    );
    expect(productAnalyticsService.captureUserEvent).not.toHaveBeenCalled();
  });

  it('clamps the forced GPT message window to retained context capacity', async () => {
    const detectionOrchestrator = buildCleanMessageDetection();
    const configService = buildReadOnlyConfigService({
      settings: {
        detection_response_mode: 'notify_only',
        gpt_message_check_count: 25,
        min_confidence_threshold: 70,
      },
    });
    const messageContextRepository = recentMessages(
      Array.from({ length: 20 }, (_, index) => ({
        content_preview: `message ${index + 1}`,
      }))
    );
    const handler = buildHandler({
      detectionOrchestrator,
      configService,
      messageContextRepository,
    });

    await (handler as any).handleMessage(buildMessage(new PermissionsBitField()));

    expect(detectionOrchestrator.detectMessage).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'free nitro',
      expect.objectContaining({
        recentMessages: expect.arrayContaining(['message 1', 'message 20']),
      })
    );
    expect(detectionOrchestrator.detectMessage.mock.calls[0]).toHaveLength(4);
  });

  it.each([
    {
      name: 'loads config before exempting moderators when no cached config exists',
      source: 'message',
      method: 'detectMessage',
      triggerSource: DetectionType.SUSPICIOUS_CONTENT,
      triggerContent: 'free nitro',
    },
    {
      name: 'loads config before exempting moderator joins when no cached config exists',
      source: 'join',
      method: 'detectNewJoin',
      triggerSource: DetectionType.NEW_ACCOUNT,
      triggerContent: 'Server Join',
    },
  ] as const)('$name', async ({ source, method, triggerSource, triggerContent }) => {
    const detectionOrchestrator = idleDetection();
    detectionOrchestrator[method].mockResolvedValue({
      label: 'OK',
      confidence: 0,
      reasons: [],
      triggerSource,
      triggerContent,
    });
    const configService = buildReadOnlyConfigService({
      settings: {
        automatic_detection_exempt_moderators: false,
        detection_response_mode: 'notify_only',
        min_confidence_threshold: 70,
      },
    });
    configService.getCachedServerConfig.mockReturnValue(undefined);
    const handler = buildHandler({ detectionOrchestrator, configService });
    const permissions = new PermissionsBitField(PermissionFlagsBits.KickMembers);

    if (source === 'message') {
      await handler['handleMessage'](buildMessage(permissions));
    } else {
      await handler['handleGuildMemberAdd'](buildMember(permissions));
    }

    expect(configService.initialize).toHaveBeenCalled();
    expect(configService.getServerConfig).toHaveBeenCalledWith('guild-1');
    expect(detectionOrchestrator[method]).toHaveBeenCalled();
  });
});
