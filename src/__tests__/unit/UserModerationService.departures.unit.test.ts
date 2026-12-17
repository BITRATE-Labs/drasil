import { Guild, User, type GuildMember } from 'discord.js';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  ModerationOutcomeSource,
  ModerationOutcomeType,
  VerificationStatus,
} from '../../repositories/types';
import { buildMember, setupUserModeration } from './userModerationServiceTestHarness';

describe('UserModerationService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    registerSubject,
    createDetectedCase,
    expectSingleOutcome,
  } = setupUserModeration();

  async function expectDepartureRecorded(member: GuildMember) {
    const service = buildService({ moderationOutcomeService: undefined });
    await expect(service.recordMemberLeftGuild(member)).resolves.toBe(1);
  }

  async function registerBanSubject(guildId: string, userId: string) {
    const user = { id: userId, username: 'test-user', tag: 'test-user#0001' } as User;
    const guild = { id: guildId } as Guild;
    await registerSubject(guildId, userId);
    return { user, guild };
  }

  it('resolves pending cases when a native Discord ban is observed', async () => {
    const { verificationEventRepository, adminActionRepository, threadManager } = getContext();

    const guildId = 'guild-observed-ban';
    const userId = 'user-observed-ban';
    const nativeModeratorId = 'native-mod';
    const { user, guild } = await registerBanSubject(guildId, userId);

    const { detectionEvent, verificationEvent } = await createDetectedCase(guildId, userId);

    const service = buildService();

    await expect(
      service.recordObservedDiscordBan(guild, user, {
        source: ModerationOutcomeSource.NATIVE_DISCORD,
        actorId: nativeModeratorId,
        reason: 'native moderation ban',
        auditLogEntryId: 'audit-1',
      })
    ).resolves.toBe(1);

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.BANNED,
        resolved_by: nativeModeratorId,
        notes: 'Observed Discord ban: native moderation ban',
      })
    );
    const adminActions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(adminActions).toHaveLength(0);
    await expectSingleOutcome(guildId, userId, {
      outcome_type: ModerationOutcomeType.BANNED,
      source: ModerationOutcomeSource.NATIVE_DISCORD,
      actor_id: nativeModeratorId,
      reason: 'native moderation ban',
      verification_event_id: verificationEvent.id,
      detection_event_id: detectionEvent.id,
    });
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      VerificationStatus.BANNED,
      nativeModeratorId
    );
  });

  it('ignores observed Drasil bans because the direct ban flow records them', async () => {
    const { verificationEventRepository, moderationOutcomeRepository } = getContext();

    const guildId = 'guild-observed-drasil-ban';
    const userId = 'user-observed-drasil-ban';
    const { user, guild } = await registerBanSubject(guildId, userId);

    const { verificationEvent } = await createDetectedCase(guildId, userId);

    const service = buildService();

    await expect(
      service.recordObservedDiscordBan(guild, user, {
        source: ModerationOutcomeSource.DRASIL,
        actorId: 'bot-1',
        reason: 'Drasil-issued ban echo',
        auditLogEntryId: 'audit-1',
      })
    ).resolves.toBe(0);

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.PENDING })
    );
    await expect(moderationOutcomeRepository.findByUserAndServer(userId, guildId)).resolves.toEqual(
      []
    );
  });

  it('resolves pending cases when a native Discord kick is observed', async () => {
    const { verificationEventRepository, adminActionRepository, threadManager } = getContext();

    const guildId = 'guild-observed-kick';
    const userId = 'user-observed-kick';
    const nativeModeratorId = 'native-mod';
    const member = buildMember(guildId, userId);

    await registerSubject(guildId, userId);

    const { detectionEvent, verificationEvent } = await createDetectedCase(guildId, userId);

    const service = buildService();

    await expect(
      service.recordObservedDiscordKick(member, {
        source: ModerationOutcomeSource.NATIVE_DISCORD,
        actorId: nativeModeratorId,
        reason: 'native moderation kick',
        auditLogEntryId: 'audit-kick-1',
      })
    ).resolves.toBe(1);

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.KICKED,
        resolved_by: nativeModeratorId,
        notes: 'Observed Discord kick: native moderation kick',
      })
    );
    const adminActions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(adminActions).toHaveLength(0);
    await expectSingleOutcome(guildId, userId, {
      outcome_type: ModerationOutcomeType.KICKED,
      source: ModerationOutcomeSource.NATIVE_DISCORD,
      actor_id: nativeModeratorId,
      reason: 'native moderation kick',
      verification_event_id: verificationEvent.id,
      detection_event_id: detectionEvent.id,
    });
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      VerificationStatus.KICKED,
      nativeModeratorId
    );
  });

  it('preserves departure and reminder evidence when a ban completes with an older case snapshot', async () => {
    const { serverRepository, userRepository, verificationEventRepository } = getContext();

    const member = buildMember('guild-ban-departure', 'user-ban-departure');
    await serverRepository.getOrCreateServer(member.guild.id);
    await userRepository.getOrCreateUser(member.id, 'target');
    const event = await createPendingCase(member.guild.id, member.id);
    const service = buildService({ moderationOutcomeService: undefined });
    const complete = verificationEventRepository.completeTerminalActions.bind(
      verificationEventRepository
    );
    jest
      .spyOn(verificationEventRepository, 'completeTerminalActions')
      .mockImplementationOnce(async (...args) => {
        await service.recordMemberLeftGuild(member);
        await verificationEventRepository.patchMetadata(event.id, {
          support_thread_reminder: { reminderCount: 2 },
          evidence_bundle: { detection_history_count: 3 },
        });
        return complete(...args);
      });
    await expect(
      service.banUser(member, 'Moderator decision', { id: 'moderator-ban-departure' } as User)
    ).resolves.toBe(true);
    expect(await verificationEventRepository.findById(event.id)).toMatchObject({
      status: VerificationStatus.BANNED,
      metadata: {
        membership_state: 'left_or_removed',
        member_left_at: expect.any(String),
        support_thread_reminder: { reminderCount: 2 },
        evidence_bundle: { detection_history_count: 3 },
      },
    });
  });

  it('marks pending cases when a member leaves without closing them', async () => {
    const { verificationEventRepository, threadManager } = getContext();

    const guildId = 'guild-member-left';
    const userId = 'user-member-left';
    const member = buildMember(guildId, userId);

    await registerSubject(guildId, userId);

    const { detectionEvent, verificationEvent } = await createDetectedCase(guildId, userId);

    const service = buildService();

    await expect(service.recordMemberLeftGuild(member)).resolves.toBe(1);

    const updatedEvent = await verificationEventRepository.findById(verificationEvent.id);
    expect(updatedEvent?.status).toBe(VerificationStatus.PENDING);
    expect(updatedEvent?.metadata).toEqual(
      expect.objectContaining({
        membership_state: 'left_or_removed',
        source_detail: 'guildMemberRemove',
      })
    );
    await expectSingleOutcome(guildId, userId, {
      outcome_type: ModerationOutcomeType.MEMBER_LEFT,
      source: ModerationOutcomeSource.UNKNOWN_EXTERNAL,
      verification_event_id: verificationEvent.id,
      detection_event_id: detectionEvent.id,
    });
    expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
  });

  it('preserves incomplete containment when a compromised-account member leaves', async () => {
    const { verificationEventRepository } = getContext();

    const guildId = 'guild-quarantined-member-left';
    const userId = 'user-quarantined-member-left';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    await verificationEventRepository.update(verificationEvent.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.IN_PROGRESS,
      quarantine_attempt_id: 'attempt-1',
      parked_at: new Date(),
      parked_by: 'moderator-1',
    });
    await expectDepartureRecorded(member);

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        case_kind: CaseKind.COMPROMISED_ACCOUNT,
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.INCOMPLETE,
        quarantine_attempt_id: null,
        parked_at: null,
        parked_by: null,
      })
    );
  });

  it('preserves a terminal-action claim when guildMemberRemove arrives first', async () => {
    const { verificationEventRepository } = getContext();

    const guildId = 'guild-terminal-member-remove';
    const userId = 'user-terminal-member-remove';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    const terminalAttemptId = 'case-terminal-action:attempt-1';
    await verificationEventRepository.update(verificationEvent.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.IN_PROGRESS,
      quarantine_attempt_id: terminalAttemptId,
      quarantine_lease_renewed_at: new Date(),
      parked_at: new Date(),
      parked_by: 'moderator-1',
    });
    await expectDepartureRecorded(member);

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: terminalAttemptId,
      })
    );
  });

  it('does not revive a terminal resolution that completes before the member-left write', async () => {
    const { verificationEventRepository } = getContext();

    const guildId = 'guild-terminal-completes-first';
    const userId = 'user-terminal-completes-first';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    const terminalAttemptId = 'case-terminal-action:attempt-completes-first';
    await verificationEventRepository.update(verificationEvent.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.IN_PROGRESS,
      quarantine_attempt_id: terminalAttemptId,
      quarantine_lease_renewed_at: new Date(),
    });
    const updatePendingAfterMemberLeft =
      verificationEventRepository.updatePendingAfterMemberLeft.bind(verificationEventRepository);
    jest
      .spyOn(verificationEventRepository, 'updatePendingAfterMemberLeft')
      .mockImplementationOnce(async (id, expectedAttemptId, data) => {
        await verificationEventRepository.completeTerminalActions(
          [
            {
              id,
              metadata: { terminal_completed: true },
              requiresTerminalActionClaim: true,
            },
          ],
          expectedAttemptId,
          VerificationStatus.KICKED,
          'moderator-1',
          new Date(),
          'Terminal kick completed.'
        );
        return updatePendingAfterMemberLeft(id, expectedAttemptId, data);
      });
    const service = buildService({ moderationOutcomeService: undefined });

    await expect(service.recordMemberLeftGuild(member)).resolves.toBe(0);

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.KICKED,
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        quarantine_attempt_id: null,
        metadata: { terminal_completed: true },
      })
    );
  });
});
