import { EventHandler } from '../../controllers/EventHandler';
import {
  PermissionFlagsBits,
  PermissionsBitField,
  type Message,
  type Client,
  type GuildMember,
} from 'discord.js';
import type { INotificationManager } from '../../services/NotificationManager';
import type {
  IUserModerationService,
  ICombinedBanLifecycleService,
} from '../../services/UserModerationService';
import { createAttentionActions, readAutomaticModerationResponse } from '@drasil/application';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaseAttentionState,
  VerificationStatus,
  ModerationQueueItemType,
} from '../../repositories/types';
import type { IConfigService } from '../../config/ConfigService';
import {
  fixture,
  response,
  suspiciousDetection,
  caseRoleFailure,
} from './automaticModerationAttentionTestHarness';

const suite = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

function attentionMember(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    id: 'attention-user',
    guild: { id: f.server.guild_id },
    user: { id: 'attention-user', username: 'synthetic' },
  } as GuildMember;
}

async function caseWithObservedMirror(status: VerificationStatus) {
  const f = await fixture();
  await f.service.upsertObservedAlertMirrorById(f.event.id);
  expect(await f.queue.findByObservedAlert(f.event.id)).not.toBeNull();
  const cases = new VerificationEventRepository(f.prisma);
  const owner = await cases.createFromDetection(
    f.event.id,
    f.server.guild_id,
    'attention-user',
    status,
    caseRoleFailure()
  );
  return { f, cases, owner };
}

suite('automatic moderation attention', () => {
  it.each(['null', 'throw'])(
    'staff watchlist delivery %s leaves one durable notify attention without enforcement',
    async (failure) => {
      const f = await fixture();
      await f.prisma.detection_events.delete({ where: { id: f.event.id } });
      const deliver =
        failure === 'null'
          ? jest.fn().mockResolvedValue(null)
          : jest.fn().mockRejectedValue(new Error('private provider error'));
      const notifications = {
        upsertObservedDetectionNotification: deliver,
      } as unknown as INotificationManager;
      const cases = new VerificationEventRepository(f.prisma);
      const enforce = jest.fn();
      const security = f.buildSecurity({
        notifications,
        cases,
        moderation: {
          applyCaseRole: enforce,
          kickUser: enforce,
        } as unknown as IUserModerationService & ICombinedBanLifecycleService,
      });
      const config = {
        initialize: jest.fn().mockResolvedValue(undefined),
        getCachedServerConfig: () => f.server,
        getServerConfig: async () => ({
          ...f.server,
          settings: { detection_response_mode: 'restrict' },
        }),
      } as unknown as IConfigService;
      type Dependencies = ConstructorParameters<typeof EventHandler>;
      const handler = new EventHandler(
        {} as Client,
        {} as Dependencies[1],
        notifications,
        config,
        security,
        {} as Dependencies[5],
        {} as Dependencies[6],
        {} as Dependencies[7],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        f.service,
        undefined,
        undefined,
        {
          findEnabled: async () => [
            {
              id: 'test-watchlist',
              label: 'Synthetic watched link',
              term: 'riskydomain.test',
              requiresLinkOrVideo: true,
            },
          ],
        } as unknown as Dependencies[18]
      );
      const member = {
        id: 'attention-user',
        guild: { id: f.server.guild_id },
        permissions: new PermissionsBitField(PermissionFlagsBits.KickMembers),
        user: { id: 'attention-user', username: 'synthetic', createdTimestamp: 0 },
      } as unknown as GuildMember;
      const message = {
        id: 'synthetic-message',
        author: { id: member.id, bot: false },
        guild: member.guild,
        member,
        system: false,
        content: 'riskydomain.test https://example.com/video',
        channelId: 'synthetic-channel',
        channel: { isThread: () => false },
        delete: jest.fn(),
      } as unknown as Message;
      await handler['handleMessage'](message);
      expect(deliver).toHaveBeenCalledTimes(1);
      const rows = await f.queue.listByServer(f.server.guild_id);
      expect(rows).toHaveLength(1);
      expect(readAutomaticModerationResponse(rows[0].metadata)).toMatchObject({
        action: 'notify',
        outcome: 'failed',
        attention: 'required',
        caseId: null,
        failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
      });
      expect(await f.prisma.verification_events.count()).toBe(0);
      expect(await f.prisma.detection_events.count()).toBe(1);
      expect(enforce).not.toHaveBeenCalled();
      expect(message.delete).not.toHaveBeenCalled();
      expect(JSON.stringify(rows)).not.toContain('private provider error');
    }
  );

  it.each([false, true])(
    'refreshes no-case delivery failure after acknowledgement during delivery (already known: %s)',
    async (alreadyKnown) => {
      const f = await fixture();
      const initial = {
        action: 'kick' as const,
        outcome: 'kicked' as const,
        attention: 'required' as const,
        caseId: null,
        updatedAt: new Date().toISOString(),
        failures: [{ step: 'persistence' as const, code: 'persistence_failed' as const }],
      };
      await f.detections.updateMetadata(f.event.id, {
        automatic_moderation_response: {
          ...initial,
          failures: [...initial.failures, ...(alreadyKnown ? response.failures : [])],
        },
      });
      let acknowledged:
        Awaited<ReturnType<typeof f.queue.acknowledgeAutomaticResponse>> | undefined;
      const deliver = jest.fn().mockImplementation(async () => {
        const item = (await f.queue.findByObservedAlert(f.event.id))!;
        acknowledged = await f.queue.acknowledgeAutomaticResponse({
          itemId: item.id,
          guildId: f.server.guild_id,
          actorId: 'staff',
          acknowledgedAt: new Date(),
        });
        return null;
      });
      const security = f.buildSecurity({
        notifications: {
          upsertObservedDetectionNotification: deliver,
        } as unknown as INotificationManager,
      });
      await security.recordAutomaticResponseFailure(
        {
          id: 'attention-user',
          guild: { id: f.server.guild_id },
          user: { username: 'synthetic' },
        } as GuildMember,
        suspiciousDetection(f.event.id),
        initial
      );
      const saved = readAutomaticModerationResponse(
        (await f.detections.findById(f.event.id))?.metadata
      );
      expect(saved).toMatchObject({
        action: 'kick',
        outcome: 'kicked',
        attention: alreadyKnown ? 'acknowledged' : 'required',
        failures: [...initial.failures, ...response.failures],
      });
      const rows = await f.queue.listByServer(f.server.guild_id);
      expect(rows).toHaveLength(1);
      expect(acknowledged).toBe('acknowledged');
      expect(readAutomaticModerationResponse(rows[0].metadata)).toEqual(saved);
      expect(deliver).toHaveBeenCalledTimes(1);
    }
  );

  it('persists one case mirror with no Discord destinations and never an observed failure duplicate', async () => {
    const { f, cases, owner } = await caseWithObservedMirror(VerificationStatus.PENDING);
    await f.detections.linkToVerificationEvent(f.event.id, owner.id);
    await f.detections.patchMetadata(f.event.id, {
      automatic_moderation_response: {
        action: 'restrict',
        outcome: 'case_opened',
        updatedAt: new Date().toISOString(),
        attention: 'required',
        caseId: owner.id,
        failures: [{ step: 'role', code: 'role_assignment_failed' }],
      },
    });
    const security = f.buildSecurity({ cases });
    const member = attentionMember(f);
    const detection = suspiciousDetection(f.event.id);
    await security.recordAutomaticResponseFailure(member, detection, {
      action: 'restrict',
      outcome: 'case_opened',
      updatedAt: new Date().toISOString(),
      attention: 'required',
      caseId: owner.id,
      failures: [{ step: 'role', code: 'role_assignment_failed' }],
    });
    await security.recordAutomaticResponseFailure(member, detection, {
      action: 'restrict',
      outcome: 'case_opened',
      updatedAt: new Date().toISOString(),
      attention: 'required',
      caseId: owner.id,
      failures: [{ step: 'role', code: 'role_assignment_failed' }],
    });
    const rows = await f.queue.listByCase(owner.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      item_type: ModerationQueueItemType.CASE_MIRROR,
      queue_message_id: null,
    });
    expect(await f.queue.findByObservedAlert(f.event.id)).toBeNull();
  });

  it.each([VerificationStatus.KICKED, VerificationStatus.PENDING])(
    'retains detection attention for a non-reviewable case (%s)',
    async (status) => {
      const { f, cases, owner } = await caseWithObservedMirror(status);
      if (status === VerificationStatus.PENDING)
        await f.prisma.verification_events.update({
          where: { id: owner.id },
          data: { attention_state: CaseAttentionState.PARKED },
        });
      await f.detections.linkToVerificationEvent(f.event.id, owner.id);
      await f.detections.patchMetadata(f.event.id, {
        automatic_moderation_response: {
          action: 'kick',
          outcome: 'kicked',
          updatedAt: new Date().toISOString(),
          attention: 'required',
          caseId: owner.id,
          failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
        },
      });
      const security = f.buildSecurity({ cases });
      const member = attentionMember(f);
      const detection = suspiciousDetection(f.event.id);
      await security.recordAutomaticResponseFailure(member, detection, {
        action: 'kick',
        outcome: 'kicked',
        updatedAt: new Date().toISOString(),
        attention: 'required',
        caseId: owner.id,
        failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
      });
      await security.recordAutomaticResponseFailure(member, detection, {
        action: 'kick',
        outcome: 'kicked',
        updatedAt: new Date().toISOString(),
        attention: 'required',
        caseId: owner.id,
        failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
      });
      expect(await f.queue.listByCase(owner.id)).toHaveLength(0);
      const item = await f.queue.findByObservedAlert(f.event.id);
      expect(item).not.toBeNull();
      expect(readAutomaticModerationResponse(item?.metadata)).toMatchObject({
        outcome: 'kicked',
        caseId: null,
      });
      await f.service.syncServerQueue(f.server.guild_id);
      expect((await f.queue.findByObservedAlert(f.event.id))?.id).toBe(item!.id);
      await f.queue.acknowledgeAutomaticResponse({
        itemId: item!.id,
        guildId: f.server.guild_id,
        actorId: 'moderator',
        acknowledgedAt: new Date(),
      });
      await f.service.syncServerQueue(f.server.guild_id);
      expect(
        readAutomaticModerationResponse((await f.queue.findByObservedAlert(f.event.id))?.metadata)
      ).toMatchObject({ outcome: 'kicked', attention: 'acknowledged' });
      expect((await f.detections.findById(f.event.id))?.latest_verification_event_id).toBe(
        owner.id
      );
    }
  );

  it('persists response attention without Discord delivery and retains unresolved attention through reconciliation', async () => {
    const f = await fixture();
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    const first = await f.queue.findByObservedAlert(f.event.id);
    expect(first).not.toBeNull();
    expect(first?.queue_message_id).toBeNull();
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    await f.service.syncServerQueue(f.server.guild_id);
    expect((await f.queue.listByObservedAlert(f.event.id)).map((item) => item.id)).toEqual([
      first!.id,
    ]);
    await f.detections.patchMetadata(f.event.id, {
      automatic_moderation_response: { ...response, attention: 'resolved' },
    });
    await f.service.syncServerQueue(f.server.guild_id);
    expect(await f.queue.findByObservedAlert(f.event.id)).toBeNull();
    expect((await f.detections.findById(f.event.id))?.metadata?.observed_action).toBe('kick');
  });

  it('acknowledgement keeps detection evidence out of queue metadata', async () => {
    const f = await fixture();
    await f.detections.patchMetadata(f.event.id, { detection_only: 'PRIVATE_EVIDENCE_SENTINEL' });
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    const item = (await f.queue.findByObservedAlert(f.event.id))!;
    await f.prisma.moderation_queue_items.update({
      where: { id: item.id },
      data: {
        metadata: { automatic_moderation_response: response, queue_only: 'queue-owned' },
      },
    });
    expect(
      await f.queue.acknowledgeAutomaticResponse({
        itemId: item.id,
        guildId: f.server.guild_id,
        actorId: 'moderator',
        acknowledgedAt: new Date(),
      })
    ).toBe('acknowledged');
    const queued = await f.queue.findByObservedAlert(f.event.id);
    expect(queued?.metadata).toEqual({
      automatic_moderation_response: { ...response, attention: 'acknowledged' },
      queue_only: 'queue-owned',
    });
    expect((await f.detections.findById(f.event.id))?.metadata).toMatchObject({
      detection_only: 'PRIVATE_EVIDENCE_SENTINEL',
      observed_action: 'kick',
      automatic_moderation_response: { ...response, attention: 'acknowledged' },
    });
  });

  it('acknowledgement preserves the action outcome and unresolved row', async () => {
    const f = await fixture();
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    const item = (await f.queue.findByObservedAlert(f.event.id))!;
    const input = {
      itemId: item.id,
      guildId: f.server.guild_id,
      actorId: 'moderator',
      acknowledgedAt: new Date(),
    };
    expect(await f.queue.acknowledgeAutomaticResponse({ ...input, guildId: 'foreign' })).toBe(
      'already_handled'
    );
    const actions = createAttentionActions({
      repository: f.queue,
      authority: {
        loadFresh: async (guildId, userId) => ({
          guildId,
          userId,
          present: true,
          owner: true,
          permissions: '0',
          roleIds: [],
        }),
      },
      messageDeleter: {
        deleteQueueMessage: async () => {
          throw new Error('must retain item');
        },
      },
    });
    expect(
      await actions.acknowledge(
        {
          guildId: f.server.guild_id,
          requestId: 'ack',
          source: 'discord_interaction',
          actor: { kind: 'user', userId: 'moderator' },
        },
        { itemId: item.id }
      )
    ).toMatchObject({ kind: 'outcome', outcome: { status: 'acknowledged' } });
    expect(await f.queue.acknowledgeAutomaticResponse(input)).toBe('already_handled');
    await f.service.syncServerQueue(f.server.guild_id);
    const event = await f.detections.findById(f.event.id);
    expect(readAutomaticModerationResponse(event?.metadata)).toEqual({
      ...response,
      attention: 'acknowledged',
    });
    expect(
      readAutomaticModerationResponse((await f.queue.findByObservedAlert(f.event.id))?.metadata)
    ).toEqual({ ...response, attention: 'acknowledged' });
  });

  it('two concurrent calls claim the same detection at most once', async () => {
    const f = await fixture();
    await f.detections.updateMetadata(f.event.id, {});
    const results = await Promise.all([
      f.detections.claimObservedAction(f.event.id, {
        observed_action: 'kick',
        observed_action_by: 'one',
      }),
      f.detections.claimObservedAction(f.event.id, {
        observed_action: 'kick',
        observed_action_by: 'two',
      }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('rejects malformed and case-owned snapshots while preserving ordinary eligibility', async () => {
    const f = await fixture();
    await f.detections.updateMetadata(f.event.id, {
      automatic_moderation_response: { ...response, outcome: 'notified' },
    });
    expect(
      await f.detections.findUnresolvedObservedNotificationsByServer(f.server.guild_id)
    ).toHaveLength(0);
    await f.detections.updateMetadata(f.event.id, {
      automatic_moderation_response: {
        ...response,
        caseId: '11111111-1111-4111-8111-111111111111',
      },
    });
    expect(
      await f.detections.findUnresolvedObservedNotificationsByServer(f.server.guild_id)
    ).toHaveLength(0);
    await f.detections.updateMetadata(f.event.id, {
      observed_notification_message_id: 'notification',
    });
    expect(
      await f.detections.findUnresolvedObservedNotificationsByServer(f.server.guild_id)
    ).toHaveLength(1);
  });
});
