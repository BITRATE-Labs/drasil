import { User, type GuildMember } from 'discord.js';
import {
  CaseContainmentStatus,
  RoleQuarantineSnapshotPurpose,
  VerificationStatus,
} from '../../repositories/types';
import {
  buildMember,
  buildGuildWithMember,
  setupUserModeration,
  initialCaptchaResolution,
} from './userModerationServiceTestHarness';

describe('UserModerationService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    buildRoleQuarantine,
    registerSubject,
    registerRestrictedSubject,
  } = setupUserModeration();

  async function expectCaptchaResolution(
    guildId: string,
    userId: string,
    verificationEventId: string
  ) {
    const { threadManager, adminActionRepository } = getContext();
    expect(threadManager.resolveVerificationThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEventId }),
      VerificationStatus.VERIFIED,
      'Drasil security check'
    );
    await expect(adminActionRepository.findByUserAndServer(userId, guildId)).resolves.toHaveLength(
      1
    );
  }

  async function expectHeldAfterCaseChanged(member: GuildMember, verificationEventId: string) {
    const { roleManager } = getContext();
    const service = buildService({ moderationOutcomeService: undefined });
    await expect(
      service.resolveCaptchaCase(member, initialCaptchaResolution(verificationEventId))
    ).resolves.toEqual({ status: 'held', reason: 'case_changed' });
    expect(roleManager.removeCaseRole).toHaveBeenCalledWith(member);
  }

  it('keeps the case role when another pending case exists', async () => {
    const { roleManager, verificationEventRepository } = getContext();

    const guildId = 'guild-captcha-other-case';
    const userId = 'user-captcha-other-case';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    await createPendingCase(guildId, userId);
    const service = buildService({ moderationOutcomeService: undefined });

    await expect(
      service.resolveCaptchaCase(member, initialCaptchaResolution(verificationEvent.id))
    ).resolves.toEqual({ status: 'held', reason: 'other_pending_case' });

    expect(roleManager.removeCaseRole).not.toHaveBeenCalled();
    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.PENDING })
    );
  });

  it('fences role restoration when another case opens during CAPTCHA resolution', async () => {
    const { verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-captcha-restore-fence';
    const userId = 'user-captcha-restore-fence';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    let fenceAllowed = true;
    const roleQuarantineService = buildRoleQuarantine({
      quarantineMember: jest.fn().mockResolvedValue({
        status: 'already_active',
        mode: 'on',
        purpose: RoleQuarantineSnapshotPurpose.STANDARD_CASE,
        snapshotId: 'captcha-role-quarantine-fence',
        originalRoleIds: ['role-1'],
        plannedRoleIds: ['role-1'],
        removedRoleIds: ['role-1'],
        skippedRoles: [],
        failedRemovals: [],
      }),
      restoreMemberRoles: jest.fn().mockImplementation(async (_member, _moderator, fence) => {
        await verificationEventRepository.createFromDetection(
          null,
          guildId,
          userId,
          VerificationStatus.PENDING
        );
        fenceAllowed = (await fence?.canRestoreRole()) ?? true;
        return {
          status: 'held_pending_case',
          snapshotId: 'captcha-role-quarantine-fence',
          attemptedRoleIds: ['role-1'],
          restoredRoleIds: [],
          skippedRoles: [],
          failedRestores: [],
        };
      }),
      abandonActiveSnapshot: jest.fn(),
    });
    const service = buildService({ roleQuarantineService });

    await expect(
      service.resolveCaptchaCase(member, {
        challengeId: 'challenge-restore-fence',
        expectedCaseRevision: verificationEvent.case_revision,
        generation: 1,
        verificationEventId: verificationEvent.id,
      })
    ).resolves.toEqual({ status: 'held', reason: 'other_pending_case' });

    expect(fenceAllowed).toBe(false);
    expect(roleManager.assignCaseRole).toHaveBeenCalledWith(member);
    expect(roleQuarantineService.quarantineMember).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ status: VerificationStatus.PENDING }),
      expect.objectContaining({ id: 'drasil:captcha' })
    );
    await expectCaptchaResolution(guildId, userId, verificationEvent.id);
  });

  it('does not overwrite pending member state when a case opens at the final write', async () => {
    const { serverMemberRepository, verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-captcha-final-member-fence';
    const userId = 'user-captcha-final-member-fence';
    const member = buildMember(guildId, userId);
    await registerRestrictedSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    jest
      .spyOn(serverMemberRepository, 'markVerifiedIfNoPendingCase')
      .mockImplementationOnce(async () => {
        await verificationEventRepository.createFromDetection(
          null,
          guildId,
          userId,
          VerificationStatus.PENDING
        );
        return null;
      });
    const roleQuarantineService = buildRoleQuarantine({
      quarantineMember: jest.fn().mockResolvedValue({
        status: 'quarantined',
        mode: 'on',
        purpose: RoleQuarantineSnapshotPurpose.STANDARD_CASE,
        snapshotId: 'captcha-final-write-quarantine',
        originalRoleIds: ['role-restored-before-race'],
        plannedRoleIds: ['role-restored-before-race'],
        removedRoleIds: ['role-restored-before-race'],
        skippedRoles: [],
        failedRemovals: [],
      }),
      restoreMemberRoles: jest.fn().mockResolvedValue({
        status: 'restored',
        snapshotId: 'captcha-final-write-quarantine',
        attemptedRoleIds: ['role-restored-before-race'],
        restoredRoleIds: ['role-restored-before-race'],
        skippedRoles: [],
        failedRestores: [],
      }),
      abandonActiveSnapshot: jest.fn(),
    });
    const service = buildService({ roleQuarantineService });

    await expect(
      service.resolveCaptchaCase(member, {
        challengeId: 'challenge-final-member-fence',
        expectedCaseRevision: verificationEvent.case_revision,
        generation: 1,
        verificationEventId: verificationEvent.id,
      })
    ).resolves.toEqual({ status: 'held', reason: 'other_pending_case' });

    expect(roleManager.assignCaseRole).toHaveBeenCalledWith(member);
    expect(roleQuarantineService.quarantineMember).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ status: VerificationStatus.PENDING }),
      expect.objectContaining({ id: 'drasil:captcha' })
    );
    await expect(serverMemberRepository.findByServerAndUser(guildId, userId)).resolves.toEqual(
      expect.objectContaining({
        case_role_active: true,
        verification_status: VerificationStatus.PENDING,
      })
    );
    await expectCaptchaResolution(guildId, userId, verificationEvent.id);
  });

  it('restores the case role when the expected-revision completion loses a race', async () => {
    const { verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-captcha-race';
    const userId = 'user-captcha-race';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    jest.spyOn(verificationEventRepository, 'completeCaptchaVerification').mockResolvedValue(null);
    await expectHeldAfterCaseChanged(member, verificationEvent.id);
    expect(roleManager.assignCaseRole).toHaveBeenCalledWith(member);
  });

  it('restores the case role when CAPTCHA completion throws before committing', async () => {
    const { verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-captcha-commit-error';
    const userId = 'user-captcha-commit-error';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    jest
      .spyOn(verificationEventRepository, 'completeCaptchaVerification')
      .mockRejectedValue(new Error('Database unavailable'));
    const service = buildService({ moderationOutcomeService: undefined });

    await expect(
      service.resolveCaptchaCase(member, initialCaptchaResolution(verificationEvent.id))
    ).rejects.toThrow('Database unavailable');

    expect(roleManager.removeCaseRole).toHaveBeenCalledWith(member);
    expect(roleManager.assignCaseRole).toHaveBeenCalledWith(member);
  });

  it('does not restore the case role when another resolution wins the race', async () => {
    const { verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-captcha-terminal-race';
    const userId = 'user-captcha-terminal-race';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    jest
      .spyOn(verificationEventRepository, 'completeCaptchaVerification')
      .mockImplementation(async () => {
        await verificationEventRepository.update(verificationEvent.id, {
          resolved_at: new Date(),
          resolved_by: 'moderator-1',
          status: VerificationStatus.VERIFIED,
        });
        return null;
      });
    await expectHeldAfterCaseChanged(member, verificationEvent.id);
    expect(roleManager.assignCaseRole).not.toHaveBeenCalled();
  });

  it('does not resolve a case while account containment is in progress', async () => {
    const { verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-quarantine-in-progress';
    const userId = 'user-quarantine-in-progress';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    await verificationEventRepository.update(verificationEvent.id, {
      containment_status: CaseContainmentStatus.IN_PROGRESS,
    });
    const service = buildService();

    const moderator = { id: 'moderator-1' } as User;
    await expect(service.verifyUser(member, moderator)).rejects.toThrow(
      'Account quarantine is currently in progress'
    );
    await expect(service.kickUser(member, 'Kick requested', moderator)).rejects.toThrow(
      'Account quarantine is currently in progress'
    );
    await expect(service.banUser(member, 'Ban requested', moderator)).rejects.toThrow(
      'Account quarantine is currently in progress'
    );
    await expect(
      service.closeCaseNoAction(buildGuildWithMember(guildId, member), userId, moderator)
    ).rejects.toThrow('Account quarantine is currently in progress');
    await expect(
      service.resolveCaptchaCase(member, {
        challengeId: 'challenge-containment-race',
        expectedCaseRevision: verificationEvent.case_revision,
        generation: 1,
        verificationEventId: verificationEvent.id,
      })
    ).resolves.toEqual({ status: 'held', reason: 'case_changed' });

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
      })
    );
    expect(roleManager.removeCaseRole).not.toHaveBeenCalled();
    expect(member.kick).not.toHaveBeenCalled();
    expect(member.ban).not.toHaveBeenCalled();
  });
});
