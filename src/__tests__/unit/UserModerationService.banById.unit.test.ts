import { Guild, User } from 'discord.js';
import {
  AdminActionType,
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  ModerationOutcomeSource,
  ModerationOutcomeType,
  VerificationStatus,
} from '../../repositories/types';
import { setupUserModeration } from './userModerationServiceTestHarness';

describe('UserModerationService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    preemptiveBanFixture,
    createDetectedCase,
    expectSingleOutcome,
  } = setupUserModeration();

  it('records a never-member ban without inventing membership or a case', async () => {
    const {
      serverMemberRepository,
      verificationEventRepository,
      roleManager,
      threadManager,
      moderationOutcomeRepository,
      adminActionService,
    } = getContext();

    const f = preemptiveBanFixture();
    await expect(f.run()).resolves.toBe(true);
    expect(await serverMemberRepository.findByServerAndUser(f.guild.id, f.userId)).toBeNull();
    expect(
      await verificationEventRepository.findByUserAndServer(f.userId, f.guild.id)
    ).toHaveLength(0);
    expect(roleManager.assignCaseRole).not.toHaveBeenCalled();
    expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
    const outcomes = await moderationOutcomeRepository.findByUserAndServer(f.userId, f.guild.id);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      actor_id: f.moderator.id,
      reason: 'Pre-emptive moderation',
      verification_event_id: null,
    });
    const actions = await adminActionService.getActionsForUser(f.guild.id, f.userId);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      admin_id: f.moderator.id,
      action_type: AdminActionType.BAN,
      verification_event_id: null,
    });
  });

  it('updates an existing departed membership without changing its join history', async () => {
    const { serverMemberRepository } = getContext();

    const f = preemptiveBanFixture();
    const joinedAt = new Date('2025-01-01T00:00:00Z');
    await serverMemberRepository.upsertMember(f.guild.id, f.userId, { join_date: joinedAt });
    await f.run();
    expect(await serverMemberRepository.findByServerAndUser(f.guild.id, f.userId)).toMatchObject({
      join_date: joinedAt,
      verification_status: VerificationStatus.BANNED,
    });
  });

  it.each(['moderator', 'owner', 'bot'])('rejects protected by-ID target %s', async (id) => {
    const f = preemptiveBanFixture();
    await expect(
      f.service.banUserById(f.guild as unknown as Guild, id, 'Reason', f.moderator)
    ).rejects.toThrow();
    expect(f.guild.bans.create).not.toHaveBeenCalled();
  });

  it('does not repeat or reattribute an existing ban', async () => {
    const { moderationOutcomeRepository } = getContext();

    const f = preemptiveBanFixture();
    f.guild.bans.fetch.mockResolvedValue({ reason: 'Earlier moderation' });
    await expect(f.run()).rejects.toThrow('already banned');
    expect(f.guild.bans.create).not.toHaveBeenCalled();
    expect(
      await moderationOutcomeRepository.findByUserAndServer(f.userId, f.guild.id)
    ).toHaveLength(0);
  });

  it.each([10013, 50013])('does not enforce after user lookup fails with %s', async (code) => {
    const f = preemptiveBanFixture();
    f.guild.client.users.fetch.mockRejectedValue({ code });
    await expect(f.run()).rejects.toBeDefined();
    expect(f.guild.bans.create).not.toHaveBeenCalled();
  });

  it('does not enforce when current ban lookup fails', async () => {
    const f = preemptiveBanFixture();
    f.guild.bans.fetch.mockRejectedValue(new Error('network unavailable'));
    await expect(f.run()).rejects.toThrow('network unavailable');
    expect(f.guild.bans.create).not.toHaveBeenCalled();
  });

  it('bans by ID and resolves pending cases after the member leaves', async () => {
    const { serverRepository, userRepository, notificationManager, verificationEventRepository } =
      getContext();

    const guildId = 'guild-ban-by-id';
    const userId = 'user-ban-by-id';
    const moderator = { id: 'mod-ban' } as User;
    const targetUser = {
      id: userId,
      tag: 'left-user#0001',
      username: 'left-user',
      createdTimestamp: new Date('2026-01-01T00:00:00Z').getTime(),
    } as User;
    const guild = {
      id: guildId,
      client: { users: { fetch: jest.fn().mockResolvedValue(targetUser) } },
      bans: {
        fetch: jest.fn().mockRejectedValue({ code: 10026 }),
        create: jest.fn().mockResolvedValue({}),
      },
    } as unknown as Guild;

    await serverRepository.getOrCreateServer(guildId);
    await userRepository.getOrCreateUser(userId, 'left-user');

    const { detectionEvent, verificationEvent } = await createDetectedCase(guildId, userId);
    notificationManager.logActionToMessage.mockResolvedValue(false);
    (guild.bans.create as jest.Mock).mockImplementation(async () => {
      const updatedBeforeBan = await verificationEventRepository.findById(verificationEvent.id);
      expect(updatedBeforeBan?.status).toBe(VerificationStatus.PENDING);
      return {};
    });

    const service = buildService();

    await expect(
      service.banUserById(guild, userId, 'banned after leave', moderator, detectionEvent.id)
    ).resolves.toBe(true);

    expect(guild.bans.create).toHaveBeenCalledWith(targetUser, { reason: 'banned after leave' });
    const updatedEvent = await verificationEventRepository.findById(verificationEvent.id);
    expect(updatedEvent?.status).toBe(VerificationStatus.BANNED);
    expect(updatedEvent?.metadata).toEqual(
      expect.objectContaining({
        membership_state: 'left_or_removed',
        banned_by_id_at: expect.any(String),
      })
    );
    await expectSingleOutcome(guildId, userId, {
      outcome_type: ModerationOutcomeType.BANNED,
      source: ModerationOutcomeSource.DRASIL,
      verification_event_id: verificationEvent.id,
      detection_event_id: detectionEvent.id,
    });
  });

  it('preserves a parked quarantine when a ban by ID fails', async () => {
    const { serverRepository, userRepository, verificationEventRepository } = getContext();

    const guildId = 'guild-ban-by-id-rollback';
    const userId = 'user-ban-by-id-rollback';
    const moderator = { id: 'mod-ban' } as User;
    const guild = {
      id: guildId,
      client: { users: { fetch: jest.fn().mockResolvedValue({ id: userId }) } },
      bans: {
        fetch: jest.fn().mockRejectedValue({ code: 10026 }),
        create: jest.fn().mockRejectedValue(new Error('Missing permissions')),
      },
    } as unknown as Guild;
    const parkedAt = new Date('2026-08-18T07:00:00Z');

    await serverRepository.getOrCreateServer(guildId);
    await userRepository.getOrCreateUser(userId, 'left-user');
    const verificationEvent = await createPendingCase(guildId, userId);
    await verificationEventRepository.update(verificationEvent.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
      parked_at: parkedAt,
      parked_by: moderator.id,
    });
    const service = buildService();

    await expect(
      service.banUserById(guild, userId, 'banned after leave', moderator)
    ).rejects.toThrow('Missing permissions');

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        case_kind: CaseKind.COMPROMISED_ACCOUNT,
        attention_state: CaseAttentionState.PARKED,
        containment_status: CaseContainmentStatus.CONTAINED,
        parked_at: parkedAt,
        parked_by: moderator.id,
      })
    );
  });
});
