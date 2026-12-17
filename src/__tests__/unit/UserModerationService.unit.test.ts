import { trapFixture, trapMember } from '../fakes/trapMember';
import type { IRoleGateService } from '../../services/RoleGateService';
import * as readiness from '../../services/captcha/readiness';
import { User } from 'discord.js';
import {
  AdminActionType,
  CaptchaChallengeStatus,
  ModerationOutcomeSource,
  ModerationOutcomeType,
  VerificationStatus,
} from '../../repositories/types';
import type { IModerationQueueService } from '../../services/ModerationQueueService';
import type { IRoleQuarantineService } from '../../services/RoleQuarantineService';
import type { ICaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { buildMember, setupUserModeration } from './userModerationServiceTestHarness';
import { expectCaseResolution } from '../fakes/moderationAssertions';

function buildTrapReview(scenario: string, trap: ReturnType<typeof trapFixture>) {
  const review = jest.fn().mockResolvedValue({ outcome: 'restore', binding: trap });
  if (scenario === 'stale before gate') review.mockResolvedValueOnce({ outcome: 'staff' });
  if (scenario === 'stale after gate')
    review
      .mockResolvedValueOnce({ outcome: 'restore', binding: trap })
      .mockResolvedValueOnce({ outcome: 'staff' });
  return review;
}

describe('UserModerationService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    createDetection,
    buildRoleQuarantine,
    registerSubject,
    registerRestrictedSubject,
    createDetectedCase,
    restoredQuarantine,
    expectSingleOutcome,
  } = setupUserModeration();

  it('rejects an unsafe grant before quarantine or successful membership state', async () => {
    const { serverRepository, userRepository, roleManager, serverMemberRepository } = getContext();

    const member = buildMember('guild-safety', 'user-safety');
    await serverRepository.getOrCreateServer(member.guild.id);
    await userRepository.getOrCreateUser(member.id, 'test-user');
    const detection = await createDetection(member.guild.id, member.id);
    await createPendingCase(member.guild.id, member.id, detection.id);
    const quarantine = { quarantineMember: jest.fn() };
    const unsafeRoles = {
      ...roleManager,
      assertSafeCaseRole: jest.fn().mockRejectedValue(new Error('Unsafe case role')),
    };
    const service = buildService({
      roleManager: unsafeRoles,
      moderationOutcomeService: undefined,
      roleQuarantineService: quarantine as unknown as IRoleQuarantineService,
    });
    await expect(service.applyCaseRole(member)).rejects.toThrow('Unsafe case role');
    expect(quarantine.quarantineMember).not.toHaveBeenCalled();
    expect(roleManager.assignCaseRole).not.toHaveBeenCalled();
    expect(await serverMemberRepository.findByServerAndUser(member.guild.id, member.id)).toBeNull();
  });

  it.each([
    'clean',
    'permission',
    'role grant',
    'gate failed',
    'stale before gate',
    'stale after gate',
    'stale commit',
    'failed compensation',
    'snapshot',
  ] as const)(
    'executes only the pinned trap release and preserves the restriction for %s',
    async (scenario) => {
      const { serverRepository, userRepository, verificationEventRepository, roleManager } =
        getContext();

      jest.spyOn(readiness, 'isBotCaptchaMethodConfigured').mockReturnValue(true);
      const trap = trapFixture();
      await serverRepository.getOrCreateServer(trap.serverId);
      await userRepository.getOrCreateUser(trap.userId, 'example');
      const event = await createPendingCase(trap.serverId, trap.userId, trap.detectionId);
      await verificationEventRepository.setThreadIdentity(event.id, trap.threadId, 'verification', {
        trap_case_role_id: trap.caseRoleId,
        user_snapshot: { id: trap.userId, joined_at: trap.joinedAt },
      });
      trap.verificationEventId = event.id;
      trap.snapshotId = scenario === 'snapshot' ? 'quarantine-1' : null;
      const { member, held, permission, roles } = trapMember(trap);
      if (scenario === 'permission') permission.mockReturnValue(false);
      const review = buildTrapReview(scenario, trap);
      const gate = {
        previewResolution: jest.fn().mockResolvedValue({
          enabled: true,
          shouldRemoveHoneypot: true,
          honeypotRole: {
            roleId: trap.roleId,
            exists: true,
            current: !trap.snapshotId,
            quarantined: !!trap.snapshotId,
          },
          activeSnapshotId: trap.snapshotId,
          shouldAddMemberAccess: scenario === 'role grant',
          memberAccessRole: null,
          warnings: [],
        }),
        applyResolution: jest.fn().mockImplementation(async () => {
          expect((await verificationEventRepository.findById(event.id))?.metadata).toMatchObject({
            trap_release: {
              case_id: event.id,
              challenge_id: 'challenge-1',
              generation: 1,
              attempt_id: expect.any(String),
            },
          });
          if (scenario !== 'gate failed') held.delete(trap.roleId);
          return {
            applied: true,
            warnings: [],
            results: [
              {
                operation: 'remove_honeypot',
                roleId: trap.roleId,
                status:
                  scenario === 'gate failed'
                    ? 'failed'
                    : trap.snapshotId
                      ? 'kept_removed_by_quarantine'
                      : 'removed',
              },
            ],
          };
        }),
      };
      const quarantine = buildRoleQuarantine({
        abandonActiveSnapshot: jest.fn(),
        restoreMemberRoles: jest.fn().mockResolvedValue({
          status: 'restored',
          snapshotId: trap.snapshotId,
          attemptedRoleIds: [trap.roleId],
          restoredRoleIds: [],
          skippedRoles: [],
          failedRestores: [],
        }),
      });
      const service = buildService({
        captchaChallengeRepository: {
          reviewTrapCheck: review,
        } as unknown as ICaptchaChallengeRepository,
        roleGateService: gate as unknown as IRoleGateService,
        roleQuarantineService: quarantine,
      });
      roleManager.removeCaseRole.mockImplementation(async () => {
        expect(held.has(trap.roleId)).toBe(false);
        return held.delete(trap.caseRoleId);
      });
      roleManager.assignCaseRole.mockImplementation(async () => {
        if (scenario === 'failed compensation') return false;
        held.set(trap.caseRoleId, roles.get(trap.caseRoleId)!);
        return true;
      });
      const commit = jest.spyOn(verificationEventRepository, 'completeCaptchaVerification');
      if (scenario === 'stale commit' || scenario === 'failed compensation')
        commit.mockResolvedValueOnce(null);
      const result = await service.resolveCaptchaCase(member, {
        trap,
        verificationEventId: event.id,
        challengeId: 'challenge-1',
        generation: 1,
        expectedCaseRevision: 0,
      });
      expect(member.roles.add).not.toHaveBeenCalled();
      if (scenario === 'clean' || scenario === 'snapshot') {
        expect(result).toEqual({ status: 'resolved' });
        expect(commit).toHaveBeenCalledWith(expect.objectContaining({ trap }));
        expect(roleManager.removeCaseRole).toHaveBeenCalledWith(member, trap.caseRoleId);
        expect(quarantine.restoreMemberRoles).not.toHaveBeenCalled();
      } else {
        expect(result.status).toBe('held');
        if (scenario === 'stale commit' || scenario === 'failed compensation') {
          expect(roleManager.assignCaseRole).toHaveBeenCalledWith(member, trap.caseRoleId, {
            verificationChannelId: trap.verificationChannelId,
          });
          expect(held.has(trap.caseRoleId)).toBe(scenario === 'stale commit');
          expect(result.reason).toBe(
            scenario === 'failed compensation' ? 'trap_compensation_failed' : 'trap_check_held'
          );
        } else {
          expect(roleManager.removeCaseRole).not.toHaveBeenCalled();
          expect(commit).not.toHaveBeenCalled();
        }
        if (
          scenario === 'permission' ||
          scenario === 'role grant' ||
          scenario === 'stale before gate'
        )
          expect(gate.applyResolution).not.toHaveBeenCalled();
        if (scenario === 'permission') expect(result.reason).toBe('trap_role_review');
      }
    }
  );

  it('verifies a user and records admin action', async () => {
    const {
      verificationEventRepository,
      serverMemberRepository,
      adminActionRepository,
      roleManager,
      threadManager,
      notificationManager,
    } = getContext();

    const guildId = 'guild-verify';
    const userId = 'user-verify';
    const moderator = { id: 'mod-verify' } as User;
    const member = buildMember(guildId, userId);

    await registerSubject(guildId, userId);

    const { detectionEvent, verificationEvent } = await createDetectedCase(guildId, userId);
    const service = buildService();

    await service.verifyUser(member, moderator);

    const updatedEvent = await verificationEventRepository.findById(verificationEvent.id);
    expect(updatedEvent?.status).toBe(VerificationStatus.VERIFIED);
    expect(updatedEvent?.resolved_by).toBe(moderator.id);
    expect(updatedEvent?.resolved_at).not.toBeNull();

    const serverMember = await serverMemberRepository.findByServerAndUser(guildId, userId);
    expect(serverMember?.verification_status).toBe(VerificationStatus.VERIFIED);
    expect(serverMember?.case_role_active).toBe(false);

    const adminActions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(adminActions).toHaveLength(1);
    expect(adminActions[0].action_type).toBe(AdminActionType.VERIFY);

    await expectSingleOutcome(guildId, userId, {
      outcome_type: ModerationOutcomeType.VERIFIED,
      source: ModerationOutcomeSource.DRASIL,
      actor_id: moderator.id,
      verification_event_id: verificationEvent.id,
      detection_event_id: detectionEvent.id,
    });

    expect(roleManager.removeCaseRole).toHaveBeenCalled();
    expectCaseResolution(
      { threadManager, verificationEvent, moderator, notificationManager },
      VerificationStatus.VERIFIED
    );
  });

  it('shows a cancelled browser check when another moderation action resolves the case', async () => {
    const { notificationManager } = getContext();

    const guildId = 'guild-captcha-cancel-presentation';
    const userId = 'user-captcha-cancel-presentation';
    const moderator = { id: 'mod-captcha-cancel-presentation' } as User;
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    const cancelledChallenge = {
      id: 'challenge-cancelled',
      verification_event_id: verificationEvent.id,
      status: CaptchaChallengeStatus.CANCELLED,
    };
    const captchaChallenges = {
      cancelPendingForCase: jest.fn().mockResolvedValue(true),
      findByCaseId: jest.fn().mockResolvedValue(cancelledChallenge),
    } as unknown as jest.Mocked<ICaptchaChallengeRepository>;
    const service = buildService({ captchaChallengeRepository: captchaChallenges });

    await service.verifyUser(member, moderator);

    expect(captchaChallenges.cancelPendingForCase).toHaveBeenCalledWith(verificationEvent.id);
    expect(notificationManager.updateCaptchaChallengePresentation).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      cancelledChallenge
    );
  });

  it('restores quarantined roles when verifying a user', async () => {
    const { roleManager, verificationEventRepository, adminActionRepository } = getContext();

    const guildId = 'guild-verify-restore-roles';
    const userId = 'user-verify-restore-roles';
    const moderator = { id: 'mod-verify-restore' } as User;
    const member = buildMember(guildId, userId);
    const roleQuarantineService = restoredQuarantine('role-quarantine-1');

    await registerRestrictedSubject(guildId, userId);
    const { verificationEvent } = await createDetectedCase(guildId, userId);

    const service = buildService({ roleQuarantineService });

    await service.verifyUser(member, moderator);

    expect(roleQuarantineService.restoreMemberRoles).toHaveBeenCalledWith(member, moderator);
    expect(roleManager.removeCaseRole.mock.invocationCallOrder[0]).toBeLessThan(
      roleQuarantineService.restoreMemberRoles.mock.invocationCallOrder[0]
    );
    const updatedEvent = await verificationEventRepository.findById(verificationEvent.id);
    expect(updatedEvent?.metadata).toEqual(
      expect.objectContaining({
        role_quarantine: expect.objectContaining({
          restore: expect.objectContaining({ restored_role_count: 1 }),
        }),
      })
    );
    const adminActions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(adminActions[0].metadata).toEqual(
      expect.objectContaining({
        role_quarantine: expect.objectContaining({ restored_role_count: 1 }),
      })
    );
  });

  it('verifies a user when live queue cleanup fails', async () => {
    const { verificationEventRepository, adminActionRepository } = getContext();

    const guildId = 'guild-verify-queue-fails';
    const userId = 'user-verify-queue-fails';
    const moderator = { id: 'mod-verify-queue-fails' } as User;
    const member = buildMember(guildId, userId);

    await registerSubject(guildId, userId);
    const { verificationEvent } = await createDetectedCase(guildId, userId);
    const moderationQueueService = {
      deleteCaseMirror: jest.fn().mockRejectedValue(new Error('queue unavailable')),
      deleteCaseAttention: jest.fn().mockRejectedValue(new Error('attention unavailable')),
    } as unknown as IModerationQueueService;
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const service = buildService({ moderationQueueService });

    try {
      await expect(service.verifyUser(member, moderator)).resolves.toBe(true);
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining(`Failed to delete case ${verificationEvent.id}`),
        expect.any(Error)
      );
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining(`Failed to delete case attention for ${verificationEvent.id}`),
        expect.any(Error)
      );
    } finally {
      consoleWarn.mockRestore();
    }

    const updatedEvent = await verificationEventRepository.findById(verificationEvent.id);
    expect(updatedEvent?.status).toBe(VerificationStatus.VERIFIED);
    const adminActions = await adminActionRepository.findByUserAndServer(userId, guildId);
    expect(adminActions).toHaveLength(1);
    expect(adminActions[0].action_type).toBe(AdminActionType.VERIFY);
    expect(moderationQueueService.deleteCaseMirror).toHaveBeenCalledWith(verificationEvent.id);
    expect(moderationQueueService.deleteCaseAttention).toHaveBeenCalledWith(verificationEvent.id);
  });
});
