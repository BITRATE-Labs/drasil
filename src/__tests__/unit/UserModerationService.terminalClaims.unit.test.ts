import { Guild, User, type GuildMember } from 'discord.js';
import {
  AdminActionType,
  ModerationOutcomeSource,
  ModerationOutcomeType,
  VerificationStatus,
} from '../../repositories/types';
import { CASE_TERMINAL_ACTION_ATTEMPT_PREFIX } from '../../utils/caseRoleRelease';
import { buildMember, setupUserModeration } from './userModerationServiceTestHarness';

describe('UserModerationService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    preemptiveBanFixture,
    registerSubject,
    createParkedCase,
    createDetectedCase,
    createIncompleteCase,
    expectSingleOutcome,
  } = setupUserModeration();

  async function expectTerminalKick(
    service: ReturnType<typeof buildService>,
    member: GuildMember,
    verificationEventId: string
  ) {
    const { verificationEventRepository } = getContext();
    await expect(
      service.kickUser(member, 'terminal kick', { id: 'moderator-kick' } as User)
    ).resolves.toBe(true);
    await expect(verificationEventRepository.findById(verificationEventId)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.KICKED, quarantine_attempt_id: null })
    );
  }

  function expectVerificationBlockedDuringClaim(
    service: ReturnType<typeof buildService>,
    member: GuildMember,
    verificationEventId: string
  ) {
    const { verificationEventRepository } = getContext();
    return async () => {
      const claimed = await verificationEventRepository.findById(verificationEventId);
      expect(claimed?.quarantine_attempt_id).toEqual(
        expect.stringMatching(`^${CASE_TERMINAL_ACTION_ATTEMPT_PREFIX}`)
      );
      await expect(service.verifyUser(member, { id: 'moderator-verify' } as User)).rejects.toThrow(
        'Account quarantine is currently in progress'
      );
    };
  }

  async function pendingKick() {
    const guildId = 'guild-kick-update-fails';
    const userId = 'user-kick-update-fails';
    const moderator = { id: 'mod-kick' } as User;
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    await createDetectedCase(guildId, userId);
    return { member, moderator };
  }

  it.each(['ban', 'ban by ID', 'kick'] as const)(
    'blocks a %s when the approved case reopens between the pending read and terminal claim',
    async (action) => {
      const { verificationEventRepository } = getContext();

      const { guild, userId, moderator, service } = preemptiveBanFixture();
      const member = buildMember(guild.id, userId);
      const event = await createPendingCase(guild.id, userId);
      const expectedCase = { caseId: event.id, revision: event.case_revision };
      const claim = verificationEventRepository.claimTerminalActions.bind(
        verificationEventRepository
      );
      jest
        .spyOn(verificationEventRepository, 'claimTerminalActions')
        .mockImplementationOnce(async (...args) => {
          await verificationEventRepository.update(event.id, {
            status: VerificationStatus.VERIFIED,
          });
          await verificationEventRepository.reopen(event.id);
          return claim(...args);
        });

      const args = ['Reason', moderator, undefined, undefined, expectedCase] as const;
      const result =
        action === 'ban by ID'
          ? service.banUserById(guild as unknown as Guild, userId, ...args)
          : action === 'ban'
            ? service.banUser(member, ...args)
            : service.kickUser(member, ...args);

      await expect(result).rejects.toMatchObject({ code: 'stale_state' });
      expect(member.ban).not.toHaveBeenCalled();
      expect(member.kick).not.toHaveBeenCalled();
      expect(guild.bans.create).not.toHaveBeenCalled();
      expect(await verificationEventRepository.findById(event.id)).toMatchObject({
        case_revision: expectedCase.revision + 1,
        status: VerificationStatus.PENDING,
        quarantine_attempt_id: null,
      });
    }
  );

  it('does not turn a closed case into a standalone kick when no pending cases remain', async () => {
    const member = buildMember('guild-1', 'user-1');
    const expectedCase = { caseId: 'closed-case', revision: 0 };
    await expect(
      buildService().kickUser(
        member,
        'Reason',
        { id: 'mod' } as User,
        undefined,
        undefined,
        expectedCase
      )
    ).rejects.toMatchObject({ code: 'stale_state' });
    expect(member.kick).not.toHaveBeenCalled();
  });

  it('claims terminal ownership before kicking a parked account', async () => {
    const guildId = 'guild-kick-terminal-claim';
    const userId = 'user-kick-terminal-claim';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createParkedCase(guildId, userId);
    const service = buildService();
    (member.kick as jest.Mock).mockImplementation(
      expectVerificationBlockedDuringClaim(service, member, verificationEvent.id)
    );

    await expectTerminalKick(service, member, verificationEvent.id);
  });

  it('claims terminal ownership before kicking a review-required compromised account', async () => {
    const { verificationEventRepository } = getContext();

    const guildId = 'guild-kick-review-required-claim';
    const userId = 'user-kick-review-required-claim';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createIncompleteCase(guildId, userId);
    const service = buildService();
    (member.kick as jest.Mock).mockImplementation(async () => {
      const claimed = await verificationEventRepository.findById(verificationEvent.id);
      expect(claimed?.quarantine_attempt_id).toEqual(
        expect.stringMatching(`^${CASE_TERMINAL_ACTION_ATTEMPT_PREFIX}`)
      );
      await expect(
        verificationEventRepository.claimQuarantineAttempt(
          verificationEvent.id,
          guildId,
          userId,
          'competing-quarantine',
          new Date(0)
        )
      ).resolves.toBeNull();
    });

    await expectTerminalKick(service, member, verificationEvent.id);
  });

  it('claims terminal ownership before banning a parked account', async () => {
    const { verificationEventRepository } = getContext();

    const guildId = 'guild-ban-terminal-claim';
    const userId = 'user-ban-terminal-claim';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createParkedCase(guildId, userId);
    const service = buildService();
    (member.ban as jest.Mock).mockImplementation(
      expectVerificationBlockedDuringClaim(service, member, verificationEvent.id)
    );

    await expect(
      service.banUser(member, 'terminal ban', { id: 'moderator-ban' } as User)
    ).resolves.toBe(true);

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.BANNED,
        quarantine_attempt_id: null,
      })
    );
  });

  it('kicks a pending case and records a recoverable Drasil kick outcome', async () => {
    const {
      verificationEventRepository,
      serverMemberRepository,
      adminActionRepository,
      threadManager,
      notificationManager,
    } = getContext();

    const guildId = 'guild-kick';
    const userId = 'user-kick';
    const moderator = { id: 'mod-kick' } as User;
    const member = buildMember(guildId, userId);

    await registerSubject(guildId, userId);

    const { detectionEvent, verificationEvent } = await createDetectedCase(guildId, userId);

    const service = buildService();

    await expect(service.kickUser(member, 'unresolved legitimacy', moderator)).resolves.toBe(true);

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.KICKED,
        resolved_by: moderator.id,
        notes: 'unresolved legitimacy',
      })
    );
    const serverMember = await serverMemberRepository.findByServerAndUser(guildId, userId);
    expect(serverMember?.verification_status).toBe(VerificationStatus.KICKED);
    expect(serverMember?.case_role_active).toBe(false);
    const adminActions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(adminActions).toHaveLength(1);
    expect(adminActions[0]).toEqual(
      expect.objectContaining({
        action_type: AdminActionType.KICK,
        notes: 'unresolved legitimacy',
        verification_event_id: verificationEvent.id,
        detection_event_id: detectionEvent.id,
      })
    );
    await expectSingleOutcome(guildId, userId, {
      outcome_type: ModerationOutcomeType.KICKED,
      source: ModerationOutcomeSource.DRASIL,
      actor_id: moderator.id,
      reason: 'unresolved legitimacy',
      verification_event_id: verificationEvent.id,
      detection_event_id: detectionEvent.id,
    });
    expect(member.kick).toHaveBeenCalledWith('unresolved legitimacy');
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      VerificationStatus.KICKED,
      moderator.id
    );
    expect(notificationManager.logActionToMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      AdminActionType.KICK,
      moderator
    );
  });

  it('preserves confirmed kick when follow-up fails', async () => {
    const { verificationEventRepository } = getContext();

    const { moderator, member } = await pendingKick();
    jest
      .spyOn(verificationEventRepository, 'completeTerminalActions')
      .mockRejectedValueOnce(new Error('DB down'));

    const service = buildService();

    await expect(
      service.kickUser(member, 'unresolved legitimacy', moderator)
    ).rejects.toMatchObject({ outcome: 'kicked', step: 'persistence' });
    expect(member.kick).toHaveBeenCalledTimes(1);
    expect(member.kick).toHaveBeenCalledWith('unresolved legitimacy');
  });

  it('does not release an acknowledged kick claim', async () => {
    const { verificationEventRepository } = getContext();

    const { moderator, member } = await pendingKick();
    const rollback = jest.spyOn(verificationEventRepository, 'updateQuarantineAttempt');

    const service = buildService();

    await expect(
      service.kickUser(member, 'unresolved legitimacy', moderator, undefined, {
        beforeSend: async () => undefined,
        acknowledged: async () => {
          throw new Error('ack unavailable');
        },
      })
    ).rejects.toMatchObject({ outcome: 'kicked', step: 'persistence' });
    expect(rollback).not.toHaveBeenCalled();
    expect(member.kick).toHaveBeenCalledTimes(1);
    expect(member.kick).toHaveBeenCalledWith('unresolved legitimacy');
  });
});
