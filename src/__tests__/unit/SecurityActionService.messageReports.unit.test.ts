import { createTracingRecorder } from '../fakes/recordingTracing';
import { Client, Message, User, type GuildMember } from 'discord.js';
import { DetectionType } from '../../repositories/types';
import { USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY } from '../../utils/userReportSettings';
import {
  buildMember,
  setupSecurityActions,
  clientWithMember,
  enableDetectionTestMode,
} from './securityActionServiceTestHarness';
import { initialSuspiciousDetection } from '../fakes/detectionEvents';

function localReportedMessage(guildId: string) {
  return {
    messageId: 'message-local',
    channelId: 'channel-local',
    guildId,
    content: 'local suspicious message',
  };
}

describe('SecurityActionService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    expectNoCaseThreads,
    expectReportAlertWithoutAi,
  } = setupSecurityActions();

  async function expectAlertWithoutCase(
    guildId: string,
    userId: string,
    member: GuildMember,
    triggerContent: string
  ) {
    const { verificationEventRepository, notificationManager } = getContext();
    const verificationEvents = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );
    expect(verificationEvents).toHaveLength(0);
    expectNoCaseThreads();
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ triggerSource: DetectionType.USER_REPORT, triggerContent })
    );
  }

  it('records a user-installed message report without opening a server case', async () => {
    const { detectionEventsRepository, threadManager, userModerationService } = getContext();

    const service = buildService();

    await service.handleMessageReport(
      { id: 'user-5', username: 'target-user' } as User,
      { id: 'reporter-5' } as User,
      {
        messageId: 'message-5',
        channelId: 'dm-channel-5',
        content: 'suspicious DM',
      }
    );

    const detectionEvent = await detectionEventsRepository.findById('det-1');
    expect(detectionEvent).toMatchObject({
      server_id: null,
      user_id: 'user-5',
      detection_type: DetectionType.USER_REPORT,
      message_id: 'message-5',
      channel_id: 'dm-channel-5',
      metadata: {
        type: 'user_installed_message_report',
        reporterId: 'reporter-5',
        targetUserId: 'user-5',
        targetUsername: 'target-user',
        channelId: 'dm-channel-5',
        messageId: 'message-5',
        content: 'suspicious DM',
      },
    });
    expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
  });

  it('marks user-installed message reports as globally excluded in detection test mode', async () => {
    const { detectionEventsRepository } = getContext();

    const restoreDetectionMode = enableDetectionTestMode('global-report-test-run');

    try {
      await buildService().handleMessageReport(
        { id: 'user-global-test', username: 'target-user' } as User,
        { id: 'reporter-global-test' } as User,
        {
          messageId: 'message-global-test',
          channelId: 'dm-channel-global-test',
          content: 'suspicious DM',
        }
      );

      const detectionEvent = await detectionEventsRepository.findById('det-1');
      expect(detectionEvent?.metadata).toMatchObject({
        type: 'user_installed_message_report',
        test_mode: true,
        test_run_id: 'global-report-test-run',
        excluded_from_accounting: true,
        accounting_exclusion_scope: 'global',
        accounting_excluded_by: 'system:test-mode',
        accounting_exclusion_reason: 'Detection test mode',
      });
    } finally {
      restoreDetectionMode();
    }
  });

  it('posts observed alerts for message reports from the same guild', async () => {
    const {
      serverRepository,
      serverMemberRepository,
      detectionEventsRepository,
      userModerationService,
    } = getContext();

    const guildId = 'guild-local-message';
    const userId = 'user-local-message';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: 'off',
      },
    });
    await serverMemberRepository.upsertMember(guildId, userId, {});
    const client = clientWithMember(member);
    const service = buildService(client);

    await service.handleMessageReport(
      { id: userId, username: 'target-user' } as User,
      { id: 'reporter-local-message' } as User,
      localReportedMessage(guildId)
    );

    const globalDetectionEvent = await detectionEventsRepository.findById('det-1');
    expect(globalDetectionEvent).toMatchObject({
      server_id: null,
      metadata: {
        type: 'guild_message_report',
        guildId,
      },
    });

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(1);
    expect(detectionEvents[0]).toMatchObject({
      server_id: guildId,
      user_id: userId,
      detection_type: DetectionType.USER_REPORT,
      message_id: 'message-local',
      channel_id: 'channel-local',
      metadata: {
        type: 'message_report',
        globalReportId: 'det-1',
        reporterId: 'reporter-local-message',
        sourceGuildId: guildId,
        sourceChannelId: 'channel-local',
      },
    });
    await expectAlertWithoutCase(guildId, userId, member, 'local suspicious message');
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
  });

  it('continues storing local message reports when report AI analysis fails', async () => {
    const { serverRepository, gptService } = getContext();

    const guildId = 'guild-local-message-ai-fails';
    const userId = 'user-local-message-ai-fails';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: 'off',
        report_ai_triage_enabled: true,
        report_ai_analyze_text: true,
      },
    });
    const client = clientWithMember(member);
    gptService.analyzeReportEvidence.mockRejectedValueOnce(new Error('OpenAI unavailable'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      await expect(
        buildService(client).handleMessageReport(
          { id: userId, username: 'target-user' } as User,
          { id: 'reporter-local-message' } as User,
          localReportedMessage(guildId)
        )
      ).resolves.toBe(true);
    } finally {
      warnSpy.mockRestore();
    }

    await expectReportAlertWithoutAi(guildId, userId, member);
  });

  it('posts local message report alerts even when the target has no stored member row', async () => {
    const { serverRepository, detectionEventsRepository, threadManager, userModerationService } =
      getContext();

    const guildId = 'guild-local-untracked-message';
    const userId = 'user-local-untracked-message';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: 'off',
      },
    });
    const client = clientWithMember(member);
    const service = buildService(client);

    await service.handleMessageReport(
      { id: userId, username: 'target-user' } as User,
      { id: 'reporter-local-message' } as User,
      {
        ...localReportedMessage(guildId),
        reason: 'reported from native context menu',
      }
    );

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(1);
    expect(detectionEvents[0].metadata).toMatchObject({
      type: 'message_report',
      reason: 'reported from native context menu',
    });
    await expectAlertWithoutCase(guildId, userId, member, 'reported from native context menu');
    expect(threadManager.createObservedEvidenceThread).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ triggerSource: DetectionType.USER_REPORT }),
      expect.objectContaining({ id: expect.any(String) }),
      undefined,
      expect.objectContaining({
        guildId,
        channelId: 'channel-local',
        messageId: 'message-local',
        content: 'local suspicious message',
      })
    );
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
  });

  it.each(['new', 'existing', 'failed retry', 'first failure'] as const)(
    'preserves a local report without duplicating case evidence or failure (%s)',
    async (scenario) => {
      const {
        serverRepository,
        detectionEventsRepository,
        verificationEventRepository,
        threadManager,
      } = getContext();

      const guildId = 'guild-active-message-report';
      const userId = 'user-active-message-report';
      await serverRepository.getOrCreateServer(guildId);
      const member = buildMember(guildId, userId);
      const initialDetection = await detectionEventsRepository.create(
        initialSuspiciousDetection(guildId, userId)
      );
      const activeCase = await createPendingCase(guildId, userId, initialDetection.id);
      const priorFailure = {
        action: 'private_evidence_thread',
        message: 'thread_creation_failed',
        at: '2026-11-11T00:00:00Z',
      };
      if (scenario === 'existing') {
        await verificationEventRepository.update(activeCase.id, {
          private_evidence_thread_id: 'evidence-1',
        });
      } else if (scenario === 'failed retry') {
        await verificationEventRepository.patchMetadata(activeCase.id, {
          action_failures: [priorFailure],
        });
      }
      if (scenario === 'failed retry' || scenario === 'first failure') {
        threadManager.createPrivateEvidenceThread.mockResolvedValueOnce(null);
      }
      const client = clientWithMember(member);
      const report = {
        guildId,
        channelId: 'channel',
        messageId: 'message',
        content: 'Captured text',
      };

      await buildService(client).handleMessageReport(
        member.user,
        { id: 'reporter' } as User,
        report
      );

      expect(threadManager.createPrivateEvidenceThread).toHaveBeenCalledWith(
        member,
        expect.objectContaining({ id: activeCase.id }),
        expect.objectContaining({ triggerSource: DetectionType.USER_REPORT }),
        expect.objectContaining({ id: expect.any(String) }),
        undefined,
        report
      );
      const metadata = (await verificationEventRepository.findById(activeCase.id))?.metadata;
      if (scenario === 'new') {
        expect(metadata).toMatchObject({ evidence_bundle: { posted_at: expect.any(String) } });
      } else {
        expect(metadata ?? {}).not.toHaveProperty('evidence_bundle');
      }
      if (scenario === 'failed retry') {
        expect(metadata).toMatchObject({ action_failures: [priorFailure] });
      }
      if (scenario === 'first failure') {
        expect(metadata ?? {}).not.toHaveProperty('action_failures');
      }
    }
  );

  it('notifies opted-in servers for external message reports', async () => {
    const {
      serverRepository,
      serverMemberRepository,
      notificationManager,
      threadManager,
      userModerationService,
    } = getContext();

    const member = buildMember('guild-external-1', 'user-6');
    await serverRepository.upsertByGuildId('guild-external-1', {
      settings: {
        [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: 'notify_only',
      },
    });
    await serverMemberRepository.upsertMember('guild-external-1', 'user-6', {});
    const client = clientWithMember(member);
    const service = buildService(client);

    await service.handleMessageReport(
      { id: 'user-6', username: 'target-user' } as User,
      { id: 'reporter-6' } as User,
      {
        messageId: 'message-6',
        channelId: 'dm-channel-6',
        content: 'external suspicious DM',
      }
    );

    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledWith(
      member,
      expect.objectContaining({
        triggerSource: DetectionType.USER_REPORT,
        triggerContent: 'external suspicious DM',
      })
    );
    expect(threadManager.createObservedEvidenceThread).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ triggerSource: DetectionType.USER_REPORT }),
      expect.objectContaining({ id: expect.any(String) }),
      undefined
    );
    expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
  });

  it('posts observed alerts in open-case opted-in servers for external message reports', async () => {
    const {
      serverRepository,
      serverMemberRepository,
      verificationEventRepository,
      notificationManager,
      userModerationService,
    } = getContext();

    const member = buildMember('guild-external-2', 'user-7');
    await serverRepository.upsertByGuildId('guild-external-2', {
      settings: {
        [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: 'open_case',
      },
    });
    await serverMemberRepository.upsertMember('guild-external-2', 'user-7', {});
    const client = clientWithMember(member);
    const service = buildService(client);

    await service.handleMessageReport(
      { id: 'user-7', username: 'target-user' } as User,
      { id: 'reporter-7' } as User,
      {
        messageId: 'message-7',
        channelId: 'dm-channel-7',
        content: 'external suspicious DM',
      }
    );

    const verificationEvents = await verificationEventRepository.findByUserAndServer(
      'user-7',
      'guild-external-2'
    );
    expect(verificationEvents).toHaveLength(0);
    expectNoCaseThreads();
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledWith(
      member,
      expect.objectContaining({
        triggerSource: DetectionType.USER_REPORT,
        triggerContent: 'external suspicious DM',
      })
    );
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
  });

  it('continues notify-only message report fan-out when one server notification fails', async () => {
    const {
      serverRepository,
      serverMemberRepository,
      notificationManager,
      threadManager,
      detectionEventsRepository,
      userModerationService,
    } = getContext();

    const firstMember = buildMember('guild-external-fail', 'user-8');
    const secondMember = buildMember('guild-external-success', 'user-8');
    await serverRepository.upsertByGuildId('guild-external-fail', {
      settings: {
        [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: 'notify_only',
      },
    });
    await serverRepository.upsertByGuildId('guild-external-success', {
      settings: {
        [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: 'notify_only',
      },
    });
    await serverMemberRepository.upsertMember('guild-external-fail', 'user-8', {});
    await serverMemberRepository.upsertMember('guild-external-success', 'user-8', {});
    const client = {
      guilds: {
        fetch: jest.fn().mockImplementation((guildId: string) =>
          Promise.resolve({
            members: {
              fetch: jest
                .fn()
                .mockResolvedValue(guildId === 'guild-external-fail' ? firstMember : secondMember),
            },
          })
        ),
      },
    } as unknown as Client;
    notificationManager.upsertObservedDetectionNotification
      .mockRejectedValueOnce(new Error('notification unavailable'))
      .mockResolvedValue({ id: 'observe-2' } as Message);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const service = buildService(client);

    await expect(
      service.handleMessageReport(
        { id: 'user-8', username: 'target-user' } as User,
        { id: 'reporter-8' } as User,
        {
          messageId: 'message-8',
          channelId: 'dm-channel-8',
          content: 'external suspicious DM',
        }
      )
    ).resolves.toBe(true);

    try {
      expect(consoleError).toHaveBeenCalledWith(
        'Failed to process message report fan-out for guild guild-external-fail:',
        expect.any(Error)
      );
      expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledTimes(2);
      expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
      const firstDetections = await detectionEventsRepository.findByServerAndUser(
        'guild-external-fail',
        'user-8'
      );
      const secondDetections = await detectionEventsRepository.findByServerAndUser(
        'guild-external-success',
        'user-8'
      );
      expect(firstDetections).toHaveLength(1);
      expect(secondDetections).toHaveLength(1);
      expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('continues open-case message report fan-out when one server notification fails', async () => {
    const { serverRepository, serverMemberRepository, notificationManager, threadManager } =
      getContext();

    const member = buildMember('guild-external-fail', 'user-9');
    await serverRepository.upsertByGuildId('guild-external-fail', {
      settings: {
        [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: 'open_case',
      },
    });
    await serverMemberRepository.upsertMember('guild-external-fail', 'user-9', {});
    const client = clientWithMember(member);
    notificationManager.upsertObservedDetectionNotification.mockRejectedValueOnce(
      new Error('notification unavailable')
    );
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const service = buildService(client);

    try {
      await expect(
        service.handleMessageReport(
          { id: 'user-9', username: 'target-user' } as User,
          { id: 'reporter-9' } as User,
          {
            messageId: 'message-9',
            channelId: 'dm-channel-9',
            content: 'external suspicious DM',
          }
        )
      ).resolves.toBe(true);
      expect(consoleError).toHaveBeenCalledWith(
        'Failed to process message report fan-out for guild guild-external-fail:',
        expect.any(Error)
      );
      expect(threadManager.createReportReviewThread).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('records separate successful and failed destinations after a report fan-out completes', async () => {
    const { serverRepository, serverMemberRepository, notificationManager } = getContext();

    const recorder = createTracingRecorder();
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const members = [buildMember('local', 'target'), buildMember('external', 'target')];
      for (const member of members) {
        await serverRepository.upsertByGuildId(member.guild.id, {
          settings: {
            [USER_REPORT_EXTERNAL_RESPONSE_MODE_SETTING_KEY]: 'notify_only',
            report_ai_triage_enabled: false,
          },
        });
        await serverMemberRepository.upsertMember(member.guild.id, member.id, {});
      }
      notificationManager.upsertObservedDetectionNotification
        .mockResolvedValueOnce({ id: 'sent' } as Message)
        .mockResolvedValueOnce(null);
      const client = {
        guilds: {
          fetch: jest.fn(async (id: string) => ({
            members: {
              fetch: jest.fn().mockResolvedValue(members.find((member) => member.guild.id === id)),
            },
          })),
        },
      } as unknown as Client;
      await expect(
        buildService(client).handleMessageReport(
          { id: 'target', username: 'target' } as User,
          { id: 'reporter' } as User,
          { messageId: 'reported', guildId: 'local', content: 'test' }
        )
      ).resolves.toBe(true);
      const root = recorder.spans.find((span) => span.name === 'report-moderation');
      expect(root).toBeDefined();
      expect(JSON.parse(String(root?.attributes['langfuse.observation.output']))).toMatchObject({
        actual_outcome: 'fan_out_complete',
      });
      const destinations = recorder.spans.filter((span) => span.name === 'report-destination');
      expect(destinations).toHaveLength(2);
      expect(
        destinations.every((span) => span.parentSpanContext?.spanId === root?.spanContext().spanId)
      ).toBe(true);
      const outputs = recorder.spans
        .map((span) => span.attributes['langfuse.observation.output'])
        .filter(Boolean)
        .map((value) => JSON.parse(String(value)));
      expect(outputs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ actual_outcome: 'observed_alert' }),
          expect.objectContaining({ actual_outcome: 'delivery_failed' }),
        ])
      );
      expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
      await recorder.shutdown();
    }
  });
});
