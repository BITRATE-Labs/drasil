import { type Client } from 'discord.js';
import { readAutomaticModerationResponse } from '@drasil/application';
import { ServerRepository } from '../../repositories/ServerRepository';
import { ModerationQueueService } from '../../services/ModerationQueueService';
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
  caseRoleFailure,
  pendingAttentionCase,
} from './automaticModerationAttentionTestHarness';

const suite = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

function pauseEnumeration() {
  let enumerated!: () => void;
  let resume!: () => void;
  const captured = new Promise<void>((resolve) => {
    enumerated = resolve;
  });
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return { captured, paused, enumerated, resume };
}

suite('automatic moderation attention', () => {
  it('does not reverse acknowledgement when a captured required refresh resumes', async () => {
    const f = await fixture();
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    const stale = (await f.detections.findById(f.event.id))!;
    const item = (await f.queue.findByObservedAlert(f.event.id))!;
    await f.queue.acknowledgeAutomaticResponse({
      itemId: item.id,
      guildId: f.server.guild_id,
      actorId: 'staff',
      acknowledgedAt: new Date(),
    });
    await f.service.upsertObservedAlertMirror(stale);
    expect(
      readAutomaticModerationResponse((await f.detections.findById(f.event.id))?.metadata)
        ?.attention
    ).toBe('acknowledged');
    expect(
      readAutomaticModerationResponse((await f.queue.findByObservedAlert(f.event.id))?.metadata)
        ?.attention
    ).toBe('acknowledged');
  });

  it('does not recreate resolved attention when a captured required refresh resumes', async () => {
    const f = await fixture();
    const stale = (await f.detections.findById(f.event.id))!;
    await f.detections.patchMetadata(f.event.id, {
      automatic_moderation_response: { ...response, attention: 'resolved' },
    });
    await f.service.syncServerQueue(f.server.guild_id);
    await f.service.upsertObservedAlertMirror(stale);
    expect(await f.queue.findByObservedAlert(f.event.id)).toBeNull();
    expect(
      readAutomaticModerationResponse((await f.detections.findById(f.event.id))?.metadata)
        ?.attention
    ).toBe('resolved');
  });

  it('does not recreate newly case-owned attention when a captured required refresh resumes', async () => {
    const f = await fixture();
    const stale = (await f.detections.findById(f.event.id))!;
    await f.detections.patchMetadata(f.event.id, {
      automatic_moderation_response: {
        ...response,
        caseId: '11111111-1111-4111-8111-111111111111',
      },
    });
    await f.service.upsertObservedAlertMirror(stale);
    expect(await f.queue.findByObservedAlert(f.event.id)).toBeNull();
    expect(
      readAutomaticModerationResponse((await f.detections.findById(f.event.id))?.metadata)?.caseId
    ).toBe('11111111-1111-4111-8111-111111111111');
  });

  it.each(['resolved', 'case_owned'])(
    'immediately cleans an existing mirror when current response becomes %s',
    async (state) => {
      const f = await fixture();
      await f.service.upsertObservedAlertMirrorById(f.event.id);
      const item = (await f.queue.findByObservedAlert(f.event.id))!;
      await f.queue.updateDiscordMessage(item.id, 'saved-channel', 'saved-message');
      const cleanup = jest.spyOn(f.service, 'deleteQueueMessage').mockResolvedValue(true);
      await f.detections.patchMetadata(f.event.id, {
        automatic_moderation_response: {
          ...response,
          ...(state === 'resolved'
            ? { attention: 'resolved' }
            : { caseId: '11111111-1111-4111-8111-111111111111' }),
        },
      });
      await f.service.upsertObservedAlertMirrorById(f.event.id);
      expect(await f.queue.findById(item.id)).toBeNull();
      expect(cleanup).toHaveBeenCalledWith(
        expect.objectContaining({
          id: item.id,
          queue_channel_id: 'saved-channel',
          queue_message_id: 'saved-message',
        })
      );
    }
  );

  it('scheduled stale cleanup preserves case-owned failure attention created after case enumeration', async () => {
    const f = await fixture();
    await f.detections.updateMetadata(f.event.id, {});
    const cases = new VerificationEventRepository(f.prisma);
    const service = new ModerationQueueService(
      {} as Client,
      { getServerConfig: async () => f.server } as unknown as IConfigService,
      new ServerRepository(f.prisma),
      cases,
      f.detections,
      f.queue
    );
    const enumerate = cases.findReviewablePendingByServer.bind(cases);
    const { captured, paused, enumerated, resume } = pauseEnumeration();
    jest.spyOn(cases, 'findReviewablePendingByServer').mockImplementationOnce(async (serverId) => {
      const pending = await enumerate(serverId);
      enumerated();
      await paused;
      return pending;
    });
    const reconciliation = service.syncServerQueue(f.server.guild_id);
    await captured;
    let ownerId: string | undefined;
    try {
      const owner = await cases.createFromDetection(
        f.event.id,
        f.server.guild_id,
        'attention-user',
        VerificationStatus.PENDING,
        caseRoleFailure()
      );
      ownerId = owner.id;
      const failure = {
        action: 'restrict',
        outcome: 'case_opened',
        attention: 'required',
        caseId: owner.id,
        updatedAt: new Date().toISOString(),
        failures: [{ step: 'role', code: 'role_assignment_failed' }],
      };
      await f.detections.linkToVerificationEvent(f.event.id, owner.id);
      await f.detections.patchMetadata(f.event.id, { automatic_moderation_response: failure });
      const updated = await cases.patchMetadata(owner.id, {
        automatic_moderation_response: failure,
      });
      await service.upsertCaseMirror(updated!);
    } finally {
      resume();
    }
    await reconciliation;
    const rows = await f.queue.listByServer(f.server.guild_id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      item_type: ModerationQueueItemType.CASE_MIRROR,
      verification_event_id: ownerId,
    });
    expect(
      readAutomaticModerationResponse((await cases.findById(ownerId!))?.metadata)
    ).toMatchObject({ attention: 'required', caseId: ownerId });
  });

  it('scheduled case cleanup serializes parked-case renewal without deleting renewed attention', async () => {
    const f = await fixture();
    const { cases, owner } = await pendingAttentionCase(f, caseRoleFailure());
    await f.service.upsertCaseMirror(owner);
    const obsolete = (await f.queue.findByCase(owner.id))!;
    await cases.update(owner.id, { attention_state: CaseAttentionState.PARKED });
    let renewal: Promise<void> | undefined;
    const cleanup = jest.spyOn(f.service, 'deleteQueueMessage').mockImplementationOnce(async () => {
      renewal = cases
        .update(owner.id, { attention_state: CaseAttentionState.REVIEW_REQUIRED })
        .then(async (renewed) => f.service.upsertCaseMirror(renewed!));
      return true;
    });
    await f.service.syncServerQueue(f.server.guild_id);
    await renewal;
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(await f.queue.findById(obsolete.id)).toBeNull();
    const current = await f.queue.findByCase(owner.id);
    expect(current).not.toBeNull();
    expect(current?.id).not.toBe(obsolete.id);
    expect((await cases.findById(owner.id))?.attention_state).toBe('review_required');
  });

  it.each(['false', 'throw'])(
    'scheduled terminal-case cleanup retains its mirror when Discord cleanup returns %s',
    async (failure) => {
      const f = await fixture();
      const { cases, owner } = await pendingAttentionCase(f, {});
      await f.service.upsertCaseMirror(owner);
      const item = (await f.queue.findByCase(owner.id))!;
      await cases.update(owner.id, { status: VerificationStatus.KICKED });
      const cleanup = jest.spyOn(f.service, 'deleteQueueMessage');
      const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        if (failure === 'false') cleanup.mockResolvedValue(false);
        else cleanup.mockRejectedValue(new Error('cleanup unavailable'));
        await expect(f.service.syncServerQueue(f.server.guild_id)).resolves.toBeUndefined();
        expect((await f.queue.findByCase(owner.id))?.id).toBe(item.id);
        if (failure === 'throw')
          expect(warning).toHaveBeenCalledWith('Stale moderation queue cleanup incomplete', {
            queue_item_id: item.id,
            item_type: ModerationQueueItemType.CASE_MIRROR,
            error_kind: 'error',
          });
      } finally {
        warning.mockRestore();
        cleanup.mockRestore();
      }
    }
  );

  it('scheduled stale cleanup preserves attention created after source enumeration', async () => {
    const f = await fixture();
    await f.detections.updateMetadata(f.event.id, {});
    const enumerate = f.detections.findUnresolvedObservedNotificationsByServer.bind(f.detections);
    const { captured, paused, enumerated, resume } = pauseEnumeration();
    jest
      .spyOn(f.detections, 'findUnresolvedObservedNotificationsByServer')
      .mockImplementationOnce(async (serverId) => {
        const events = await enumerate(serverId);
        enumerated();
        await paused;
        return events;
      });
    const reconciliation = f.service.syncServerQueue(f.server.guild_id);
    await captured;
    try {
      await f.detections.patchMetadata(f.event.id, { automatic_moderation_response: response });
      await f.service.upsertObservedAlertMirrorById(f.event.id);
    } finally {
      resume();
    }
    await reconciliation;
    const rows = await f.queue.listByServer(f.server.guild_id);
    expect(rows).toHaveLength(1);
    expect(readAutomaticModerationResponse(rows[0].metadata)).toEqual(response);
  });

  it('stale cleanup cannot delete newer required attention', async () => {
    const f = await fixture();
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    const obsolete = (await f.queue.findByObservedAlert(f.event.id))!;
    await f.detections.patchMetadata(f.event.id, {
      automatic_moderation_response: { ...response, attention: 'resolved' },
    });
    let renewal: Promise<void> | undefined;
    const cleanup = jest.spyOn(f.service, 'deleteQueueMessage').mockImplementationOnce(async () => {
      renewal = f.detections
        .patchMetadata(f.event.id, { automatic_moderation_response: response })
        .then(async () => f.service.upsertObservedAlertMirrorById(f.event.id));
      return true;
    });
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    await renewal;
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(await f.queue.findById(obsolete.id)).toBeNull();
    const current = await f.queue.findByObservedAlert(f.event.id);
    expect(current?.id).not.toBe(obsolete.id);
    expect(readAutomaticModerationResponse(current?.metadata)?.attention).toBe('required');
  });

  it('retains an obsolete mirror when Discord cleanup fails', async () => {
    const f = await fixture();
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    const item = (await f.queue.findByObservedAlert(f.event.id))!;
    await f.detections.patchMetadata(f.event.id, {
      automatic_moderation_response: { ...response, attention: 'resolved' },
    });
    jest.spyOn(f.service, 'deleteQueueMessage').mockResolvedValue(false);
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    expect((await f.queue.findByObservedAlert(f.event.id))?.id).toBe(item.id);
    expect(
      readAutomaticModerationResponse((await f.detections.findById(f.event.id))?.metadata)
        ?.attention
    ).toBe('resolved');
  });

  it('propagates cleanup exceptions and rolls back without losing the mirror', async () => {
    const f = await fixture();
    await f.service.upsertObservedAlertMirrorById(f.event.id);
    const item = (await f.queue.findByObservedAlert(f.event.id))!;
    await f.detections.patchMetadata(f.event.id, {
      automatic_moderation_response: { ...response, attention: 'resolved' },
    });
    jest.spyOn(f.service, 'deleteQueueMessage').mockRejectedValue(new Error('cleanup failed'));
    await expect(f.service.upsertObservedAlertMirrorById(f.event.id)).rejects.toThrow(
      'cleanup failed'
    );
    expect((await f.queue.findByObservedAlert(f.event.id))?.id).toBe(item.id);
  });
});
