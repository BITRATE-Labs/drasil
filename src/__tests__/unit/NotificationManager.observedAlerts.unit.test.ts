import { EmbedBuilder, Message, User } from 'discord.js';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import { GPT_PROFILE_MODEL, GPT_PROFILE_PROMPT_VERSION } from '../../services/GPTService';
import { AdminActionType, DetectionType } from '../../repositories/types';
import {
  buildMember,
  buildSuspiciousDetection,
  MockMessage,
  extractLabels,
  buildClientWithBotBanPermission,
  setupNotifications,
  mockSentMessage,
} from './notificationManagerTestHarness';

function observedMessageDetection() {
  return {
    server_id: 'guild-1',
    user_id: 'user-1',
    detection_type: DetectionType.SUSPICIOUS_CONTENT,
    confidence: 0.9,
    reasons: ['Suspicious content'],
    detected_at: new Date(),
    metadata: { observed_notification_message_id: 'message-1' },
  };
}

function setObservedWindow(
  configService: ReturnType<ReturnType<typeof setupNotifications>['getContext']>['configService']
) {
  (configService.getServerConfig as jest.Mock).mockResolvedValue({
    admin_notification_role_id: 'role-1',
    settings: {
      detection_response_mode: 'notify_only',
      observed_detection_notification_window_minutes: 60,
    },
  } as any);
}

function previousNotice(now: Date) {
  return {
    observed_notification_message_id: 'message-1',
    observed_notification_last_notified_at: now.toISOString(),
  };
}

function earlierDetection(now: Date) {
  return {
    server_id: 'guild-1',
    user_id: 'user-1',
    detection_type: DetectionType.SUSPICIOUS_CONTENT,
    confidence: 0.9,
    reasons: ['Previous suspicious content'],
    detected_at: now,
  };
}

function latestDetection(now: Date) {
  return {
    server_id: 'guild-1',
    user_id: 'user-1',
    detection_type: DetectionType.SUSPICIOUS_CONTENT,
    confidence: 0.85,
    reasons: ['Suspicious content'],
    detected_at: now,
  };
}

describe('NotificationManager (unit)', () => {
  const { getContext, createManager } = setupNotifications();

  function upsertObservedAlert(detectionEventId: string) {
    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection({
      confidence: 0.85,
      detectionEventId: detectionEventId,
    });
    const manager = createManager();
    return manager.upsertObservedDetectionNotification(member, detectionResult);
  }

  async function observedNotification(field: { name: string; value: string }) {
    const { detectionRepository, adminChannel } = getContext();
    const detectionEvent = await detectionRepository.create(observedMessageDetection());
    const message: MockMessage = {
      id: 'message-1',
      embeds: [new EmbedBuilder().setTitle('Observed suspicious activity').addFields(field)],
      edit: jest.fn().mockResolvedValue(undefined),
    };
    adminChannel.messages.fetch.mockResolvedValue(message as unknown as Message<true>);
    const manager = createManager(buildClientWithBotBanPermission() as any);
    return { message, detectionEvent, manager };
  }

  it('shows actual action separately from failed follow-up in an observed notification', async () => {
    const { detectionRepository, adminChannel } = getContext();

    const event = await detectionRepository.create({
      server_id: 'guild-1',
      user_id: 'user-1',
      detection_type: DetectionType.SUSPICIOUS_CONTENT,
      confidence: 0.8,
      metadata: {
        automatic_moderation_response: {
          action: 'kick',
          outcome: 'kicked',
          attention: 'required',
          caseId: null,
          updatedAt: '2026-11-11T00:00:00.000Z',
          failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
        },
      },
    });
    adminChannel.send.mockResolvedValue({ id: 'notification-1', channelId: 'admin-channel' });
    const manager = createManager();
    await manager.upsertObservedDetectionNotification(
      buildMember('guild-1', 'user-1'),
      buildSuspiciousDetection({
        confidence: 0.8,
        reasons: [],
        triggerContent: '',
        detectionEventId: event.id,
      })
    );
    const payload = adminChannel.send.mock.calls[0][0];
    expect(payload.embeds[0].toJSON().description).toContain(
      'Member kicked. Notification delivery failed.'
    );
    expect(JSON.stringify(payload.components)).toContain('Close alert');
    expect(JSON.stringify(payload.components)).not.toContain('observed:open:');
  });

  it('preserves outcome metadata written while observed notification delivery is in flight', async () => {
    const { detectionRepository, adminChannel } = getContext();

    const event = await detectionRepository.create({
      server_id: 'guild-1',
      user_id: 'user-1',
      detection_type: DetectionType.SUSPICIOUS_CONTENT,
      confidence: 0.8,
    });
    const response = {
      action: 'kick',
      outcome: 'kicked',
      attention: 'required',
      caseId: null,
      updatedAt: new Date().toISOString(),
      failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
    };
    adminChannel.send.mockImplementation(async () => {
      await detectionRepository.patchMetadata(event.id, {
        automatic_moderation_response: response,
      });
      return { id: 'notification-1', channelId: 'admin-channel' };
    });
    const manager = createManager();
    await manager.upsertObservedDetectionNotification(
      buildMember('guild-1', 'user-1'),
      buildSuspiciousDetection({
        confidence: 0.8,
        reasons: [],
        triggerContent: '',
        detectionEventId: event.id,
      })
    );
    expect((await detectionRepository.findById(event.id))?.metadata).toMatchObject({
      automatic_moderation_response: response,
      observed_notification_message_id: 'notification-1',
    });
  });

  it('sends an observe-only detection notification with action buttons', async () => {
    const { configService, detectionRepository, adminChannel } = getContext();

    setObservedWindow(configService);

    const detectionEvent = await detectionRepository.create({
      server_id: 'guild-1',
      user_id: 'user-1',
      detection_type: DetectionType.SUSPICIOUS_CONTENT,
      confidence: 0.9,
      reasons: ['Suspicious content'],
      detected_at: new Date(),
    });
    const member = buildMember('guild-1', 'user-1');
    const detectionResult: DetectionResult = buildSuspiciousDetection({
      reasons: [
        'Message contains suspicious keywords or patterns',
        'Risk analysis flagged recent message context as suspicious',
      ],
      detectionEventId: detectionEvent.id,
      gptAnalysis: {
        result: 'SUSPICIOUS',
        confidence: 0.91,
        reasons: ['Risk analysis flagged recent message context as suspicious'],
        reasonCodes: ['suspicious_keyword'],
        primarySignal: 'message_content',
        summary: 'Recent message context matches common scam patterns.',
        model: GPT_PROFILE_MODEL,
        promptVersion: GPT_PROFILE_PROMPT_VERSION,
        isFallback: false,
      },
      reportAiAnalysis: {
        result: 'needs_review',
        confidence: 0.74,
        summary: 'Reporter evidence needs moderator review.',
        reasonCodes: ['image_evidence'],
        evidenceCategories: ['image'],
        concerns: ['Screenshot indicates targeted harassment.'],
        recommendedAction: 'open_case',
        analyzedImageCount: 1,
        model: GPT_PROFILE_MODEL,
        promptVersion: 'report-triage-v1',
        isFallback: false,
      },
    });
    mockSentMessage(adminChannel);

    const manager = createManager();

    await manager.upsertObservedDetectionNotification(member, detectionResult);

    expect(adminChannel.send).toHaveBeenCalledTimes(1);
    const sendArgs = adminChannel.send.mock.calls[0][0] as {
      content?: string;
      allowedMentions?: { roles?: string[] };
      components: unknown[];
      embeds: EmbedBuilder[];
    };
    expect(sendArgs.content).toBe('<@&role-1>');
    expect(sendArgs.allowedMentions).toEqual({
      parse: [],
      roles: ['role-1'],
      users: [],
      repliedUser: false,
    });
    expect(sendArgs.components).toHaveLength(1);
    expect(extractLabels(sendArgs.components)).toEqual([
      'Open Case',
      'Ban...',
      'Dismiss',
      'Other Actions',
    ]);
    expect(sendArgs.embeds[0].data.title).toBe('Suspicious Activity Observed');
    const fields = sendArgs.embeds[0].data.fields ?? [];
    const reasonsField = fields.find((field) => field.name === 'Reasons');
    const aiField = fields.find((field) => field.name === 'Risk Analysis');
    const reportField = fields.find((field) => field.name === 'Report Triage');
    expect(reasonsField?.value).toContain('Message contains suspicious keywords or patterns');
    expect(aiField?.value).toBe(
      '**Suspicious** (High confidence)\n' +
        '**AI Assessment:** `Recent message context matches common scam patterns.`'
    );
    expect(reportField?.value).toBe(
      '**Needs review** (Medium confidence, 1 image analyzed)\n' +
        '**Assessment:** `Reporter evidence needs moderator review.`\n' +
        '**Suggested action:** Open a case'
    );

    const updatedEvent = await detectionRepository.findById(detectionEvent.id);
    expect(updatedEvent?.metadata).toMatchObject({
      observed_notification_message_id: 'message-1',
    });
  });

  it.each([true, false])(
    'keeps advertising-only and independent alerts separate (prior review-only=%s)',
    async (priorReviewOnly) => {
      const { detectionRepository, adminChannel } = getContext();

      const common = {
        server_id: 'guild-1',
        user_id: 'user-1',
        detection_type: DetectionType.SUSPICIOUS_CONTENT,
        confidence: 0,
      };
      await detectionRepository.create({
        ...common,
        metadata: {
          advertising_review_only: priorReviewOnly,
          observed_notification_message_id: 'original',
          observed_notification_last_notified_at: new Date().toISOString(),
        },
      });
      const latest = await detectionRepository.create({
        ...common,
        metadata: { advertising_review_only: !priorReviewOnly },
      });
      adminChannel.send.mockResolvedValue({ id: 'fresh' });
      await createManager().upsertObservedDetectionNotification(
        buildMember('guild-1', 'user-1'),
        buildSuspiciousDetection({ detectionEventId: latest.id })
      );
      expect(adminChannel.messages.fetch).not.toHaveBeenCalled();
      expect(adminChannel.send).toHaveBeenCalledTimes(1);
      if (!priorReviewOnly) {
        const embed = adminChannel.send.mock.calls[0][0].embeds[0] as EmbedBuilder;
        expect(embed.data.title).toBe('Review advertising');
        expect(embed.data.description).not.toContain('suspicious');
      }
    }
  );

  it('edits a recent observe-only notification instead of sending another ping', async () => {
    const { configService, detectionRepository, adminChannel } = getContext();

    const now = new Date();
    setObservedWindow(configService);

    await detectionRepository.create({
      ...earlierDetection(now),
      metadata: previousNotice(now),
    });
    const currentEvent = await detectionRepository.create(latestDetection(now));
    const existingMessage: MockMessage = {
      id: 'message-1',
      edit: jest.fn(),
    };
    existingMessage.edit.mockResolvedValue(existingMessage);
    adminChannel.messages.fetch.mockResolvedValue(existingMessage as unknown as Message<true>);

    await upsertObservedAlert(currentEvent.id);

    expect(adminChannel.send).not.toHaveBeenCalled();
    expect(adminChannel.messages.fetch).toHaveBeenCalledWith('message-1');
    expect(existingMessage.edit).toHaveBeenCalledTimes(1);
    const editArgs = existingMessage.edit.mock.calls[0][0] as { components: unknown[] };
    expect(editArgs.components).toHaveLength(1);
  });

  it.each(['actioned', 'response_closed'])(
    'sends a new observe-only notification after the previous alert was %s',
    async (closed) => {
      const { configService, detectionRepository, adminChannel } = getContext();

      const now = new Date();
      setObservedWindow(configService);

      await detectionRepository.create({
        ...earlierDetection(now),
        metadata: {
          ...previousNotice(now),
          ...(closed === 'actioned'
            ? { observed_action: 'false_positive' }
            : {
                automatic_moderation_response: {
                  action: 'notify',
                  outcome: 'failed',
                  attention: 'resolved',
                  caseId: null,
                  updatedAt: now.toISOString(),
                  failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
                },
              }),
        },
      });
      await detectionRepository.create({
        server_id: 'guild-1',
        user_id: 'user-1',
        detection_type: DetectionType.SUSPICIOUS_CONTENT,
        confidence: 0.88,
        reasons: ['Coalesced suspicious content'],
        detected_at: now,
        metadata: previousNotice(now),
      });
      const currentEvent = await detectionRepository.create(latestDetection(now));
      adminChannel.send.mockResolvedValue({ id: 'message-2', edit: jest.fn() });

      await upsertObservedAlert(currentEvent.id);

      expect(adminChannel.messages.fetch).not.toHaveBeenCalled();
      expect(adminChannel.send).toHaveBeenCalledTimes(1);
    }
  );

  it('clears observed action buttons even if the notification embed is missing', async () => {
    const { detectionRepository, adminChannel } = getContext();

    const detectionEvent = await detectionRepository.create(observedMessageDetection());
    const message: MockMessage = {
      id: 'message-1',
      embeds: [],
      edit: jest.fn().mockResolvedValue(undefined),
    };
    adminChannel.messages.fetch.mockResolvedValue(message as unknown as Message<true>);
    const manager = createManager(buildClientWithBotBanPermission() as any);

    const marked = await manager.markObservedDetectionActionTaken(
      detectionEvent.id,
      'dismissed this alert',
      { id: 'admin-1' } as User
    );

    expect(marked).toBe(false);
    expect(message.edit).toHaveBeenCalledWith({
      allowedMentions: { parse: [] },
      components: [],
    });
  });

  it('updates presentation and keeps admin actions after marking an observed false positive', async () => {
    const { message, detectionEvent, manager } = await observedNotification({
      name: 'User ID',
      value: 'user-1',
    });

    await manager.markObservedDetectionActionTaken(
      detectionEvent.id,
      'marked this detection as a false positive',
      { id: 'admin-1' } as User,
      AdminActionType.FALSE_POSITIVE
    );

    const editArgs = message.edit.mock.calls[0][0] as {
      components: unknown[];
      embeds: EmbedBuilder[];
    };
    expect(extractLabels(editArgs.components)).toEqual(['Other Actions']);
    expect(editArgs.embeds[0].data.title).toBe('Observed Alert Marked False Positive');
    expect(editArgs.embeds[0].data.color).toBe(0x00ff00);
  });

  it('restores observed action buttons after undo', async () => {
    const { message, detectionEvent, manager } = await observedNotification({
      name: 'Action Taken',
      value: 'dismissed this alert',
    });

    await manager.restoreObservedDetectionActions(detectionEvent.id, 'undid the dismissal', {
      id: 'admin-1',
    } as User);

    const editArgs = message.edit.mock.calls[0][0] as {
      components: unknown[];
      embeds: EmbedBuilder[];
    };
    expect(extractLabels(editArgs.components)).toEqual([
      'Open Case',
      'Ban...',
      'Dismiss',
      'Other Actions',
    ]);
    expect(editArgs.embeds[0].data.fields?.[0].name).toBe('Action Reverted');
  });
});
