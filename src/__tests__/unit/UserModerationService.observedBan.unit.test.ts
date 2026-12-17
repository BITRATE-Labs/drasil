import { Guild, User } from 'discord.js';
import { AdminActionType, CaseContainmentStatus, DetectionType } from '../../repositories/types';
import type { IModerationQueueService } from '../../services/ModerationQueueService';
import { buildMember, setupUserModeration } from './userModerationServiceTestHarness';

describe('UserModerationService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    createDetection,
    observedBanFixture,
    registerSubject,
    createDetectedCase,
  } = setupUserModeration();

  async function requireAutomaticAttention(detectionId: string) {
    const { detectionEventsRepository } = getContext();
    await detectionEventsRepository.patchMetadata(detectionId, {
      automatic_moderation_response: {
        action: 'notify',
        outcome: 'notified',
        attention: 'required',
        caseId: null,
        updatedAt: '2026-11-11T00:00:00.000Z',
        failures: [],
      },
    });
  }

  it('marks a no-case observed alert handled after a direct Drasil ban', async () => {
    const { detectionEventsRepository, notificationManager, verificationEventRepository } =
      getContext();

    const guildId = 'guild-observed-direct-ban';
    const userId = 'user-observed-direct-ban';
    const moderator = { id: 'moderator-direct-ban' } as User;
    await registerSubject(guildId, userId);
    const detection = await createDetection(guildId, userId);
    await detectionEventsRepository.patchMetadata(detection.id, {
      observed_notification_message_id: 'observed-message',
      observed_notification_channel_id: 'observed-channel',
    });

    await expect(
      buildService().banUser(buildMember(guildId, userId), 'Moderator decision', moderator)
    ).resolves.toBe(true);

    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledWith(
      detection.id,
      'banned this user',
      moderator,
      AdminActionType.BAN
    );
    expect(await verificationEventRepository.findByUserAndServer(userId, guildId)).toHaveLength(0);
  });

  it('reconciles a no-case alert after a confirmed ban by ID', async () => {
    const { notificationManager, detectionEventsRepository } = getContext();

    const f = await observedBanFixture();
    await expect(f.run()).resolves.toBe(true);
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledWith(
      f.detection.id,
      'banned this user',
      f.moderator,
      AdminActionType.BAN
    );
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).toMatchObject({
      observed_action: AdminActionType.BAN,
      observed_action_by: f.moderator.id,
    });
  });

  it('resolves automatic attention and removes its live queue mirror after a ban', async () => {
    const { detectionEventsRepository } = getContext();

    const f = await observedBanFixture();
    await requireAutomaticAttention(f.detection.id);
    const queue = { deleteObservedAlertMirror: jest.fn().mockResolvedValue(undefined) };
    const service = buildService({
      moderationQueueService: queue as unknown as IModerationQueueService,
    });
    await service.banUserById(f.guild as unknown as Guild, f.userId, 'Reason', f.moderator);
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).toMatchObject({
      automatic_moderation_response: { attention: 'resolved' },
    });
    expect(queue.deleteObservedAlertMirror).toHaveBeenCalledWith(f.detection.id);
  });

  it('keeps completed ban evidence when queue deletion fails and retries cleanup on sync', async () => {
    const { detectionEventsRepository, notificationManager } = getContext();

    const f = await observedBanFixture();
    await requireAutomaticAttention(f.detection.id);
    const queue = {
      deleteObservedAlertMirror: jest
        .fn()
        .mockRejectedValueOnce(new Error('Missing permissions'))
        .mockResolvedValue(undefined),
    };
    const service = buildService({
      moderationQueueService: queue as unknown as IModerationQueueService,
    });
    await service.banUserById(f.guild as unknown as Guild, f.userId, 'Reason', f.moderator);
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).toMatchObject({
      observed_action: AdminActionType.BAN,
    });
    f.guild.bans.fetch.mockResolvedValueOnce({ user: f.target });
    await service.syncAlreadyBannedUser(f.guild as unknown as Guild, f.userId, f.moderator);
    f.guild.bans.fetch.mockResolvedValueOnce({ user: f.target });
    await service.syncAlreadyBannedUser(f.guild as unknown as Guild, f.userId, f.moderator);
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledTimes(2);
    expect(queue.deleteObservedAlertMirror).toHaveBeenCalledTimes(2);
    expect(f.guild.bans.create).toHaveBeenCalledTimes(1);
  });

  it('keeps the ban marker and retries attention completion after a conflicting update', async () => {
    const { detectionEventsRepository } = getContext();

    const f = await observedBanFixture();
    await requireAutomaticAttention(f.detection.id);
    jest
      .spyOn(detectionEventsRepository, 'completeAutomaticResponseAttention')
      .mockResolvedValueOnce(null);
    await f.run();
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).toMatchObject({
      observed_action: AdminActionType.BAN,
      automatic_moderation_response: { attention: 'required' },
    });
    f.guild.bans.fetch.mockResolvedValueOnce({ user: f.target });
    await f.service.syncAlreadyBannedUser(f.guild as unknown as Guild, f.userId, f.moderator);
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).toMatchObject({
      observed_action: AdminActionType.BAN,
      automatic_moderation_response: { attention: 'resolved' },
    });
  });

  it('attributes existing-ban sync as confirmation rather than a new ban', async () => {
    const { notificationManager } = getContext();

    const f = await observedBanFixture();
    const syncingModerator = { id: 'syncing-moderator' } as User;
    f.guild.bans.fetch.mockResolvedValueOnce({ user: f.target });
    await f.service.syncAlreadyBannedUser(f.guild as unknown as Guild, f.userId, syncingModerator);
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledWith(
      f.detection.id,
      'confirmed this user is banned',
      syncingModerator,
      AdminActionType.BAN
    );
    expect(f.guild.bans.create).not.toHaveBeenCalled();
  });

  it('validates quarantine state before updating alerts during existing-ban sync', async () => {
    const { verificationEventRepository, notificationManager } = getContext();

    const f = await observedBanFixture();
    const verification = await createPendingCase(f.guild.id, f.userId);
    await verificationEventRepository.update(verification.id, {
      containment_status: CaseContainmentStatus.IN_PROGRESS,
    });
    f.guild.bans.fetch.mockResolvedValueOnce({ user: f.target });
    await expect(
      f.service.syncAlreadyBannedUser(f.guild as unknown as Guild, f.userId, f.moderator)
    ).rejects.toThrow('Account quarantine is currently in progress');
    expect(notificationManager.markObservedDetectionActionTaken).not.toHaveBeenCalled();
  });

  it('edits a shared alert once but completes every unclaimed detection', async () => {
    const { detectionEventsRepository, notificationManager } = getContext();

    const f = await observedBanFixture();
    const sibling = await createDetection(f.guild.id, f.userId);
    await detectionEventsRepository.patchMetadata(sibling.id, {
      observed_notification_message_id: 'observed-message',
    });
    await f.run();
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledTimes(1);
    expect((await detectionEventsRepository.findById(sibling.id))?.metadata).toMatchObject({
      observed_action: AdminActionType.BAN,
    });
  });

  it('preserves a shared message already owned by a dismissed detection', async () => {
    const { detectionEventsRepository, notificationManager } = getContext();

    const f = await observedBanFixture();
    await requireAutomaticAttention(f.detection.id);
    const sibling = await createDetection(f.guild.id, f.userId);
    await detectionEventsRepository.patchMetadata(sibling.id, {
      observed_notification_message_id: 'observed-message',
    });
    await detectionEventsRepository.claimObservedAction(sibling.id, {
      observed_action: AdminActionType.DISMISS,
    });
    const queue = { deleteObservedAlertMirror: jest.fn().mockResolvedValue(undefined) };
    const service = buildService({
      moderationQueueService: queue as unknown as IModerationQueueService,
    });
    await service.banUserById(f.guild as unknown as Guild, f.userId, 'Reason', f.moderator);
    expect(notificationManager.markObservedDetectionActionTaken).not.toHaveBeenCalled();
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).toMatchObject({
      observed_action: AdminActionType.BAN,
      observed_ban_reconciliation_pending: false,
      automatic_moderation_response: { attention: 'resolved' },
    });
    expect(queue.deleteObservedAlertMirror).toHaveBeenCalledWith(f.detection.id);
    expect((await detectionEventsRepository.findById(sibling.id))?.metadata).toMatchObject({
      observed_action: AdminActionType.DISMISS,
    });
  });

  it('does not handle an observed alert when the Discord ban fails', async () => {
    const { notificationManager, detectionEventsRepository } = getContext();

    const f = await observedBanFixture();
    f.guild.bans.create.mockRejectedValueOnce(new Error('Missing permissions'));
    await expect(f.run()).rejects.toThrow('Missing permissions');
    expect(notificationManager.markObservedDetectionActionTaken).not.toHaveBeenCalled();
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).not.toHaveProperty(
      'observed_action'
    );
  });

  it('preserves a successful ban and lets existing-ban sync retry a failed alert edit', async () => {
    const { notificationManager, detectionEventsRepository } = getContext();

    const f = await observedBanFixture();
    notificationManager.markObservedDetectionActionTaken.mockResolvedValueOnce(false);
    await expect(f.run()).resolves.toBe(true);
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).not.toHaveProperty(
      'observed_action'
    );
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).not.toHaveProperty(
      'observed_ban_reconciliation_pending'
    );
    f.guild.bans.fetch.mockResolvedValueOnce({ user: f.target });
    await expect(
      f.service.syncAlreadyBannedUser(f.guild as unknown as Guild, f.userId, f.moderator)
    ).resolves.toBe(0);
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledTimes(2);
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).toMatchObject({
      observed_action: AdminActionType.BAN,
    });
    expect(f.guild.bans.create).toHaveBeenCalledTimes(1);
  });

  it('reconciles each pending alert while leaving linked report ownership intact', async () => {
    const { detectionEventsRepository, notificationManager } = getContext();

    const f = await observedBanFixture();
    const second = await createDetection(f.guild.id, f.userId);
    await detectionEventsRepository.patchMetadata(second.id, {
      observed_notification_message_id: 'second-message',
    });
    const report = await detectionEventsRepository.create({
      server_id: f.guild.id,
      user_id: f.userId,
      detection_type: DetectionType.USER_REPORT,
      confidence: 0.8,
      metadata: { observed_notification_message_id: 'report-message' },
    });
    notificationManager.markObservedDetectionActionTaken.mockImplementation(
      async (detectionId) => detectionId !== f.detection.id
    );
    await f.run();
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledTimes(2);
    expect((await detectionEventsRepository.findById(second.id))?.metadata).toMatchObject({
      observed_action: AdminActionType.BAN,
    });
    expect((await detectionEventsRepository.findById(report.id))?.metadata).not.toHaveProperty(
      'observed_action'
    );
  });

  it('leaves claimed alerts and other-server alerts untouched', async () => {
    const { detectionEventsRepository, serverRepository, notificationManager } = getContext();

    const f = await observedBanFixture();
    await detectionEventsRepository.claimObservedAction(f.detection.id, {
      observed_action: AdminActionType.OPEN_CASE,
      observed_action_by: 'another-moderator',
    });
    await serverRepository.getOrCreateServer('other-guild');
    const other = await createDetection('other-guild', f.userId);
    await detectionEventsRepository.patchMetadata(other.id, {
      observed_notification_message_id: 'other-message',
    });
    await f.run();
    expect(notificationManager.markObservedDetectionActionTaken).not.toHaveBeenCalled();
    expect((await detectionEventsRepository.findById(f.detection.id))?.metadata).toMatchObject({
      observed_action: AdminActionType.OPEN_CASE,
    });
    expect((await detectionEventsRepository.findById(other.id))?.metadata).not.toHaveProperty(
      'observed_action'
    );
  });

  it('returns success when post-ban notification updates fail', async () => {
    const { notificationManager } = getContext();

    const guildId = 'guild-ban-post-update-fails';
    const userId = 'user-ban-post-update-fails';
    const moderator = { id: 'mod-ban' } as User;
    const member = buildMember(guildId, userId);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await registerSubject(guildId, userId);

    await createDetectedCase(guildId, userId);
    notificationManager.logActionToMessage.mockResolvedValueOnce(false);

    const service = buildService();

    await expect(service.banUser(member, 'banned in test', moderator)).resolves.toBe(true);

    expect(member.ban).toHaveBeenCalledWith({ reason: 'banned in test' });
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('Ban succeeded for test-user#0001, but post-ban updates failed:'),
      expect.any(Error)
    );
    consoleError.mockRestore();
  });
});
