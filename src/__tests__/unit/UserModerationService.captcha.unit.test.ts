import { trapFixture, trapMember } from '../fakes/trapMember';
import {
  AdminActionType,
  CaseContainmentStatus,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { CAPTCHA_FINALIZATION_ATTEMPT_PREFIX } from '../../utils/caseRoleRelease';
import {
  buildMember,
  setupUserModeration,
  initialCaptchaResolution,
} from './userModerationServiceTestHarness';

describe('UserModerationService (unit)', () => {
  const { getContext, buildService, createPendingCase, registerSubject, restoredQuarantine } =
    setupUserModeration();

  it('resolves only the exact CAPTCHA-bound case with the system actor', async () => {
    const {
      verificationEventRepository,
      roleManager,
      threadManager,
      adminActionRepository,
      moderationOutcomeRepository,
    } = getContext();

    const guildId = 'guild-captcha-resolve';
    const userId = 'user-captcha-resolve';
    const member = buildMember(guildId, userId);
    const roleQuarantineService = restoredQuarantine('captcha-role-quarantine-1');
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    const service = buildService({ roleQuarantineService });

    await expect(
      service.resolveCaptchaCase(member, initialCaptchaResolution(verificationEvent.id))
    ).resolves.toEqual({ status: 'resolved' });

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        notes: 'Security check completed.',
        resolved_by: 'drasil:captcha',
        status: VerificationStatus.VERIFIED,
      })
    );
    expect(roleManager.removeCaseRole).toHaveBeenCalledWith(member);
    expect(roleQuarantineService.restoreMemberRoles).toHaveBeenCalledWith(
      member,
      { id: 'drasil:captcha' },
      expect.objectContaining({ canRestoreRole: expect.any(Function) })
    );
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      VerificationStatus.VERIFIED,
      'Drasil security check'
    );
    const actions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(actions).toEqual([
      expect.objectContaining({
        action_type: AdminActionType.VERIFY,
        admin_id: 'drasil:captcha',
        metadata: expect.objectContaining({
          role_quarantine: expect.objectContaining({ restored_role_count: 1 }),
        }),
        verification_event_id: verificationEvent.id,
      }),
    ]);
    const outcomes = await moderationOutcomeRepository.findByUserAndServer(userId, guildId);
    expect(outcomes[0]?.metadata).toEqual(
      expect.objectContaining({
        role_quarantine: expect.objectContaining({ restored_role_count: 1 }),
      })
    );
  });

  it('treats a repeated exact-case CAPTCHA resolution as a side-effect-free success', async () => {
    const {
      adminActionRepository,
      serverMemberRepository,
      roleManager,
      threadManager,
      notificationManager,
    } = getContext();

    const guildId = 'guild-captcha-idempotent';
    const userId = 'user-captcha-idempotent';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    const input = {
      verificationEventId: verificationEvent.id,
      challengeId: 'challenge-idempotent',
      generation: 1,
      expectedCaseRevision: verificationEvent.case_revision,
    };
    const service = buildService();

    await expect(service.resolveCaptchaCase(member, input)).resolves.toEqual({
      status: 'resolved',
    });
    const actionCount = (await adminActionRepository.findByUserAndServer(userId, guildId)).length;
    jest.clearAllMocks();
    const markVerifiedIfNoPendingCase = jest.spyOn(
      serverMemberRepository,
      'markVerifiedIfNoPendingCase'
    );

    await expect(service.resolveCaptchaCase(member, input)).resolves.toEqual({
      status: 'resolved',
    });

    expect(roleManager.removeCaseRole).not.toHaveBeenCalled();
    expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
    expect(notificationManager.logActionToMessage).not.toHaveBeenCalled();
    expect(markVerifiedIfNoPendingCase).toHaveBeenCalledWith(
      guildId,
      userId,
      expect.not.objectContaining({ lastStatusChange: expect.anything() })
    );
    markVerifiedIfNoPendingCase.mockRestore();
    await expect(adminActionRepository.findByUserAndServer(userId, guildId)).resolves.toHaveLength(
      actionCount
    );
  });

  it('retries a committed trap receipt without changing newer roles, membership or audit time', async () => {
    const {
      serverRepository,
      userRepository,
      verificationEventRepository,
      threadManager,
      adminActionRepository,
      moderationOutcomeRepository,
      roleManager,
    } = getContext();

    const trap = trapFixture();
    const { member } = trapMember(trap);
    await serverRepository.getOrCreateServer(trap.serverId);
    await userRepository.getOrCreateUser(trap.userId, 'example');
    const original = await createPendingCase(trap.serverId, trap.userId);
    const resolvedAt = new Date('2026-02-01T00:01:00Z');
    const input = {
      verificationEventId: original.id,
      challengeId: 'original-trap',
      generation: 1,
      expectedCaseRevision: original.case_revision,
    };
    await verificationEventRepository.completeCaptchaVerification({
      id: original.id,
      serverId: trap.serverId,
      userId: trap.userId,
      ...input,
      resolvedBy: 'drasil:captcha',
      resolvedAt,
    });
    await verificationEventRepository.patchMetadata(original.id, {
      trap_protocol_revision: trap.revision,
      captcha_resolution: {
        challenge_id: input.challengeId,
        generation: input.generation,
        protocol_revision: trap.revision,
        decision: 'restore',
        joined_at: trap.joinedAt,
        case_role_id: trap.caseRoleId,
        trap_role_id: trap.roleId,
      },
    });
    const newer = await createPendingCase(trap.serverId, trap.userId);
    const service = buildService();
    jest.spyOn(verificationEventRepository, 'claimCaptchaFinalization').mockResolvedValueOnce(null);
    await expect(service.resolveCaptchaCase(member, input)).rejects.toThrow(
      'Failed to claim CAPTCHA finalization'
    );
    expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
    threadManager.resolveVerificationThread.mockResolvedValueOnce(false);
    await expect(service.resolveCaptchaCase(member, input)).rejects.toThrow(
      'Failed to resolve CAPTCHA case thread'
    );
    await expect(
      adminActionRepository.findByUserAndServer(trap.userId, trap.serverId)
    ).resolves.toHaveLength(0);
    const held = { status: 'held', reason: 'other_pending_case', caseFinalized: true };
    await expect(service.resolveCaptchaCase(member, input)).resolves.toEqual(held);
    await expect(service.resolveCaptchaCase(member, input)).resolves.toEqual(held);
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledTimes(2);
    expect(threadManager.resolveVerificationThread).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: original.id }),
      VerificationStatus.VERIFIED,
      'Drasil security check'
    );
    expect(
      await moderationOutcomeRepository.findByUserAndServer(trap.userId, trap.serverId)
    ).toEqual([
      expect.objectContaining({
        verification_event_id: original.id,
        occurred_at: resolvedAt,
        actor_id: 'drasil:captcha',
      }),
    ]);
    await expect(
      adminActionRepository.findByUserAndServer(trap.userId, trap.serverId)
    ).resolves.toHaveLength(1);
    await expect(verificationEventRepository.findById(newer.id)).resolves.toEqual(newer);
    expect(roleManager.assignCaseRole).not.toHaveBeenCalled();
    expect(roleManager.removeCaseRole).not.toHaveBeenCalled();
    expect(member.roles.add).not.toHaveBeenCalled();
    expect(member.roles.remove).not.toHaveBeenCalled();
  });

  it('resumes unfinished CAPTCHA resolution effects after the case commit', async () => {
    const {
      threadManager,
      verificationEventRepository,
      adminActionRepository,
      roleManager,
      moderationOutcomeRepository,
    } = getContext();

    const guildId = 'guild-captcha-resume';
    const userId = 'user-captcha-resume';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    const input = {
      verificationEventId: verificationEvent.id,
      challengeId: 'challenge-resume',
      generation: 1,
      expectedCaseRevision: verificationEvent.case_revision,
    };
    const service = buildService();
    threadManager.resolveVerificationThread.mockRejectedValueOnce(new Error('Discord unavailable'));

    await expect(service.resolveCaptchaCase(member, input)).rejects.toThrow('Discord unavailable');
    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        resolved_by: 'drasil:captcha',
        status: VerificationStatus.VERIFIED,
      })
    );
    await expect(adminActionRepository.findByUserAndServer(userId, guildId)).resolves.toHaveLength(
      0
    );

    await expect(service.resolveCaptchaCase(member, input)).resolves.toEqual({
      status: 'resolved',
    });

    expect(roleManager.removeCaseRole).toHaveBeenCalledTimes(1);
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledTimes(2);
    await expect(adminActionRepository.findByUserAndServer(userId, guildId)).resolves.toHaveLength(
      1
    );
    await expect(
      moderationOutcomeRepository.findByVerificationEvent(verificationEvent.id)
    ).resolves.toHaveLength(1);
  });

  it('immediately resumes the same CAPTCHA finalization after its lease release fails', async () => {
    const { verificationEventRepository, adminActionRepository, moderationOutcomeRepository } =
      getContext();

    const guildId = 'guild-captcha-release-resume';
    const userId = 'user-captcha-release-resume';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    const input = {
      verificationEventId: verificationEvent.id,
      challengeId: 'challenge-release-resume',
      generation: 2,
      expectedCaseRevision: verificationEvent.case_revision,
    };
    const releaseCaptchaFinalization = verificationEventRepository.releaseCaptchaFinalization.bind(
      verificationEventRepository
    );
    jest
      .spyOn(verificationEventRepository, 'releaseCaptchaFinalization')
      .mockResolvedValueOnce(false)
      .mockImplementation(releaseCaptchaFinalization);
    const service = buildService();

    await expect(service.resolveCaptchaCase(member, input)).rejects.toThrow(
      `Failed to release CAPTCHA finalization for case ${verificationEvent.id}.`
    );
    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: `${CAPTCHA_FINALIZATION_ATTEMPT_PREFIX}${input.challengeId}:${input.generation}`,
      })
    );

    await expect(service.resolveCaptchaCase(member, input)).resolves.toEqual({
      status: 'resolved',
    });
    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        quarantine_attempt_id: null,
      })
    );
    await expect(adminActionRepository.findByUserAndServer(userId, guildId)).resolves.toHaveLength(
      1
    );
    await expect(
      moderationOutcomeRepository.findByVerificationEvent(verificationEvent.id)
    ).resolves.toHaveLength(1);
  });

  it('does not finalize a CAPTCHA resolution after the case is concurrently reopened', async () => {
    const {
      verificationEventRepository,
      threadManager,
      notificationManager,
      adminActionRepository,
      moderationOutcomeRepository,
    } = getContext();

    const guildId = 'guild-captcha-concurrent-reopen';
    const userId = 'user-captcha-concurrent-reopen';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    const originalFindById = verificationEventRepository.findById.bind(verificationEventRepository);
    let readCount = 0;
    jest.spyOn(verificationEventRepository, 'findById').mockImplementation(async (id) => {
      const current = await originalFindById(id);
      readCount += 1;
      if (readCount === 2 && current?.status === VerificationStatus.VERIFIED) {
        return verificationEventRepository.reopen(id);
      }
      return current;
    });
    const service = buildService();

    await expect(
      service.resolveCaptchaCase(member, {
        challengeId: 'challenge-concurrent-reopen',
        expectedCaseRevision: verificationEvent.case_revision,
        generation: 1,
        verificationEventId: verificationEvent.id,
      })
    ).resolves.toEqual({ status: 'held', reason: 'case_changed' });

    await expect(originalFindById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        case_revision: verificationEvent.case_revision + 1,
        status: VerificationStatus.PENDING,
      })
    );
    expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
    expect(notificationManager.logActionToMessage).not.toHaveBeenCalled();
    await expect(adminActionRepository.findByUserAndServer(userId, guildId)).resolves.toHaveLength(
      0
    );
    await expect(
      moderationOutcomeRepository.findByVerificationEvent(verificationEvent.id)
    ).resolves.toHaveLength(0);
  });

  it('blocks a reopen while CAPTCHA finalization owns the case lease', async () => {
    const { adminActionService, verificationEventRepository } = getContext();

    const guildId = 'guild-captcha-finalization-lease';
    const userId = 'user-captcha-finalization-lease';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    let reopenDuringFinalization: VerificationEvent | null | undefined;
    jest
      .spyOn(adminActionService, 'getActionsForVerificationEvent')
      .mockImplementation(async () => {
        reopenDuringFinalization = await verificationEventRepository.reopen(verificationEvent.id);
        return [];
      });
    const service = buildService();

    await expect(
      service.resolveCaptchaCase(member, {
        challengeId: 'challenge-finalization-lease',
        expectedCaseRevision: verificationEvent.case_revision,
        generation: 1,
        verificationEventId: verificationEvent.id,
      })
    ).resolves.toEqual({ status: 'resolved' });

    expect(reopenDuringFinalization).toBeNull();
    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        quarantine_attempt_id: null,
        status: VerificationStatus.VERIFIED,
      })
    );
  });
});
