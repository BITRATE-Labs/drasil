import { User, type GuildMember } from 'discord.js';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
} from '../../repositories/types';
import {
  CASE_ROLE_RELEASE_ATTEMPT_PREFIX,
  CASE_ROLE_RELEASE_LEASE_MS,
} from '../../utils/caseRoleRelease';
import { buildMember, setupUserModeration } from './userModerationServiceTestHarness';

describe('UserModerationService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    registerSubject,
    createParkedCase,
    createIncompleteCase,
  } = setupUserModeration();

  function expectClaimWhenRoleIsRemoved(eventId: string) {
    const { roleManager, verificationEventRepository } = getContext();
    roleManager.removeCaseRole.mockImplementation(async () => {
      const claimedEvent = await verificationEventRepository.findById(eventId);
      expect(claimedEvent?.quarantine_attempt_id).toEqual(
        expect.stringMatching(`^${CASE_ROLE_RELEASE_ATTEMPT_PREFIX}`)
      );
      return true;
    });
  }

  async function expectQuarantineRelease(member: GuildMember, verificationEventId: string) {
    const { verificationEventRepository } = getContext();
    expectClaimWhenRoleIsRemoved(verificationEventId);
    const service = buildService();
    await expect(service.verifyUser(member, { id: 'moderator-verify' } as User)).resolves.toBe(
      true
    );
    await expect(verificationEventRepository.findById(verificationEventId)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.VERIFIED, quarantine_attempt_id: null })
    );
  }

  it('keeps a parked quarantine pending when case-role removal fails during verification', async () => {
    const { verificationEventRepository, roleManager, threadManager } = getContext();

    const guildId = 'guild-verify-case-role-failure';
    const userId = 'user-verify-case-role-failure';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createParkedCase(guildId, userId);
    roleManager.removeCaseRole.mockResolvedValue(false);
    const service = buildService();

    await expect(service.verifyUser(member, { id: 'moderator-verify' } as User)).rejects.toThrow(
      'Failed to remove case role'
    );

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        case_kind: CaseKind.COMPROMISED_ACCOUNT,
        attention_state: CaseAttentionState.PARKED,
        containment_status: CaseContainmentStatus.CONTAINED,
        parked_by: 'moderator-parked',
      })
    );
    expect(threadManager.resolveVerificationThread).not.toHaveBeenCalled();
  });

  it('claims a parked quarantine before removing the case role for verification', async () => {
    const guildId = 'guild-verify-release-claim';
    const userId = 'user-verify-release-claim';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createParkedCase(guildId, userId);
    await expectQuarantineRelease(member, verificationEvent.id);
  });

  it('claims an incomplete quarantine before removing the case role for verification', async () => {
    const guildId = 'guild-verify-incomplete-release-claim';
    const userId = 'user-verify-incomplete-release-claim';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createIncompleteCase(guildId, userId);
    await expectQuarantineRelease(member, verificationEvent.id);
  });

  it('removes the persisted quarantine role after the configured role changes', async () => {
    const { verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-verify-persisted-role';
    const userId = 'user-verify-persisted-role';
    const member = buildMember(guildId, userId);
    member.roles.cache.set('original-case-role', { id: 'original-case-role' } as any);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    await verificationEventRepository.update(verificationEvent.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
      quarantine_case_role_id: 'original-case-role',
      parked_at: new Date('2026-08-18T09:00:00.000Z'),
      parked_by: 'moderator-parked',
    });
    const service = buildService();

    await expect(service.verifyUser(member, { id: 'moderator-verify' } as User)).resolves.toBe(
      true
    );

    expect(roleManager.removeCaseRole).toHaveBeenCalledWith(member, 'original-case-role');
    expect(roleManager.removeCaseRole).not.toHaveBeenCalledWith(member);
  });

  it('restores containment without partially resolving duplicate cases when persistence fails', async () => {
    const { verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-verify-persistence-failure';
    const userId = 'user-verify-persistence-failure';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    const duplicateEvent = await createPendingCase(guildId, userId);
    const parkedAt = new Date('2026-08-18T09:00:00.000Z');
    await verificationEventRepository.update(verificationEvent.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
      parked_at: parkedAt,
      parked_by: 'moderator-parked',
    });
    jest.spyOn(verificationEventRepository, 'completeVerificationRelease').mockResolvedValue(null);
    const service = buildService();

    await expect(service.verifyUser(member, { id: 'moderator-verify' } as User)).rejects.toThrow(
      'Failed to atomically update verification events'
    );

    expect(roleManager.assignCaseRole).toHaveBeenCalledWith(member);
    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        attention_state: CaseAttentionState.PARKED,
        containment_status: CaseContainmentStatus.CONTAINED,
        quarantine_attempt_id: null,
        parked_at: parkedAt,
        parked_by: 'moderator-parked',
      })
    );
    await expect(verificationEventRepository.findById(duplicateEvent.id)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.PENDING })
    );
  });

  it('does not clear another moderator release claim', async () => {
    const { verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-verify-concurrent-release';
    const userId = 'user-verify-concurrent-release';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createParkedCase(guildId, userId);
    await verificationEventRepository.claimCaseRoleRelease(
      verificationEvent.id,
      guildId,
      userId,
      `${CASE_ROLE_RELEASE_ATTEMPT_PREFIX}other-moderator`,
      new Date(Date.now() - CASE_ROLE_RELEASE_LEASE_MS)
    );
    const service = buildService();

    await expect(service.verifyUser(member, { id: 'moderator-verify' } as User)).rejects.toThrow(
      'Account quarantine is currently in progress'
    );

    expect(roleManager.removeCaseRole).not.toHaveBeenCalled();
    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.PENDING,
        quarantine_attempt_id: `${CASE_ROLE_RELEASE_ATTEMPT_PREFIX}other-moderator`,
      })
    );
  });

  it('blocks a kick while verification owns the release claim', async () => {
    const { roleManager } = getContext();

    const guildId = 'guild-verify-release-fence';
    const userId = 'user-verify-release-fence';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    await createParkedCase(guildId, userId);
    const service = buildService();
    roleManager.removeCaseRole.mockImplementation(async () => {
      await expect(
        service.kickUser(member, 'concurrent kick', { id: 'moderator-kick' } as User)
      ).rejects.toThrow('Account quarantine is currently in progress');
      return true;
    });

    await expect(service.verifyUser(member, { id: 'moderator-verify' } as User)).resolves.toBe(
      true
    );

    expect(member.kick).not.toHaveBeenCalled();
  });

  it('does not overwrite a terminal outcome that wins the release race', async () => {
    const { verificationEventRepository, roleManager } = getContext();

    const guildId = 'guild-verify-terminal-race';
    const userId = 'user-verify-terminal-race';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createParkedCase(guildId, userId);
    roleManager.removeCaseRole.mockImplementation(async () => {
      await verificationEventRepository.update(
        verificationEvent.id,
        {
          status: VerificationStatus.BANNED,
          resolved_by: 'moderator-ban',
          resolved_at: new Date(),
        },
        { allowQuarantineOverride: true }
      );
      return true;
    });
    const service = buildService();

    await expect(service.verifyUser(member, { id: 'moderator-verify' } as User)).rejects.toThrow(
      'Failed to atomically update verification events'
    );

    expect(roleManager.assignCaseRole).not.toHaveBeenCalled();
    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.BANNED,
        resolved_by: 'moderator-ban',
      })
    );
  });

  it('reclaims an expired release lease after a crashed verification attempt', async () => {
    const { verificationEventRepository } = getContext();

    const guildId = 'guild-verify-expired-release';
    const userId = 'user-verify-expired-release';
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createParkedCase(guildId, userId);
    const staleLease = new Date(Date.now() - CASE_ROLE_RELEASE_LEASE_MS - 1);
    await verificationEventRepository.claimCaseRoleRelease(
      verificationEvent.id,
      guildId,
      userId,
      `${CASE_ROLE_RELEASE_ATTEMPT_PREFIX}crashed-moderator`,
      new Date(0)
    );
    await verificationEventRepository.update(verificationEvent.id, {
      quarantine_lease_renewed_at: staleLease,
    });
    const service = buildService();

    await expect(service.verifyUser(member, { id: 'moderator-retry' } as User)).resolves.toBe(true);

    await expect(verificationEventRepository.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        status: VerificationStatus.VERIFIED,
        quarantine_attempt_id: null,
        quarantine_lease_renewed_at: null,
      })
    );
  });
});
