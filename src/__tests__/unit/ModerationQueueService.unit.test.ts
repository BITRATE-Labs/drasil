import {
  ActionRowBuilder,
  Collection,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type MessageCreateOptions,
} from 'discord.js';
import { ModerationQueueItemType } from '../../repositories/types';
import {
  buildService,
  buildVerificationEvent,
  buildServer,
  buildDetectionEvent,
  buildPendingScreeningMember,
} from './moderationQueueServiceTestHarness';
import {
  FakeModerationQueueRepository,
  FakeDiscordChannel,
  FakeDiscordMessage,
} from './moderationQueueServiceFixtures';

describe('ModerationQueueService', () => {
  it('prioritizes case navigation and retains moderation controls below it', async () => {
    const { service, channel } = buildService();
    await service.upsertCaseMirror(buildVerificationEvent());
    const payload = channel.sentMessages[0].payload as unknown as MessageCreateOptions;
    const embed = (payload.embeds![0] as EmbedBuilder).toJSON();
    const rows = (payload.components! as ActionRowBuilder<ButtonBuilder>[]).map((row) =>
      row.toJSON()
    );
    expect(embed.url).toBe('https://discord.com/channels/guild-1/admin-channel/admin-message');
    expect(embed.fields?.map((field) => field.name)).toEqual(['Created']);
    expect(JSON.stringify(embed)).not.toContain('case-1');
    expect(rows[0].components).toEqual([
      expect.objectContaining({ label: 'View case', url: embed.url, style: ButtonStyle.Link }),
    ]);
    expect(rows[1].components).toEqual([
      expect.objectContaining({
        label: 'Support thread',
        url: 'https://discord.com/channels/guild-1/support-thread',
      }),
      expect.objectContaining({
        label: 'Evidence thread',
        url: 'https://discord.com/channels/guild-1/evidence-thread',
      }),
    ]);
    expect(rows[2].components).toEqual(
      expect.arrayContaining([expect.objectContaining({ custom_id: 'verify_user-1' })])
    );
    expect(payload.allowedMentions).toEqual({ parse: [] });
  });

  it('keeps web navigation and left-member controls with ban disabled', async () => {
    const previousUrl = process.env.DRASIL_WEB_PUBLIC_URL;
    process.env.DRASIL_WEB_PUBLIC_URL = 'https://example.com';
    try {
      const server = buildServer();
      server.settings = { ...server.settings, moderator_ban_action_enabled: false };
      const { service, channel } = buildService({ server });
      await service.upsertCaseMirror({
        ...buildVerificationEvent(),
        metadata: { membership_state: 'left_or_removed' },
      });
      const payload = channel.sentMessages[0].payload as unknown as MessageCreateOptions;
      const rows = (payload.components! as ActionRowBuilder<ButtonBuilder>[]).map((row) =>
        row.toJSON()
      );
      expect(rows[0].components).toEqual([expect.objectContaining({ label: 'View case' })]);
      expect(rows[1].components).toEqual(
        expect.arrayContaining([expect.objectContaining({ label: 'Web Case' })])
      );
      expect(rows[2].components).toEqual(
        expect.arrayContaining([expect.objectContaining({ custom_id: 'close_user-1' })])
      );
      expect(rows[2].components).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ custom_id: 'ban_user-1' })])
      );
      expect(rows[2].components).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ custom_id: 'verify_user-1' })])
      );
    } finally {
      if (previousUrl === undefined) delete process.env.DRASIL_WEB_PUBLIC_URL;
      else process.env.DRASIL_WEB_PUBLIC_URL = previousUrl;
    }
  });

  it('keeps queue controls usable when case navigation destinations are missing', async () => {
    const { service, channel } = buildService();
    await service.upsertCaseMirror({
      ...buildVerificationEvent(),
      thread_id: null,
      private_evidence_thread_id: null,
      notification_message_id: null,
    });
    const payload = channel.sentMessages[0].payload as unknown as MessageCreateOptions;
    const embed = (payload.embeds![0] as EmbedBuilder).toJSON();
    const rows = (payload.components! as ActionRowBuilder<ButtonBuilder>[]).map((row) =>
      row.toJSON()
    );
    expect(embed.url).toBeUndefined();
    expect(rows).toHaveLength(1);
    expect(rows[0].components).toEqual(
      expect.arrayContaining([expect.objectContaining({ custom_id: 'verify_user-1' })])
    );
  });

  it('syncs pending cases and un-actioned observed alerts, then removes stale mirrors', async () => {
    const queueRepository = new FakeModerationQueueRepository();
    const stale = await queueRepository.upsert({
      serverId: 'guild-1',
      userId: 'stale-user',
      itemType: ModerationQueueItemType.CASE_MIRROR,
      verificationEventId: 'stale-case',
      queueChannelId: 'queue-channel',
      queueMessageId: 'queue-msg-stale',
    });
    const channel = new FakeDiscordChannel('queue-channel');
    channel.sentMessages.push(
      new FakeDiscordMessage('queue-msg-stale', 'queue-channel', { content: 'stale' })
    );
    const { service } = buildService({
      pendingCases: [buildVerificationEvent()],
      observedAlerts: [buildDetectionEvent()],
      queueRepository,
      channel,
    });

    await service.syncServerQueue('guild-1');

    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(
      channel.sentMessages.find((message) => message.id === stale.queue_message_id)?.deleted
    ).toBe(true);
    expect(queueRepository.items.map((item) => item.item_type).sort()).toEqual([
      ModerationQueueItemType.CASE_MIRROR,
      ModerationQueueItemType.OBSERVED_ALERT_MIRROR,
    ]);
  });

  it('retains a rejected stale cleanup receipt and continues cleaning later items', async () => {
    const { service, queueRepository, channel } = buildService();
    const first = await queueRepository.upsert({
      serverId: 'guild-1',
      userId: 'first-user',
      itemType: ModerationQueueItemType.CASE_MIRROR,
      verificationEventId: 'first-case',
      queueChannelId: 'queue-channel',
      queueMessageId: 'first-message',
    });
    await queueRepository.upsert({
      serverId: 'guild-1',
      userId: 'next-user',
      itemType: ModerationQueueItemType.CASE_MIRROR,
      verificationEventId: 'next-case',
      queueChannelId: 'queue-channel',
      queueMessageId: 'next-message',
    });
    const firstMessage = new FakeDiscordMessage('first-message', 'queue-channel', {});
    const nextMessage = new FakeDiscordMessage('next-message', 'queue-channel', {});
    channel.sentMessages.push(firstMessage, nextMessage);
    const cleanup = jest.spyOn(queueRepository, 'deleteStaleCaseMirror');
    cleanup.mockRejectedValueOnce(new Error('private provider payload'));
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(service.syncServerQueue('guild-1')).resolves.toBeUndefined();
      expect(queueRepository.items).toEqual([first]);
      expect(firstMessage.deleted).toBe(false);
      expect(nextMessage.deleted).toBe(true);
      expect(warning).toHaveBeenCalledWith('Stale moderation queue cleanup incomplete', {
        queue_item_id: first.id,
        item_type: ModerationQueueItemType.CASE_MIRROR,
        error_kind: 'error',
      });
    } finally {
      warning.mockRestore();
      cleanup.mockRestore();
    }
  });

  it('shows the advertising review reason without a suspicious content score', async () => {
    const { channel, service } = buildService();
    const event = buildDetectionEvent();
    const reason = 'Two unsolicited pitches within the review window.';
    await service.upsertObservedAlertMirror({
      ...event,
      confidence: 0,
      reasons: [reason],
      metadata: {
        ...(event.metadata as Record<string, string>),
        advertising_review_only: true,
        advertising: { reason },
      },
    });
    const embed = channel.sentMessages[0].embeds[0];
    expect(embed.title).toBe('Review advertising');
    expect(JSON.stringify(embed)).toContain(reason);
    expect(JSON.stringify(embed)).not.toMatch(/suspicious|confidence|0%/i);
  });

  it('does not create observed mirrors for detections without observed notifications', async () => {
    const { channel, queueRepository, service } = buildService();
    const detectionEvent = { ...buildDetectionEvent(), metadata: {} };

    await service.upsertObservedAlertMirror(detectionEvent);

    expect(channel.send).not.toHaveBeenCalled();
    expect(queueRepository.items).toHaveLength(0);
  });

  it('deletes observed alert mirrors without deleting case mirrors for the same detection', async () => {
    const queueRepository = new FakeModerationQueueRepository();
    await queueRepository.upsert({
      serverId: 'guild-1',
      userId: 'user-1',
      itemType: ModerationQueueItemType.CASE_MIRROR,
      verificationEventId: 'case-1',
      detectionEventId: 'det-2',
    });
    await queueRepository.upsert({
      serverId: 'guild-1',
      userId: 'user-2',
      itemType: ModerationQueueItemType.OBSERVED_ALERT_MIRROR,
      detectionEventId: 'det-2',
    });
    const { service } = buildService({ queueRepository });

    await service.deleteObservedAlertMirror('det-2');

    expect(queueRepository.items).toHaveLength(1);
    expect(queueRepository.items[0]).toMatchObject({
      item_type: ModerationQueueItemType.CASE_MIRROR,
      verification_event_id: 'case-1',
    });
  });

  it.each(['denied', 'missing', 'unavailable'])(
    'retains screening names when one responder cannot be confirmed to read the queue (%s)',
    async (state) => {
      const server = buildServer();
      const ids = ['11111111111111111', '22222222222222222'];
      server.settings = {
        ...server.settings,
        case_responder_role_ids: ids,
        case_responder_routing_mode: 'ping_only',
      };
      const { channel, service } = buildService({ server });
      const roles = ['admin-role', ...ids].map((id) => ({ id, permissions: { has: () => false } }));
      if (state === 'missing') roles.pop();
      channel.guild.roles.fetch.mockResolvedValue(
        new Collection(roles.map((role) => [role.id, role]))
      );
      if (state === 'unavailable')
        channel.guild.roles.fetch.mockRejectedValue(new Error('offline'));
      channel.permissionsFor.mockImplementation((subject) => ({
        has: () => subject?.id !== ids[1],
      }));
      const members = Array.from({ length: 4 }, (_, i) => ({
        ...buildPendingScreeningMember(),
        user_id: 'member-' + i,
      }));
      const mirror = await service.upsertPendingScreeningMembers(
        server.guild_id,
        members,
        7,
        new Date('2026-06-09T10:00:00Z')
      );
      expect(channel.send).toHaveBeenCalledTimes(4);
      expect(mirror).toBeNull();
    }
  );

  it('keeps names in the digest when there is no configured responder audience', async () => {
    const server = buildServer();
    server.admin_notification_role_id = null;
    const { channel, service } = buildService({ server });
    const mirror = await service.upsertPendingScreeningMembers(
      server.guild_id,
      [buildPendingScreeningMember()],
      7
    );
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(mirror).toBeNull();
  });

  it('returns evidence only for screening episodes with a persisted Discord queue message', async () => {
    const { channel, queueRepository, service } = buildService();
    const member = buildPendingScreeningMember();
    const now = new Date('2026-06-09T10:00:00Z');
    const mirror = await service.upsertPendingScreeningMembers(member.server_id, [member], 7, now);
    expect(mirror?.channelId).toBe(channel.id);
    expect(mirror?.episodes.get(member.user_id)).toBe(
      member.discord_member_pending_since?.getTime()
    );
    jest.spyOn(queueRepository, 'updateDiscordMessage').mockResolvedValueOnce(null);
    const incomplete = await service.upsertPendingScreeningMembers(
      member.server_id,
      [member],
      7,
      now
    );
    expect(incomplete?.episodes.size).toBe(0);
    channel.guildId = 'other-guild';
    expect(
      await service.upsertPendingScreeningMembers(member.server_id, [member], 7, now)
    ).toBeNull();
  });

  it('keeps long-pending screening members queued until screening clears', async () => {
    const { channel, queueRepository, service } = buildService();
    const member = buildPendingScreeningMember();

    await service.upsertPendingScreeningMember(member, 7, new Date('2026-06-09T10:00:00Z'));

    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(queueRepository.items).toHaveLength(1);
    expect(queueRepository.items[0]).toMatchObject({
      item_type: ModerationQueueItemType.PENDING_SCREENING_MEMBER,
      server_id: member.server_id,
      user_id: member.user_id,
    });
    expect(queueRepository.items[0].metadata).toMatchObject({
      threshold_days: 7,
      pending_since: member.discord_member_pending_since?.toISOString(),
    });

    await service.deletePendingScreeningMember(member.server_id, member.user_id);

    expect(channel.sentMessages[0].delete).toHaveBeenCalledTimes(1);
    expect(queueRepository.items).toHaveLength(0);
  });

  it('keeps queue send failures from escaping moderation flows', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const channel = new FakeDiscordChannel('queue-channel');
    channel.send.mockRejectedValueOnce(new Error('Missing permissions'));
    const { queueRepository, service } = buildService({ channel });

    await expect(service.upsertCaseMirror(buildVerificationEvent())).resolves.toBeUndefined();

    expect(queueRepository.items).toHaveLength(1);
    expect(queueRepository.items[0].queue_message_id).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to send live moderation queue item'),
      expect.any(Error)
    );
    warnSpy.mockRestore();
  });

  it('retains a case queue pointer when Discord deletion fails so reconciliation can retry', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { channel, queueRepository, service } = buildService();
    await service.upsertCaseMirror(buildVerificationEvent());
    channel.sentMessages[0].delete.mockRejectedValueOnce(new Error('Temporary Discord failure'));

    await service.deleteCaseMirror('case-1');

    expect(queueRepository.items).toHaveLength(1);
    expect(queueRepository.items[0].queue_message_id).toBe(channel.sentMessages[0].id);

    await service.deleteCaseMirror('case-1');

    expect(channel.sentMessages[0].delete).toHaveBeenCalledTimes(2);
    expect(queueRepository.items).toHaveLength(0);
    warnSpy.mockRestore();
  });

  it('clears a case queue pointer when its Discord channel no longer exists', async () => {
    const queueRepository = new FakeModerationQueueRepository();
    await queueRepository.upsert({
      serverId: 'guild-1',
      userId: 'user-1',
      itemType: ModerationQueueItemType.CASE_MIRROR,
      verificationEventId: 'case-1',
      queueChannelId: 'deleted-channel',
      queueMessageId: 'deleted-message',
    });
    const { service } = buildService({
      queueRepository,
      channelFetchError: Object.assign(new Error('Unknown Channel'), { code: 10003 }),
    });

    await service.deleteCaseMirror('case-1');

    expect(queueRepository.items).toHaveLength(0);
  });

  it('retains a case queue pointer when the Discord channel fetch fails transiently', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const queueRepository = new FakeModerationQueueRepository();
    await queueRepository.upsert({
      serverId: 'guild-1',
      userId: 'user-1',
      itemType: ModerationQueueItemType.CASE_MIRROR,
      verificationEventId: 'case-1',
      queueChannelId: 'queue-channel',
      queueMessageId: 'queue-message',
    });
    const { service } = buildService({
      queueRepository,
      channelFetchError: new Error('Temporary Discord failure'),
    });

    await service.deleteCaseMirror('case-1');

    expect(queueRepository.items).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to fetch live moderation queue channel'),
      expect.any(Error)
    );
    warnSpy.mockRestore();
  });

  it('runs the shared queue reconciliation at startup and once per day', async () => {
    jest.useFakeTimers();
    const { service } = buildService();
    const syncSpy = jest.spyOn(service, 'syncAllActiveServerQueues').mockResolvedValue();

    service.start();
    expect(syncSpy).toHaveBeenCalledTimes(1);
    await Promise.resolve();

    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(syncSpy).toHaveBeenCalledTimes(2);

    service.stop();
    jest.useRealTimers();
  });
});
