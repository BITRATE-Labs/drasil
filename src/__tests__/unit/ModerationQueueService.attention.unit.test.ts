import { type Message } from 'discord.js';
import { CaseAttentionState, CaseKind, ModerationQueueItemType } from '../../repositories/types';
import {
  buildService,
  buildVerificationEvent,
  buildDetectionEvent,
} from './moderationQueueServiceTestHarness';
import { FakeDiscordChannel } from './moderationQueueServiceFixtures';

function supportThreadReply() {
  return {
    id: 'reply-1',
    channelId: 'support-thread',
    content: 'Please review this.',
    url: 'https://discord.com/channels/guild-1/support-thread/reply-1',
    createdTimestamp: Date.parse('2026-06-13T12:00:00Z'),
    author: { id: 'user-1' },
  };
}

function outsideQuarantineMessage() {
  return {
    id: 'outside-reply-1',
    channelId: 'general-channel',
    content: 'Unexpected message outside quarantine.',
    url: 'https://discord.com/channels/guild-1/general-channel/outside-reply-1',
    createdTimestamp: Date.parse('2026-06-13T12:00:00Z'),
    author: { id: 'user-1' },
  };
}

function acknowledgementActor(guildId: string) {
  return {
    guildId,
    requestId: 'interaction-1',
    source: 'discord_interaction',
    actor: { kind: 'user', userId: 'moderator-1' },
  } as const;
}

describe('ModerationQueueService', () => {
  it('debounces support-thread attention until acknowledgement deletes the reminder only', async () => {
    const { channel, queueRepository, service, attention } = buildService();
    const verificationEvent = buildVerificationEvent();
    const firstMessage = {
      id: 'reply-1',
      channelId: 'support-thread',
      content: 'I am a real member.',
      url: 'https://discord.com/channels/guild-1/support-thread/reply-1',
      createdTimestamp: Date.parse('2026-06-13T12:00:00Z'),
      author: { id: 'user-1' },
    } as unknown as Message;
    const secondMessage = {
      ...firstMessage,
      id: 'reply-2',
      content: 'Adding a screenshot next.',
      url: 'https://discord.com/channels/guild-1/support-thread/reply-2',
      createdTimestamp: Date.parse('2026-06-13T12:01:00Z'),
    } as unknown as Message;

    const firstResult = await service.recordSupportThreadAttention(verificationEvent, firstMessage);
    const secondResult = await service.recordSupportThreadAttention(
      verificationEvent,
      secondMessage
    );

    expect(firstResult).toEqual({ delivered: true, created: true });
    expect(secondResult).toEqual({ delivered: true, created: false });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.send.mock.calls[0][0].content).toBe('<@&admin-role>');
    expect(channel.sentMessages[0].edit).toHaveBeenCalledTimes(1);
    expect(queueRepository.items).toHaveLength(1);
    expect(queueRepository.items[0].last_source_message_id).toBe('reply-2');

    const acknowledged = await attention.acknowledge(acknowledgementActor('guild-1'), {
      itemId: queueRepository.items[0].id,
    });

    expect(acknowledged).toMatchObject({ kind: 'outcome', outcome: { status: 'acknowledged' } });
    expect(channel.sentMessages[0].delete).toHaveBeenCalledTimes(1);
    expect(queueRepository.items).toHaveLength(0);

    await expect(
      service.recordSupportThreadAttention(verificationEvent, secondMessage)
    ).resolves.toEqual({ delivered: true, created: true });
  });

  it('keeps recovery replies and outside-thread quarantine breaches as separate attention items', async () => {
    const { queueRepository, service } = buildService();
    const verificationEvent = {
      ...buildVerificationEvent(),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
    };
    const recoveryMessage = {
      id: 'recovery-reply',
      channelId: 'support-thread',
      content: 'I recovered my account.',
      url: 'https://discord.com/channels/guild-1/support-thread/recovery-reply',
      createdTimestamp: Date.parse('2026-06-13T12:00:00Z'),
      author: { id: 'user-1' },
    } as unknown as Message;
    const breachMessage = {
      ...recoveryMessage,
      id: 'outside-reply',
      channelId: 'general-channel',
      content: 'Unexpected message outside quarantine.',
      url: 'https://discord.com/channels/guild-1/general-channel/outside-reply',
    } as unknown as Message;

    await service.recordSupportThreadAttention(verificationEvent, recoveryMessage);
    await service.recordQuarantineBreachAttention(verificationEvent, breachMessage);

    expect(queueRepository.items).toHaveLength(2);
    expect(queueRepository.items.map((item) => item.source_thread_id)).toEqual(
      expect.arrayContaining(['support-thread', 'general-channel'])
    );
    expect(queueRepository.items.map((item) => item.item_type)).toEqual(
      expect.arrayContaining([
        ModerationQueueItemType.SUPPORT_THREAD_ATTENTION,
        ModerationQueueItemType.QUARANTINE_BREACH_ATTENTION,
      ])
    );
  });

  it('keeps same-channel breaches scoped to each quarantined case', async () => {
    const { queueRepository, service } = buildService();
    const firstCase = {
      ...buildVerificationEvent(),
      id: 'case-1',
      user_id: 'user-1',
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
    };
    const secondCase = { ...firstCase, id: 'case-2', user_id: 'user-2' };
    const breachMessage = outsideQuarantineMessage() as unknown as Message;

    await service.recordQuarantineBreachAttention(firstCase, breachMessage);
    await service.recordQuarantineBreachAttention(secondCase, {
      ...breachMessage,
      id: 'outside-reply-2',
      author: { id: 'user-2' },
    } as unknown as Message);

    expect(queueRepository.items).toHaveLength(2);
    expect(queueRepository.items.map((item) => item.verification_event_id)).toEqual([
      'case-1',
      'case-2',
    ]);
  });

  it('serializes concurrent breach alerts for the same quarantined case', async () => {
    const { channel, queueRepository, service } = buildService();
    const verificationEvent = {
      ...buildVerificationEvent(),
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
    };
    const firstMessage = outsideQuarantineMessage() as unknown as Message;
    const secondMessage = {
      ...firstMessage,
      id: 'outside-reply-2',
      url: 'https://discord.com/channels/guild-1/general-channel/outside-reply-2',
      createdTimestamp: Date.parse('2026-06-13T12:00:01Z'),
    } as unknown as Message;

    const results = await Promise.all([
      service.recordQuarantineBreachAttention(verificationEvent, firstMessage),
      service.recordQuarantineBreachAttention(verificationEvent, secondMessage),
    ]);

    expect(results).toEqual([
      { delivered: true, created: true },
      { delivered: true, created: false },
    ]);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.sentMessages[0].edit).toHaveBeenCalledTimes(1);
    expect(queueRepository.items).toHaveLength(1);
    expect(queueRepository.items[0].last_source_message_id).toBe('outside-reply-2');
  });

  it('retains attention when Discord reminder deletion fails', async () => {
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { channel, queueRepository, service, attention } = buildService();
    await service.recordSupportThreadAttention(
      buildVerificationEvent(),
      supportThreadReply() as unknown as Message
    );
    channel.sentMessages[0].delete.mockRejectedValueOnce(new Error('Missing permissions'));
    await expect(
      attention.acknowledge(acknowledgementActor('guild-1'), {
        itemId: queueRepository.items[0].id,
      })
    ).rejects.toThrow('Failed to delete live moderation queue message');
    expect(queueRepository.items).toHaveLength(1);
    warning.mockRestore();
  });

  it('does not acknowledge attention items from another server', async () => {
    const { channel, queueRepository, service, attention } = buildService();
    await service.recordSupportThreadAttention(
      buildVerificationEvent(),
      supportThreadReply() as unknown as Message
    );

    const acknowledged = await attention.acknowledge(acknowledgementActor('other-guild'), {
      itemId: queueRepository.items[0].id,
    });

    expect(acknowledged).toMatchObject({ kind: 'outcome', outcome: { status: 'already_handled' } });
    expect(channel.sentMessages[0].delete).not.toHaveBeenCalled();
    expect(queueRepository.items).toHaveLength(1);
  });

  it('reports attention as undelivered when the Discord queue send fails', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const channel = new FakeDiscordChannel('queue-channel');
    channel.send.mockRejectedValueOnce(new Error('Missing permissions'));
    const { queueRepository, service } = buildService({ channel });
    const message = {
      id: 'recovery-send-failed',
      channelId: 'support-thread',
      content: 'I recovered my account.',
      url: 'https://discord.com/channels/guild-1/support-thread/recovery-send-failed',
      createdTimestamp: Date.parse('2026-06-13T12:00:00Z'),
      author: { id: 'user-1' },
    } as unknown as Message;

    await expect(
      service.recordSupportThreadAttention(buildVerificationEvent(), message)
    ).resolves.toEqual({ delivered: false, created: true });

    expect(queueRepository.items).toHaveLength(1);
    expect(queueRepository.items[0].queue_message_id).toBeNull();
    warnSpy.mockRestore();
  });
});

describe('automatic response attention', () => {
  it('persists case-owned attention before unavailable Discord destination lookup', async () => {
    const { service, queueRepository } = buildService({
      channelFetchError: new Error('channel unavailable'),
    });
    await service.upsertCaseMirror(buildVerificationEvent());
    expect(queueRepository.items).toHaveLength(1);
    expect(queueRepository.items[0].item_type).toBe(ModerationQueueItemType.CASE_MIRROR);
  });

  const response = {
    action: 'kick',
    outcome: 'kicked',
    updatedAt: '2026-11-11T00:00:00.000Z',
    failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
    attention: 'required',
    caseId: null,
  };

  it('shows actual action separately from failed follow-up', async () => {
    const { service, channel } = buildService();
    await service.upsertObservedAlertMirror({
      ...buildDetectionEvent(),
      metadata: { automatic_moderation_response: response },
    });
    const embed = channel.sentMessages[0].embeds[0];
    expect(embed.description).toContain('Member kicked. Notification delivery failed.');
    expect(JSON.stringify(channel.sentMessages[0].payload.components)).not.toContain('kick_user');
    await service.upsertObservedAlertMirror({
      ...buildDetectionEvent(),
      metadata: {
        automatic_moderation_response: {
          ...response,
          failures: [{ step: 'persistence', code: 'persistence_failed' }],
          updatedAt: '2026-11-12T00:00:00.000Z',
        },
      },
    });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.sentMessages[0].embeds[0].description).toContain(
      'Member kicked. Follow-up records could not be saved.'
    );
    expect(channel.sentMessages[0].embeds[0].description).not.toContain(
      'Notification delivery failed.'
    );
  });

  it('persists response attention without Discord delivery', async () => {
    const event = {
      ...buildDetectionEvent(),
      metadata: { observed_action: 'kick', automatic_moderation_response: response },
    };
    const { service, queueRepository } = buildService({
      channelFetchError: new Error('unavailable'),
    });
    const upsert = jest.spyOn(queueRepository, 'upsert');
    await service.upsertObservedAlertMirror(event);
    await service.upsertObservedAlertMirror(event);
    expect(upsert).toHaveBeenCalled();
    expect(queueRepository.items).toHaveLength(1);
  });

  it('retains unresolved attention through reconciliation', async () => {
    const event = {
      ...buildDetectionEvent(),
      metadata: { observed_action: 'kick', automatic_moderation_response: response },
    };
    const { service, queueRepository } = buildService({ observedAlerts: [event] });
    await service.syncServerQueue(event.server_id!);
    expect(queueRepository.items).toHaveLength(1);
  });

  it('keeps persisted attention after a failed send', async () => {
    const event = {
      ...buildDetectionEvent(),
      metadata: { automatic_moderation_response: response },
    };
    const { service, queueRepository, channel } = buildService();
    channel.send.mockRejectedValueOnce(new Error('delivery failed'));
    const upsert = jest.spyOn(queueRepository, 'upsert');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await service.upsertObservedAlertMirror(event);
    expect(upsert).toHaveBeenCalled();
    expect(queueRepository.items).toHaveLength(1);
    expect(queueRepository.items[0].queue_message_id).toBeNull();
    warn.mockRestore();
  });

  it('propagates persistence failure before attempting delivery', async () => {
    const event = {
      ...buildDetectionEvent(),
      metadata: { automatic_moderation_response: response },
    };
    const { service, queueRepository, channel } = buildService();
    jest.spyOn(queueRepository, 'upsert').mockRejectedValueOnce(new Error('write failed'));
    await expect(service.upsertObservedAlertMirror(event)).rejects.toThrow('write failed');
    expect(channel.send).not.toHaveBeenCalled();
  });

  it('keeps acknowledged attention visible without repeated pings', async () => {
    const event = {
      ...buildDetectionEvent(),
      metadata: { automatic_moderation_response: { ...response, attention: 'acknowledged' } },
    };
    const { service, queueRepository, channel } = buildService();
    await service.upsertObservedAlertMirror(event);
    await service.upsertObservedAlertMirror(event);
    expect(queueRepository.items).toHaveLength(1);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.sentMessages[0].payload.allowedMentions).toEqual({ parse: [] });
  });

  it('uses authoritative projected attention for the acknowledgement control', async () => {
    const event = {
      ...buildDetectionEvent(),
      metadata: { automatic_moderation_response: response },
    };
    const { service, queueRepository, channel } = buildService();
    const item = await queueRepository.upsert({
      serverId: event.server_id!,
      userId: event.user_id,
      itemType: ModerationQueueItemType.OBSERVED_ALERT_MIRROR,
      detectionEventId: event.id,
      metadata: { automatic_moderation_response: { ...response, attention: 'acknowledged' } },
    });
    jest.spyOn(queueRepository, 'upsertAutomaticResponseAttention').mockResolvedValue(item);
    const upsert = jest.spyOn(queueRepository, 'upsert');
    await service.upsertObservedAlertMirror(event);
    expect(upsert).not.toHaveBeenCalled();
    expect(JSON.stringify(channel.sentMessages[0].payload.components)).toContain('Close alert');
    expect(JSON.stringify(channel.sentMessages[0].payload.components)).not.toContain('Acknowledge');
  });

  it('does not deliver stale attention rejected by authoritative projection', async () => {
    const event = {
      ...buildDetectionEvent(),
      metadata: { automatic_moderation_response: response },
    };
    const { service, queueRepository, channel } = buildService();
    jest.spyOn(queueRepository, 'upsertAutomaticResponseAttention').mockResolvedValue(null);
    await service.upsertObservedAlertMirror(event);
    expect(queueRepository.items).toHaveLength(0);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'cleans only the obsolete projection and retains it if Discord cleanup fails (%s)',
    async (deleted) => {
      const event = {
        ...buildDetectionEvent(),
        metadata: { automatic_moderation_response: response },
      };
      const { service, queueRepository, channel } = buildService();
      const retired = await queueRepository.upsert({
        serverId: event.server_id!,
        userId: event.user_id,
        itemType: ModerationQueueItemType.OBSERVED_ALERT_MIRROR,
        detectionEventId: event.id,
        metadata: { automatic_moderation_response: { ...response, attention: 'resolved' } },
      });
      jest
        .spyOn(queueRepository, 'upsertAutomaticResponseAttention')
        .mockImplementation(async (_data, deleteMessage) => {
          if (await deleteMessage(retired)) await queueRepository.deleteById(retired.id);
          return null;
        });
      const cleanup = jest.spyOn(service, 'deleteQueueMessage').mockResolvedValue(deleted);
      await service.upsertObservedAlertMirror(event);
      expect(cleanup).toHaveBeenCalledWith(retired);
      expect(await queueRepository.findById(retired.id)).toEqual(deleted ? null : retired);
      expect(channel.send).not.toHaveBeenCalled();
    }
  );
});
