import { Guild, User } from 'discord.js';
import {
  AdminActionType,
  DetectionType,
  ModerationOutcomeSource,
  ModerationOutcomeType,
  VerificationStatus,
} from '../../repositories/types';
import {
  buildMember,
  buildGuildWithBan,
  setupUserModeration,
} from './userModerationServiceTestHarness';
import { expectCaseResolution } from '../fakes/moderationAssertions';

describe('UserModerationService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    createDetection,
    registerSubject,
    abandonedQuarantine,
    createDetectedCase,
    expectSingleOutcome,
  } = setupUserModeration();

  async function openDuplicateCases(guildId: string, userId: string) {
    const { detectionEventsRepository } = getContext();
    const firstDetection = await createDetection(guildId, userId);
    const secondDetection = await detectionEventsRepository.create({
      server_id: guildId,
      user_id: userId,
      detection_type: DetectionType.GPT_ANALYSIS,
      confidence: 0.9,
      reasons: ['Manual follow-up'],
      detected_at: new Date(),
    });
    const firstCase = await createPendingCase(guildId, userId, firstDetection.id);
    const secondCase = await createPendingCase(guildId, userId, secondDetection.id);
    return { firstCase, secondCase };
  }

  async function expectCaseBanned(caseId: string, moderatorId: string) {
    const { verificationEventRepository } = getContext();
    await expect(verificationEventRepository.findById(caseId)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.BANNED, resolved_by: moderatorId })
    );
  }

  it('bans a user and records admin action', async () => {
    const {
      verificationEventRepository,
      threadManager,
      serverMemberRepository,
      adminActionRepository,
      notificationManager,
    } = getContext();

    const guildId = 'guild-ban';
    const userId = 'user-ban';
    const moderator = { id: 'mod-ban' } as User;
    const member = buildMember(guildId, userId);
    const roleQuarantineService = abandonedQuarantine();

    await registerSubject(guildId, userId);

    const { detectionEvent, verificationEvent } = await createDetectedCase(guildId, userId);

    const service = buildService({ roleQuarantineService });

    (member.ban as jest.Mock).mockImplementation(async () => {
      await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
        expect.objectContaining({ status: VerificationStatus.PENDING })
      );
      expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
    });

    await service.banUser(member, 'banned in test', moderator);

    const updatedEvent = await verificationEventRepository.findById(verificationEvent.id);
    expect(updatedEvent?.status).toBe(VerificationStatus.BANNED);
    expect(updatedEvent?.resolved_by).toBe(moderator.id);
    expect(updatedEvent?.resolved_at).not.toBeNull();

    const serverMember = await serverMemberRepository.findByServerAndUser(guildId, userId);
    expect(serverMember?.verification_status).toBe(VerificationStatus.BANNED);
    expect(serverMember?.case_role_active).toBe(false);

    const adminActions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(adminActions).toHaveLength(1);
    expect(adminActions[0].action_type).toBe(AdminActionType.BAN);
    expect(adminActions[0].notes).toBe('banned in test');

    await expectSingleOutcome(guildId, userId, {
      outcome_type: ModerationOutcomeType.BANNED,
      source: ModerationOutcomeSource.DRASIL,
      actor_id: moderator.id,
      reason: 'banned in test',
      verification_event_id: verificationEvent.id,
      detection_event_id: detectionEvent.id,
    });

    expect((member.ban as jest.Mock).mock.calls).toHaveLength(1);
    expectCaseResolution(
      { threadManager, verificationEvent, moderator, notificationManager },
      VerificationStatus.BANNED
    );
    expect(roleQuarantineService.abandonActiveSnapshot).toHaveBeenCalledWith(
      guildId,
      userId,
      'drasil_ban',
      moderator.id
    );
  });

  it('keeps a combined ban case pending until successful-ban finalization', async () => {
    const {
      detectionEventsRepository,
      verificationEventRepository,
      threadManager,
      notificationManager,
      adminActionRepository,
      moderationOutcomeRepository,
    } = getContext();

    const guildId = 'guild-combined-ban';
    const userId = 'user-combined-ban';
    const moderator = { id: 'mod-combined-ban' } as User;
    const guild = buildGuildWithBan(guildId, userId, 'combined moderation action');

    await registerSubject(guildId, userId);
    const { detectionEvent, verificationEvent } = await createDetectedCase(guildId, userId);
    const observed = await createDetection(guildId, userId);
    await detectionEventsRepository.patchMetadata(observed.id, {
      observed_notification_message_id: 'combined-observed-message',
    });
    const service = buildService();

    await service.markCombinedBanCleanupPending(verificationEvent.id, 'cleanup-job-1');
    await service.performDiscordBanById(guild, userId, 'combined moderation action');

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        resolved_at: null,
        metadata: expect.objectContaining({
          active_moderation_operation: expect.objectContaining({
            kind: 'ban_with_message_cleanup',
            operation_id: 'cleanup-job-1',
          }),
        }),
      })
    );
    expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();

    await service.finalizeSuccessfulCombinedBan(
      guild,
      userId,
      verificationEvent.id,
      'cleanup-job-1',
      'combined moderation action',
      moderator,
      detectionEvent.id
    );

    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledWith(
      observed.id,
      'banned this user',
      moderator,
      AdminActionType.BAN
    );
    const finalizedEvent = await verificationEventRepository.findById(verificationEvent.id);
    expect(finalizedEvent).toEqual(
      expect.objectContaining({
        status: VerificationStatus.BANNED,
        resolved_by: moderator.id,
      })
    );
    expect(finalizedEvent?.metadata).toHaveProperty(
      'active_moderation_operation.operation_id',
      'cleanup-job-1'
    );
    expect(finalizedEvent?.metadata).toHaveProperty(
      'active_moderation_operation.case_finalized_at',
      expect.any(String)
    );
    const resolutionCalls = (threadManager.resolveVerificationThread as jest.Mock).mock.calls
      .length;
    const adminActionsAfterFirstFinalization = await adminActionRepository.findByUserAndServer(
      userId,
      guildId
    );
    const outcomesAfterFirstFinalization = await moderationOutcomeRepository.findByUserAndServer(
      userId,
      guildId
    );

    await expect(
      service.finalizeSuccessfulCombinedBan(
        guild,
        userId,
        verificationEvent.id,
        'cleanup-job-1',
        'combined moderation action',
        moderator,
        detectionEvent.id
      )
    ).resolves.toBe(true);

    expect(threadManager.resolveVerificationThread).toHaveBeenCalledTimes(resolutionCalls);
    await expect(adminActionRepository.findByUserAndServer(userId, guildId)).resolves.toHaveLength(
      adminActionsAfterFirstFinalization.length
    );
    await expect(
      moderationOutcomeRepository.findByUserAndServer(userId, guildId)
    ).resolves.toHaveLength(outcomesAfterFirstFinalization.length);
    await expect(
      service.clearCombinedBanCleanupMarker(verificationEvent.id, 'cleanup-job-1')
    ).resolves.toBe(true);
    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        metadata: expect.not.objectContaining({ active_moderation_operation: expect.anything() }),
      })
    );
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      VerificationStatus.BANNED,
      moderator.id
    );
    expect(guild.bans.create).toHaveBeenCalledWith(userId, {
      reason: 'combined moderation action',
    });
  });

  it('truncates Discord ban audit reasons without truncating the durable moderation reason', async () => {
    const guildId = 'guild-combined-long-reason';
    const userId = 'user-combined-long-reason';
    const reason = 'r'.repeat(700);
    const guild = buildGuildWithBan(guildId, userId, reason);
    const service = buildService();

    await service.performDiscordBanById(guild, userId, reason);

    expect(guild.bans.create).toHaveBeenCalledWith(userId, { reason: 'r'.repeat(512) });
  });

  it('resumes combined finalization after a process exit leaves a banned case marker', async () => {
    const { verificationEventRepository, threadManager } = getContext();

    const guildId = 'guild-combined-resume';
    const userId = 'user-combined-resume';
    const moderator = { id: 'mod-combined-resume' } as User;
    const guild = buildGuildWithBan(guildId, userId, 'combined cleanup');

    await registerSubject(guildId, userId);
    const { detectionEvent, verificationEvent } = await createDetectedCase(guildId, userId);
    const service = buildService();
    await service.markCombinedBanCleanupPending(verificationEvent.id, 'cleanup-job-resume');
    const marked = await verificationEventRepository.findById(verificationEvent.id);
    await verificationEventRepository.update(verificationEvent.id, {
      ...marked!,
      status: VerificationStatus.BANNED,
      resolved_at: new Date(),
      resolved_by: moderator.id,
    });
    await expect(
      service.markCombinedBanCleanupPending(verificationEvent.id, 'cleanup-job-resume')
    ).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.BANNED,
        metadata: expect.objectContaining({
          active_moderation_operation: expect.objectContaining({
            operation_id: 'cleanup-job-resume',
          }),
        }),
      })
    );

    await service.finalizeSuccessfulCombinedBan(
      guild,
      userId,
      verificationEvent.id,
      'cleanup-job-resume',
      'combined cleanup',
      moderator,
      detectionEvent.id
    );

    const finalized = await verificationEventRepository.findById(verificationEvent.id);
    expect(finalized?.metadata).toHaveProperty(
      'active_moderation_operation.operation_id',
      'cleanup-job-resume'
    );
    await expect(
      service.clearCombinedBanCleanupMarker(verificationEvent.id, 'cleanup-job-resume')
    ).resolves.toBe(true);
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      VerificationStatus.BANNED,
      moderator.id
    );
  });

  it('ignores an observed Discord ban while combined cleanup is active', async () => {
    const { verificationEventRepository, threadManager, moderationOutcomeRepository } =
      getContext();

    const guildId = 'guild-combined-observed-ban';
    const userId = 'user-combined-observed-ban';
    const member = buildMember(guildId, userId);
    const guild = { id: guildId } as Guild;

    await registerSubject(guildId, userId);
    const { verificationEvent } = await createDetectedCase(guildId, userId);
    const service = buildService();

    await service.markCombinedBanCleanupPending(verificationEvent.id, 'cleanup-job-2');

    await expect(
      service.recordObservedDiscordBan(guild, member.user, {
        source: ModerationOutcomeSource.UNKNOWN_EXTERNAL,
        sourceDetail: 'guildBanAdd',
      })
    ).resolves.toBe(0);
    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.PENDING })
    );
    expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
    await expect(moderationOutcomeRepository.findByUserAndServer(userId, guildId)).resolves.toEqual(
      []
    );
  });

  it('clears the combined cleanup marker after the Discord ban fails', async () => {
    const { verificationEventRepository, threadManager } = getContext();

    const guildId = 'guild-combined-ban-failure';
    const userId = 'user-combined-ban-failure';
    const member = buildMember(guildId, userId);
    (member.ban as jest.Mock).mockRejectedValue(new Error('Missing Ban Members permission'));

    await registerSubject(guildId, userId);
    const { verificationEvent } = await createDetectedCase(guildId, userId);
    const service = buildService();

    await service.markCombinedBanCleanupPending(verificationEvent.id, 'cleanup-job-3');
    await expect(
      service.performDiscordMemberBan(member, 'combined moderation action')
    ).rejects.toThrow('Missing Ban Members permission');
    await expect(
      service.clearCombinedBanCleanupMarker(verificationEvent.id, 'cleanup-job-3')
    ).resolves.toBe(true);

    const pendingEvent = await verificationEventRepository.findById(verificationEvent.id);
    expect(pendingEvent?.status).toBe(VerificationStatus.PENDING);
    expect(pendingEvent?.metadata).not.toHaveProperty('active_moderation_operation');
    expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
  });

  it('bans all duplicate pending cases for a user', async () => {
    const { verificationEventRepository, threadManager, adminActionRepository } = getContext();

    const guildId = 'guild-ban-duplicates';
    const userId = 'user-ban-duplicates';
    const moderator = { id: 'mod-ban' } as User;
    const member = buildMember(guildId, userId);

    await registerSubject(guildId, userId);

    const { firstCase, secondCase } = await openDuplicateCases(guildId, userId);

    const service = buildService();

    await service.banUser(member, 'banned duplicate cases', moderator);

    await expectCaseBanned(firstCase.id, moderator.id);
    await expectCaseBanned(secondCase.id, moderator.id);
    const pendingCases = (
      await verificationEventRepository.findByUserAndServer(userId, guildId)
    ).filter((event) => event.status === VerificationStatus.PENDING);
    expect(pendingCases).toHaveLength(0);
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledTimes(2);
    const adminActions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(adminActions).toHaveLength(2);
    expect(adminActions.map((action) => action.verification_event_id).sort()).toEqual(
      [firstCase.id, secondCase.id].sort()
    );
  });

  it('syncs all duplicate pending cases for a user Discord already banned', async () => {
    const {
      serverMemberRepository,
      threadManager,
      adminActionRepository,
      moderationOutcomeRepository,
    } = getContext();

    const guildId = 'guild-sync-ban-duplicates';
    const userId = 'user-sync-ban-duplicates';
    const moderator = { id: 'mod-ban' } as User;
    const guild = buildGuildWithBan(guildId, userId, 'existing Discord ban');

    await registerSubject(guildId, userId);

    const { firstCase, secondCase } = await openDuplicateCases(guildId, userId);

    const service = buildService();

    await expect(service.syncAlreadyBannedUser(guild, userId, moderator)).resolves.toBe(2);

    await expectCaseBanned(firstCase.id, moderator.id);
    await expectCaseBanned(secondCase.id, moderator.id);
    const serverMember = await serverMemberRepository.findByServerAndUser(guildId, userId);
    expect(serverMember?.verification_status).toBe(VerificationStatus.BANNED);
    expect(serverMember?.case_role_active).toBe(false);
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledTimes(2);
    const adminActions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(adminActions).toHaveLength(2);
    expect(adminActions.map((action) => action.notes)).toEqual([
      'Synced existing Discord ban: existing Discord ban',
      'Synced existing Discord ban: existing Discord ban',
    ]);
    const outcomes = await moderationOutcomeRepository.findByUserAndServer(userId, guildId);
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          outcome_type: ModerationOutcomeType.BANNED,
          source: ModerationOutcomeSource.MIGRATION_OR_SYNC,
          actor_id: moderator.id,
        }),
      ])
    );
  });
});
