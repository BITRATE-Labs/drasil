import { type GuildMember } from 'discord.js';

import type { INotificationManager } from '../../services/NotificationManager';

import type { IThreadManager } from '../../services/ThreadManager';
import type {
  IUserModerationService,
  ICombinedBanLifecycleService,
} from '../../services/UserModerationService';
import { readAutomaticModerationResponse } from '@drasil/application';

import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { AdminActionType } from '../../repositories/types';
import {
  fixture,
  response,
  suspiciousDetection,
  pendingAttentionCase,
} from './automaticModerationAttentionTestHarness';

const suite = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

suite('automatic moderation attention', () => {
  it.each(['identical', 'new_failure', 'new_followup'] as const)(
    'failure recording racing Close preserves completion unless facts change (%s)',
    async (change) => {
      const f = await fixture();
      const cases = new VerificationEventRepository(f.prisma);
      const security = f.buildSecurity({
        notifications: {
          upsertObservedDetectionNotification: jest.fn().mockResolvedValue(null),
        } as unknown as INotificationManager,
        cases,
      });
      let loaded!: () => void;
      let resume!: () => void;
      const captured = new Promise<void>((resolve) => {
        loaded = resolve;
      });
      const paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      jest.spyOn(cases, 'findActiveByUserAndServer').mockImplementationOnce(async () => {
        loaded();
        await paused;
        return null;
      });
      const incoming = readAutomaticModerationResponse(f.event.metadata)!;
      const recording = security.recordAutomaticResponseFailure(
        {
          id: 'attention-user',
          guild: { id: f.server.guild_id },
          user: { id: 'attention-user', username: 'synthetic', createdTimestamp: 0 },
        } as GuildMember,
        suspiciousDetection(f.event.id),
        change === 'identical'
          ? incoming
          : change === 'new_followup'
            ? {
                action: 'notify',
                outcome: 'failed',
                attention: 'required',
                caseId: null,
                updatedAt: new Date().toISOString(),
                failures: [{ step: 'persistence', code: 'persistence_failed' }],
              }
            : {
                ...incoming,
                failures: [
                  ...incoming.failures,
                  { step: 'persistence', code: 'persistence_failed' },
                ],
              }
      );
      await captured;
      try {
        expect(
          await security.dismissObservedDetection(
            f.server.guild_id,
            'attention-user',
            f.event.id,
            { id: 'moderator' } as import('discord.js').User,
            AdminActionType.DISMISS
          )
        ).toBe(true);
      } finally {
        resume();
      }
      await recording;
      expect(
        readAutomaticModerationResponse((await f.detections.findById(f.event.id))?.metadata)
          ?.attention
      ).toBe(change === 'identical' ? 'resolved' : 'required');
    }
  );

  it.each(['outcome', 'failure', 'unrelated'] as const)(
    'case repair preserves concurrent %s state',
    async (change) => {
      const f = await fixture();
      const { cases, owner } = await pendingAttentionCase(f, {});
      const oldResponse = {
        action: 'kick',
        outcome: 'unknown',
        attention: 'required',
        caseId: owner.id,
        updatedAt: '2026-11-11T00:00:00.000Z',
        failures: [
          { step: 'thread', code: 'thread_creation_failed' },
          { step: 'kick', code: 'kick_outcome_unknown' },
        ],
      };
      await cases.patchMetadata(owner.id, {
        automatic_moderation_response: oldResponse,
        action_failures: [
          { action: 'thread', message: 'thread_creation_failed', at: oldResponse.updatedAt },
        ],
      });
      const security = f.buildSecurity({
        notifications: { updateNotificationButtons: jest.fn() } as unknown as INotificationManager,
        cases: cases,
        threads: {
          repairVerificationThread: jest.fn().mockResolvedValue({
            threadId: 'thread',
            threadCreated: false,
            userAdded: true,
            promptSent: true,
            promptAlreadyPresent: false,
          }),
        } as unknown as IThreadManager,
        moderation: {
          applyCaseRole: jest.fn().mockResolvedValue(true),
        } as unknown as IUserModerationService & ICombinedBanLifecycleService,
        withQueue: false,
      });
      const patch = cases.patchMetadata.bind(cases);
      let loaded!: () => void;
      let resume!: () => void;
      const captured = new Promise<void>((resolve) => {
        loaded = resolve;
      });
      const paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      jest.spyOn(cases, 'patchMetadata').mockImplementationOnce(async (...args) => {
        loaded();
        await paused;
        return patch(...args);
      });
      const repairing = security.repairActiveCase({
        id: 'attention-user',
        guild: { id: f.server.guild_id },
        user: { id: 'attention-user', username: 'synthetic', tag: 'synthetic' },
      } as GuildMember);
      await captured;
      const newer = {
        ...oldResponse,
        outcome: change === 'outcome' ? 'kicked' : oldResponse.outcome,
        failures:
          change === 'outcome'
            ? [{ step: 'persistence', code: 'persistence_failed' }]
            : oldResponse.failures,
        updatedAt: change === 'outcome' ? new Date().toISOString() : oldResponse.updatedAt,
      };
      try {
        await patch(owner.id, {
          automatic_moderation_response: newer,
          action_failures:
            change === 'failure'
              ? [{ action: 'persistence', message: 'persistence_failed', at: newer.updatedAt }]
              : [
                  {
                    action: 'thread',
                    message: 'thread_creation_failed',
                    at: oldResponse.updatedAt,
                  },
                ],
          captcha_operation: 'new-token',
        });
      } finally {
        resume();
      }
      await repairing;
      const current = (await cases.findById(owner.id))?.metadata;
      if (change === 'unrelated')
        expect(current).toMatchObject({
          automatic_moderation_response: {
            outcome: 'unknown',
            failures: [{ step: 'kick', code: 'kick_outcome_unknown' }],
          },
          action_failures: [],
          captcha_operation: 'new-token',
        });
      else
        expect(current).toMatchObject({
          automatic_moderation_response: newer,
          action_failures:
            change === 'failure'
              ? [{ action: 'persistence', message: 'persistence_failed', at: newer.updatedAt }]
              : [
                  {
                    action: 'thread',
                    message: 'thread_creation_failed',
                    at: oldResponse.updatedAt,
                  },
                ],
          captcha_operation: 'new-token',
        });
    }
  );

  it.each(['pending', 'failed', 'unknown', 'kicked'] as const)(
    'closes %s response through the real service without member access and never resurrects it',
    async (outcome) => {
      const f = await fixture();
      await f.detections.patchMetadata(f.event.id, {
        automatic_moderation_response: { ...response, outcome },
      });
      await f.service.upsertObservedAlertMirrorById(f.event.id);
      const security = f.buildSecurity();
      expect(
        await security.dismissObservedDetection(
          f.server.guild_id,
          'attention-user',
          f.event.id,
          { id: 'moderator' } as import('discord.js').User,
          AdminActionType.DISMISS
        )
      ).toBe(true);
      await f.service.syncServerQueue(f.server.guild_id);
      const saved = await f.detections.findById(f.event.id);
      expect(saved?.metadata).toMatchObject({
        observed_action: 'kick',
        automatic_response_resolved_by: 'moderator',
        automatic_moderation_response: {
          outcome,
          failures: response.failures,
          attention: 'resolved',
        },
      });
      expect(await f.queue.findByObservedAlert(f.event.id)).toBeNull();
      await f.service.upsertObservedAlertMirror(f.event);
      expect(await f.queue.findByObservedAlert(f.event.id)).toBeNull();
    }
  );

  it('durable close survives Discord cleanup failure, and a later changed outcome renews attention', async () => {
    const f = await fixture();
    await f.detections.patchMetadata(f.event.id, {
      automatic_moderation_response: { ...response, outcome: 'pending', failures: [] },
    });
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    const cleanup = jest
      .spyOn(f.service, 'deleteQueueMessage')
      .mockRejectedValue(new Error('Discord unavailable'));
    const security = f.buildSecurity({
      notifications: {
        upsertObservedDetectionNotification: jest.fn().mockResolvedValue(null),
      } as unknown as INotificationManager,
    });
    expect(
      await security.dismissObservedDetection(
        f.server.guild_id,
        'attention-user',
        f.event.id,
        { id: 'moderator' } as import('discord.js').User,
        AdminActionType.DISMISS
      )
    ).toBe(true);
    expect(
      readAutomaticModerationResponse((await f.detections.findById(f.event.id))?.metadata)
        ?.attention
    ).toBe('resolved');
    expect(await f.queue.findByObservedAlert(f.event.id)).not.toBeNull();
    cleanup.mockRestore();
    await security.recordAutomaticResponseFailure(
      {
        id: 'attention-user',
        guild: { id: f.server.guild_id },
        user: { id: 'attention-user', username: 'synthetic', createdTimestamp: 0 },
      } as GuildMember,
      suspiciousDetection(f.event.id),
      {
        action: 'kick',
        outcome: 'unknown',
        attention: 'required',
        caseId: null,
        updatedAt: new Date().toISOString(),
        failures: [{ step: 'kick', code: 'kick_outcome_unknown' }],
      }
    );
    expect(
      readAutomaticModerationResponse((await f.detections.findById(f.event.id))?.metadata)
    ).toMatchObject({ outcome: 'unknown', attention: 'required' });
    expect(await f.queue.findByObservedAlert(f.event.id)).not.toBeNull();
  });

  it.each(['notify', 'restrict'] as const)(
    'closing %s attention is idempotent and cannot close a transferred case',
    async (action) => {
      const f = await fixture();
      const original = { ...response, action, outcome: 'failed' };
      await f.detections.updateMetadata(f.event.id, { automatic_moderation_response: original });
      const security = f.buildSecurity({ withQueue: false });
      const moderator = { id: 'moderator' } as import('discord.js').User;
      expect(
        await security.dismissObservedDetection(
          f.server.guild_id,
          'attention-user',
          f.event.id,
          moderator,
          AdminActionType.DISMISS
        )
      ).toBe(true);
      const saved = await f.detections.findById(f.event.id);
      expect(
        await security.dismissObservedDetection(
          f.server.guild_id,
          'attention-user',
          f.event.id,
          moderator,
          AdminActionType.DISMISS
        )
      ).toBe(false);
      expect((await f.detections.findById(f.event.id))?.metadata).toEqual(saved?.metadata);
      expect(
        await f.detections.claimObservedAction(f.event.id, {
          observed_action: 'kick',
          observed_action_by: 'stale-moderator',
        })
      ).toBeNull();
      await f.detections.patchMetadata(f.event.id, {
        automatic_moderation_response: {
          ...original,
          caseId: '32fb6a35-e54e-48d7-879d-a67e5e96bd92',
        },
      });
      expect(
        await security.dismissObservedDetection(
          f.server.guild_id,
          'attention-user',
          f.event.id,
          moderator,
          AdminActionType.DISMISS
        )
      ).toBe(false);
    }
  );

  it('a stale close cleanup preserves failure attention renewed after completion committed', async () => {
    const f = await fixture();
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    let committed!: () => void;
    let resume!: () => void;
    const saved = new Promise<void>((resolve) => {
      committed = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const complete = f.detections.completeAutomaticResponseAttention.bind(f.detections);
    jest
      .spyOn(f.detections, 'completeAutomaticResponseAttention')
      .mockImplementationOnce(async (input) => {
        const result = await complete(input);
        committed();
        await paused;
        return result;
      });
    const security = f.buildSecurity();
    const closing = security.dismissObservedDetection(
      f.server.guild_id,
      'attention-user',
      f.event.id,
      { id: 'moderator' } as import('discord.js').User,
      AdminActionType.DISMISS
    );
    await saved;
    try {
      await f.detections.patchMetadata(f.event.id, {
        automatic_moderation_response: {
          ...response,
          failures: [{ step: 'persistence', code: 'persistence_failed' }],
          updatedAt: new Date().toISOString(),
        },
      });
      await f.service.upsertObservedAlertMirrorById(f.event.id);
    } finally {
      resume();
    }
    expect(await closing).toBe(true);
    const current = await f.queue.findByObservedAlert(f.event.id);
    expect(readAutomaticModerationResponse(current?.metadata)).toMatchObject({
      attention: 'required',
      failures: [{ step: 'persistence', code: 'persistence_failed' }],
    });
  });

  it('completion CAS tolerates acknowledgement but rejects changed failure, guild, user, outcome and owner', async () => {
    const f = await fixture();
    const original = readAutomaticModerationResponse(f.event.metadata)!;
    const input = {
      detectionEventId: f.event.id,
      serverId: f.server.guild_id,
      userId: 'attention-user',
      expectedResponse: original,
      actorId: 'moderator',
      completedAt: new Date(),
    };
    for (const change of [
      { outcome: 'unknown' },
      { caseId: '32fb6a35-e54e-48d7-879d-a67e5e96bd92' },
      { failures: [{ step: 'persistence', code: 'persistence_failed' }] },
    ]) {
      await f.detections.patchMetadata(f.event.id, {
        automatic_moderation_response: { ...response, ...change },
      });
      expect(await f.detections.completeAutomaticResponseAttention(input)).toBeNull();
    }
    await f.detections.patchMetadata(f.event.id, {
      automatic_moderation_response: { ...response, attention: 'acknowledged' },
    });
    expect(
      await f.detections.completeAutomaticResponseAttention({ ...input, serverId: 'other' })
    ).toBeNull();
    expect(
      await f.detections.completeAutomaticResponseAttention({ ...input, userId: 'other' })
    ).toBeNull();
    expect(await f.detections.completeAutomaticResponseAttention(input)).not.toBeNull();
    expect(await f.detections.completeAutomaticResponseAttention(input)).toBeNull();
  });

  it('acknowledgement racing completion cannot reopen the response', async () => {
    const f = await fixture();
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    const queue = (await f.queue.findByObservedAlert(f.event.id))!;
    await Promise.all([
      f.queue.acknowledgeAutomaticResponse({
        itemId: queue.id,
        guildId: f.server.guild_id,
        actorId: 'reader',
        acknowledgedAt: new Date(),
      }),
      f.detections.completeAutomaticResponseAttention({
        detectionEventId: f.event.id,
        serverId: f.server.guild_id,
        userId: 'attention-user',
        expectedResponse: readAutomaticModerationResponse(f.event.metadata)!,
        actorId: 'closer',
        completedAt: new Date(),
      }),
    ]);
    expect(
      readAutomaticModerationResponse((await f.detections.findById(f.event.id))?.metadata)
        ?.attention
    ).toBe('resolved');
    await f.service.syncServerQueue(f.server.guild_id);
    expect(await f.queue.findByObservedAlert(f.event.id)).toBeNull();
  });
});
