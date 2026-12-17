import { Pool } from 'pg';
import { insertModerationActionRequestWithReceipt } from '../../../apps/web/lib/moderationActionRequestQueue';
import { NotificationManager } from '../../services/NotificationManager';
import { ChannelType, EmbedBuilder } from 'discord.js';
import {
  AdminActionType,
  DetectionType,
  ModerationActionRequestType,
} from '../../repositories/types';
import { getPrismaClient } from '../testDb';
import { getReportBanAttemptToken } from '../../repositories/ModerationActionRequestRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { fixture, PersistenceInput, integration } from './reportBanRecoveryTestHarness';

jest.mock('../../../apps/web/lib/setupDataAdapter', () => ({ getPostgresPool: jest.fn() }));

async function installRetryGuard(
  f: Awaited<ReturnType<typeof fixture>>,
  guard: string,
  prisma: ReturnType<typeof getPrismaClient>
): Promise<void> {
  if (
    ['banned', 'banned_updates_pending', 'ban_outcome_unknown', 'nonexact-receipt'].includes(guard)
  )
    await prisma.moderation_action_requests.update({
      where: { id: f.request.id },
      data: {
        result: {
          observed_ban_result:
            guard === 'nonexact-receipt'
              ? { status: 'already_handled', enforcement: true }
              : { status: guard },
        },
      },
    });
  if (guard === 'processing')
    await prisma.moderation_action_requests.update({
      where: { id: f.request.id },
      data: { status: 'processing' },
    });
  const marker = {
    phase: 'report_ban_phase',
    enforcement: 'report_ban_enforcement_id',
    'enforcement-operation': 'report_ban_enforcement_operation_id',
    confirmation: 'report_ban_confirmed_at',
  }[guard];
  if (marker)
    await prisma.moderation_action_requests.update({
      where: { id: f.request.id },
      data: {
        metadata: {
          ...(f.request.metadata as Record<string, never>),
          [marker]: marker === 'report_ban_phase' ? 'preparing' : 'existing-evidence',
        },
      },
    });
  if (guard === 'handled')
    await f.detections.patchMetadata(f.detection.id, { observed_action: { action: 'dismiss' } });
  if (guard === 'detection-owned')
    await f.detections.patchMetadata(f.detection.id, {
      report_ban_operation_id: 'other-operation',
    });
  if (guard === 'dismissed')
    await prisma.report_intakes.update({
      where: { id: f.report.id },
      data: { status: 'dismissed' },
    });
  if (guard === 'report-owned')
    await prisma.report_intakes.update({
      where: { id: f.report.id },
      data: { metadata: { report_ban_operation_id: 'other-operation' } },
    });
  if (guard === 'changed-report-target')
    await prisma.report_intakes.update({
      where: { id: f.report.id },
      data: { confirmed_target_user_id: 'reporter' },
    });
}

integration('report-ban stale worker recovery with real services and Postgres', () => {
  it.each(
    ['observed', 'case'].flatMap((path) =>
      [
        'stored-deleted',
        'stored-fallback-deleted',
        'unknown-config',
        'configured-deleted',
        'stored-valid-unconfigured',
        'stored-valid-changed',
        'stored-null',
        'stored-wrong-guild',
        'stored-wrong-type',
        'stored-permission',
        'stored-network',
        'no-channel',
      ].map((mode) => ({
        path,
        mode,
      }))
    )
  )('resolves existing notification provenance: $path $mode', async ({ path, mode }) => {
    const f = await fixture();
    const stored = mode.startsWith('stored') ? 'stored-channel' : null;
    if (path === 'observed')
      await f.detections.patchMetadata(f.detection.id, {
        observed_notification_message_id: 'notice',
        observed_notification_channel_id: stored,
      });
    else {
      const event = await f.createPendingCase();
      await f.cases.update(event.id, {
        notification_message_id: 'notice',
        notification_channel_id: stored,
      });
    }
    const fetchMessage = jest.fn().mockResolvedValue({
      embeds: [new EmbedBuilder().setTitle('Notice')],
      edit: jest.fn().mockResolvedValue(undefined),
    });
    const channel = {
      id: 'stored-channel',
      type: ChannelType.GuildText,
      guildId: 'guild',
      messages: { fetch: fetchMessage },
    };
    (f.client.channels.fetch as jest.Mock).mockImplementation(async () => {
      if (mode.endsWith('deleted')) throw { code: 10003 };
      if (mode === 'stored-null') return null;
      if (mode === 'stored-wrong-guild') return { ...channel, guildId: 'other-guild' };
      if (mode === 'stored-wrong-type') return { ...channel, type: ChannelType.DM };
      if (mode === 'stored-permission') throw { code: 50013 };
      if (mode === 'stored-network') throw new Error('channel lookup timeout');
      return channel;
    });
    const config = {
      getServerConfig: jest.fn().mockResolvedValue({
        settings: ['configured-deleted', 'stored-valid-changed'].includes(mode)
          ? { observed_detection_notification_channel_id: 'configured-channel' }
          : {},
      }),
      getAdminChannel: jest
        .fn()
        .mockResolvedValue(mode === 'stored-fallback-deleted' ? channel : undefined),
    };
    if (mode === 'unknown-config')
      config.getServerConfig.mockRejectedValue(new Error('config lookup failed'));
    const manager = new NotificationManager(f.client, config as never, f.detections);
    f.notifications.markObservedDetectionActionTaken.mockImplementation(
      manager.markObservedDetectionActionTaken.bind(manager)
    );
    f.notifications.logActionToMessage.mockImplementation(manager.logActionToMessage.bind(manager));
    f.notifications.updateNotificationButtons.mockImplementation(
      manager.updateNotificationButtons.bind(manager)
    );
    const result = await f.execute();
    if (mode.endsWith('deleted') || mode.startsWith('stored-valid'))
      expect(result).toEqual({ status: 'banned' });
    else {
      expect(result).toMatchObject({ status: 'banned_updates_pending' });
      expect((await f.requests.findById(f.request.id))?.metadata).toMatchObject({
        report_ban_phase: 'discord_confirmed',
      });
      (f.client.channels.fetch as jest.Mock).mockResolvedValue(channel);
      config.getAdminChannel.mockResolvedValue(channel as never);
      config.getServerConfig.mockResolvedValue({ settings: {} });
      expect(
        await f.security.reconcileReportBan((await f.requests.findById(f.request.id))!)
      ).toEqual({ status: 'banned' });
    }
    expect((await f.requests.findById(f.request.id))?.status).toBe('completed');
    expect((await f.reports.findById(f.report.id))?.status).toBe('actioned');
    expect(f.ban).toHaveBeenCalledTimes(1);
    expect(
      (await f.actionRepo.getActionHistory('target', 'guild')).filter(
        (action) => action.action_type === 'ban'
      )
    ).toHaveLength(1);
    if (stored) expect(config.getAdminChannel).not.toHaveBeenCalled();
    if (mode.endsWith('deleted')) expect(fetchMessage).not.toHaveBeenCalled();
  });

  it.each(
    ['bot', 'web'].flatMap((surface) =>
      [true, false].map((withReport) => ({ surface, withReport }))
    )
  )(
    'explicitly requeues an undone dismissal after its queued ban no-op: $surface report=$withReport',
    async ({ surface, withReport }) => {
      const f = await fixture(withReport);
      expect(
        await f.security.dismissObservedDetection(
          'guild',
          'target',
          f.detection.id,
          f.moderator,
          AdminActionType.DISMISS
        )
      ).toBe(true);
      await f.worker().processPendingRequests();
      const completed = (await f.requests.findById(f.request.id))!;
      expect(completed).toMatchObject({
        status: 'completed',
        result: { observed_ban_result: { status: 'already_handled' } },
      });
      expect(f.ban).not.toHaveBeenCalled();
      expect(
        await f.security.undoObservedDetectionAction('guild', 'target', f.detection.id, f.moderator)
      ).toBe(AdminActionType.DISMISS);
      expect((await f.reports.findById(f.report.id))?.status).toBe('submitted');
      const input: PersistenceInput = f.retryInput({
        actorId: 'new-moderator',
        reportIntakeId: withReport ? f.report.id : null,
        metadata: {
          reason: 'Fresh explicit decision',
          report_ban_attempt_token: 'untrusted-token',
          observed_ban_reviews: [],
        },
      });
      await new UserRepository(getPrismaClient()).getOrCreateUser('new-moderator');
      (f.guild.members.fetch as jest.Mock).mockImplementation(async (input) =>
        (typeof input === 'object' ? input.user : input) === 'target'
          ? f.member
          : {
              id: typeof input === 'object' ? input.user : input,
              permissions: { has: () => true, bitfield: 8n },
              roles: { cache: new Map() },
            }
      );
      (f.client.users.fetch as jest.Mock).mockImplementation(async (id) => ({ id }));
      await getPrismaClient().moderation_action_requests.update({
        where: { id: f.request.id },
        data: {
          requested_at: new Date(0),
          failed_at: new Date(0),
          last_error: 'Previous failure',
          metadata: {
            ...(completed.metadata as Record<string, never>),
            report_ban_retry_at: new Date(0).toISOString(),
            retained_context: 'Keep audit context',
            observed_ban_reviews: [{ reason: 'retained review' }],
          },
        },
      });
      const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
      try {
        const requeue = () =>
          surface === 'bot'
            ? f.requests.enqueue(input)
            : insertModerationActionRequestWithReceipt(pool, input);
        const [receipt] = await Promise.all([requeue(), requeue()]);
        expect(receipt.status).toBe('queued');
        const fresh = (await f.requests.findById(f.request.id))!;
        expect(getReportBanAttemptToken(fresh)).not.toBe(getReportBanAttemptToken(completed));
        expect(getReportBanAttemptToken(fresh)).not.toBe('untrusted-token');
        expect(fresh).toMatchObject({
          actor_id: 'new-moderator',
          actor_surface: 'web',
          failed_at: null,
          last_error: null,
          result: {},
          completed_at: null,
          started_at: null,
          attempts: 0,
          metadata: {
            reason: 'Fresh explicit decision',
            retained_context: 'Keep audit context',
            observed_ban_reviews: [{ reason: 'retained review' }],
          },
        });
        expect(fresh.requested_at!.getTime()).toBeGreaterThan(0);
        expect(fresh.metadata).not.toHaveProperty('report_ban_retry_at');
        await requeue();
        expect(getReportBanAttemptToken((await f.requests.findById(fresh.id))!)).toBe(
          getReportBanAttemptToken(fresh)
        );
        await f.requests.complete(
          fresh.id,
          { observed_ban_result: { status: 'banned' } },
          getReportBanAttemptToken(completed)
        );
        expect((await f.requests.findById(fresh.id))?.status).toBe('queued');
        await f.worker().processPendingRequests();
        expect(f.ban).toHaveBeenCalledTimes(1);
        expect((await f.requests.findById(fresh.id))?.result).toMatchObject({
          observed_ban_result: { status: 'banned' },
        });
        expect(
          (await f.actionRepo.getActionHistory('target', 'guild')).filter(
            (action) => action.action_type === 'ban'
          )
        ).toHaveLength(1);
      } finally {
        await pool.end();
      }
    }
  );

  it.each(
    ['bot', 'web'].flatMap((surface) =>
      [
        'banned',
        'banned_updates_pending',
        'ban_outcome_unknown',
        'nonexact-receipt',
        'processing',
        'phase',
        'enforcement',
        'enforcement-operation',
        'confirmation',
        'handled',
        'detection-owned',
        'dismissed',
        'report-owned',
        'changed-report-target',
        'changed-target',
        'changed-server',
        'changed-detection',
        'changed-report',
        'changed-action',
      ].map((guard) => ({ surface, guard }))
    )
  )('preserves a protected no-op retry: $surface $guard', async ({ surface, guard }) => {
    const f = await fixture();
    await f.requests.complete(
      f.request.id,
      { observed_ban_result: { status: 'already_handled' } },
      getReportBanAttemptToken(f.request)
    );
    let input: PersistenceInput = f.retryInput({
      metadata: { reason: 'Must not replace protected request' },
    });
    const prisma = getPrismaClient();
    await installRetryGuard(f, guard, prisma);
    if (guard === 'changed-target') input = { ...input, targetUserId: 'reporter' };
    if (guard === 'changed-server') {
      await new ServerRepository(prisma).getOrCreateServer('other-guild');
      input = { ...input, serverId: 'other-guild' };
    }
    if (guard === 'changed-detection')
      input = {
        ...input,
        detectionEventId: (
          await f.detections.create({
            server_id: 'guild',
            user_id: 'target',
            detection_type: DetectionType.USER_REPORT,
            confidence: 1,
            metadata: { reportIntakeId: f.report.id },
          })
        ).id,
      };
    if (guard === 'changed-report') input = { ...input, reportIntakeId: null };
    if (guard === 'changed-action')
      input = {
        ...input,
        actionType: ModerationActionRequestType.OPEN_CASE_FROM_OBSERVED_DETECTION,
      };
    const before = await f.requests.findById(f.request.id);
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    try {
      if (surface === 'bot') await f.requests.enqueue(input);
      else await insertModerationActionRequestWithReceipt(pool, input);
      expect(await f.requests.findById(f.request.id)).toEqual(before);
      expect(f.ban).not.toHaveBeenCalled();
    } finally {
      await pool.end();
    }
  });

  it.each(['bot', 'web'])(
    'stops a stale explicit retry when dismissal wins before the worker claim: %s',
    async (surface) => {
      const f = await fixture();
      const dismiss = () =>
        f.security.dismissObservedDetection(
          'guild',
          'target',
          f.detection.id,
          f.moderator,
          AdminActionType.DISMISS
        );
      expect(await dismiss()).toBe(true);
      await f.worker().processPendingRequests();
      expect(
        await f.security.undoObservedDetectionAction('guild', 'target', f.detection.id, f.moderator)
      ).toBe(AdminActionType.DISMISS);
      const input: PersistenceInput = f.retryInput();
      const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
      try {
        const queued =
          surface === 'bot'
            ? await f.requests.enqueue(input)
            : await insertModerationActionRequestWithReceipt(pool, input);
        expect(queued.status).toBe('queued');
        expect(await dismiss()).toBe(true);
        await f.worker().processPendingRequests();
        expect(f.ban).not.toHaveBeenCalled();
        expect((await f.requests.findById(f.request.id))?.result).toMatchObject({
          observed_ban_result: { status: 'already_handled' },
        });
        expect((await f.reports.findById(f.report.id))?.status).toBe('dismissed');
        expect(
          (await f.actionRepo.getActionHistory('target', 'guild')).filter(
            (action) => action.action_type === 'ban'
          )
        ).toHaveLength(0);
      } finally {
        await pool.end();
      }
    }
  );

  it.each(
    ['fetch', 'send', 'archive'].flatMap((boundary) =>
      ['deleted', 'permission', 'network'].map((failure) => ({ boundary, failure }))
    )
  )('handles a missing report thread at $boundary: $failure', async ({ boundary, failure }) => {
    const f = await fixture();
    await getPrismaClient().report_intakes.update({
      where: { id: f.report.id },
      data: { thread_id: 'report-thread' },
    });
    const thread = {
      isThread: () => true,
      archived: false,
      send: jest.fn().mockResolvedValue({ id: 'closeout' }),
      setArchived: jest.fn().mockResolvedValue(undefined),
    };
    (f.client.channels.fetch as jest.Mock).mockResolvedValue(thread);
    const error =
      failure === 'deleted'
        ? { code: 10003 }
        : failure === 'permission'
          ? { code: 50013 }
          : new Error('thread fetch timed out');
    if (boundary === 'fetch') (f.client.channels.fetch as jest.Mock).mockRejectedValue(error);
    else if (boundary === 'send') thread.send.mockRejectedValue(error);
    else thread.setArchived.mockRejectedValue(error);
    const result = await f.execute();
    if (failure === 'deleted') expect(result).toEqual({ status: 'banned' });
    else {
      expect(result).toMatchObject({ status: 'banned_updates_pending' });
      (f.client.channels.fetch as jest.Mock).mockResolvedValue(thread);
      thread.send.mockResolvedValue({ id: 'closeout' });
      thread.setArchived.mockResolvedValue(undefined);
      expect(
        await f.security.reconcileReportBan((await f.requests.findById(f.request.id))!)
      ).toEqual({ status: 'banned' });
    }
    expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(1);
    expect((await f.reports.findById(f.report.id))?.status).toBe('actioned');
    expect((await f.requests.findById(f.request.id))?.status).toBe('completed');
    expect(f.ban).toHaveBeenCalledTimes(1);
  });

  it.each(['revoked', 'departed', 'failure', 'allowed'])(
    'forces fresh queued ban actor permission: %s',
    async (state) => {
      const f = await fixture();
      (f.guild.members.fetch as jest.Mock).mockImplementation(async (input) => {
        const id = typeof input === 'object' ? input.user : input;
        if (id !== 'moderator') return f.member;
        if (typeof input === 'string' || !input.force) return { permissions: { has: () => true } };
        if (state === 'departed') throw { code: 10007 };
        if (state === 'failure') throw new Error('member fetch unavailable');
        return {
          id: 'moderator',
          permissions: { has: () => state === 'allowed', bitfield: state === 'allowed' ? 4n : 0n },
          roles: { cache: new Map() },
        };
      });
      await f.worker().processPendingRequests();
      expect(f.ban).toHaveBeenCalledTimes(state === 'allowed' ? 1 : 0);
      expect((await f.requests.findById(f.request.id))?.status).toBe(
        state === 'allowed' ? 'completed' : 'failed'
      );
      expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(
        state === 'allowed' ? 1 : 0
      );
    }
  );

  it('persists only message references after source context expires', async () => {
    const f = await fixture();
    const expiry = new Date(Date.now() + 60_000);
    await f.contexts.recordMessage({
      serverId: 'guild',
      userId: 'target',
      messageId: 'source-message',
      channelId: 'source-channel',
      contentPreview: 'ephemeral private preview',
      contentFeatures: { tokens: ['ephemeral-feature'] },
      createdAt: new Date(),
      expiresAt: expiry,
    });
    const transient = await f.evidence.capture({
      guildId: 'guild',
      userId: 'target',
      member: null,
    });
    expect(transient.recent_messages[0].content_preview).toBe('ephemeral private preview');
    expect(await f.execute()).toEqual({ status: 'banned' });
    await f.contexts.pruneExpired(new Date(expiry.getTime() + 1));
    expect(await f.contexts.findRecentByServerAndUser('guild', 'target')).toEqual([]);
    const stored = (await f.detections.findById(f.detection.id))!;
    const durable = JSON.stringify([
      stored,
      await f.requests.findById(f.request.id),
      await f.actionRepo.getActionHistory('target', 'guild'),
      await f.outcomeRepo.findByUserAndServer('target', 'guild'),
      await f.cases.findByUserAndServer('target', 'guild'),
      await f.reports.findById(f.report.id),
    ]);
    expect(durable).not.toContain('ephemeral private preview');
    expect(durable).not.toContain('ephemeral-feature');
    expect(stored.metadata).toMatchObject({
      moderation_evidence: {
        recent_messages: [
          expect.objectContaining({ message_id: 'source-message', channel_id: 'source-channel' }),
        ],
      },
    });
  });
});
