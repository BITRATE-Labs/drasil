import { CaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { ModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaptchaChallengeStatus,
  CaseContainmentStatus,
  CaseKind,
  ModerationActionRequestType,
  VerificationStatus,
} from '../../repositories/types';
import { CAPTCHA_FINALIZATION_ATTEMPT_PREFIX } from '../../utils/caseRoleRelease';
import {
  setupCaptchaChallenges,
  describeIntegration,
} from './captchaChallengeRepositoryTestHarness';

describeIntegration('CaptchaChallengeRepository (integration)', () => {
  const {
    getContext,
    createCase,
    challengeInput,
    automaticJoinChallenge,
    enableAutomaticCaptchaResolution,
    enableManualCaptcha,
    markPassed,
    completionForChallenge,
  } = setupCaptchaChallenges();

  it('refuses a bypass when the bound case is no longer pending', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-bypass-closed-case',
      'user-captcha-bypass-closed-case'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableManualCaptcha(verification.server_id);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'bypass-closed-case-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await prisma.verification_events.update({
      where: { id: verification.id },
      data: {
        resolved_at: new Date(),
        resolved_by: 'moderator-2',
        status: VerificationStatus.VERIFIED,
      },
    });

    await expect(
      challenges.bypass(challenge.id, challenge.generation, 'moderator-1', 'Reviewed manually')
    ).resolves.toBeNull();
    await expect(prisma.captcha_challenge_bypasses.count()).resolves.toBe(0);
    await expect(challenges.findById(challenge.id)).resolves.toEqual(
      expect.objectContaining({ status: CaptchaChallengeStatus.PENDING })
    );
  });

  it('rejects a bypass after the mode-off sweep cancels its challenge', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-bypass-disabled',
      'user-captcha-bypass-disabled'
    );
    const servers = new ServerRepository(prisma);
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableManualCaptcha(verification.server_id);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'bypass-disabled-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await servers.updateSettings(
      verification.server_id,
      { captcha_mode: 'off' },
      { turnstile: true, discord_image: true }
    );
    await challenges.cancelPendingForDisabledServers(10);

    await expect(
      challenges.bypass(challenge.id, challenge.generation, 'moderator-1', 'Reviewed manually')
    ).resolves.toBeNull();
    await expect(prisma.captcha_challenge_bypasses.count()).resolves.toBe(0);
    await expect(challenges.findById(challenge.id)).resolves.toEqual(
      expect.objectContaining({ status: CaptchaChallengeStatus.CANCELLED })
    );
  });

  it('rejects a bypass after the case becomes a compromised-account case', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-bypass-compromised',
      'user-captcha-bypass-compromised'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'bypass-compromised-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await prisma.verification_events.update({
      where: { id: verification.id },
      data: { case_kind: CaseKind.COMPROMISED_ACCOUNT },
    });

    await expect(
      challenges.bypass(challenge.id, challenge.generation, 'moderator-1', 'Reviewed manually')
    ).resolves.toBeNull();
    await expect(challenges.findById(challenge.id)).resolves.toEqual(
      expect.objectContaining({ status: CaptchaChallengeStatus.PENDING })
    );
  });

  it('rejects a bypass while CAPTCHA attention is being delivered', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-bypass-attention',
      'user-captcha-bypass-attention'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'bypass-attention-hash',
        expiresAt: new Date(Date.now() - 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await challenges.expirePending(new Date(), 10);
    await requests.enqueue({
      serverId: verification.server_id,
      actionType: ModerationActionRequestType.NOTIFY_CAPTCHA_ATTENTION,
      actorId: 'drasil:captcha',
      actorSurface: 'captcha',
      targetUserId: verification.user_id,
      verificationEventId: verification.id,
      idempotencyKey: `captcha:attention:${challenge.id}:${challenge.generation}:expired`,
      metadata: {
        challenge_id: challenge.id,
        generation: challenge.generation,
        reason: 'expired',
      },
    });
    await expect(requests.claimNext()).resolves.toEqual(
      expect.objectContaining({ idempotency_key: expect.stringContaining(':expired') })
    );

    await expect(
      challenges.bypass(challenge.id, challenge.generation, 'moderator-1', 'Reviewed manually')
    ).resolves.toBeNull();
    await expect(challenges.findById(challenge.id)).resolves.toEqual(
      expect.objectContaining({ status: CaptchaChallengeStatus.EXPIRED })
    );
  });

  it('rediscovers a failed bypass presentation until it completes', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-bypass-presentation',
      'user-captcha-bypass-presentation'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'bypass-presentation-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await challenges.bypass(challenge.id, challenge.generation, 'moderator-1', 'Reviewed manually');
    const requestInput = {
      serverId: verification.server_id,
      actionType: ModerationActionRequestType.NOTIFY_CAPTCHA_ATTENTION,
      actorId: 'drasil:captcha',
      actorSurface: 'captcha',
      targetUserId: verification.user_id,
      verificationEventId: verification.id,
      idempotencyKey: `captcha:presentation:${challenge.id}:${challenge.generation}:bypassed`,
      metadata: {
        challenge_id: challenge.id,
        generation: challenge.generation,
        reason: 'bypassed',
      },
    };

    await expect(challenges.findBypassedNeedingPresentation(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const queued = await requests.enqueue(requestInput);
    await expect(challenges.findBypassedNeedingPresentation(10)).resolves.toEqual([]);
    await requests.fail(queued.id, 'Discord unavailable');
    await expect(challenges.findBypassedNeedingPresentation(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const requeued = await requests.enqueue(requestInput);
    await requests.complete(requeued.id, { presented: true });
    await expect(challenges.findBypassedNeedingPresentation(10)).resolves.toEqual([]);
  });

  it('rediscovers a failed CAPTCHA pass application until it completes', async () => {
    const { prisma } = getContext();

    // Production completion and failure ordering both use the database clock.
    async function recordPass(id: string, secondsAgo: number): Promise<void> {
      await prisma.$executeRaw`
        UPDATE captcha_challenges
        SET status='passed', passed_at=now() - ${secondsAgo} * interval '1 second',
          updated_at=now() - ${secondsAgo} * interval '1 second'
        WHERE id=${id}::uuid
      `;
    }
    const { verification } = await createCase(
      'guild-captcha-pass-recovery',
      'user-captcha-pass-recovery'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'pass-recovery-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await recordPass(challenge.id, 2);
    const requestInput = {
      serverId: verification.server_id,
      actionType: ModerationActionRequestType.APPLY_CAPTCHA_PASS,
      actorId: 'drasil:captcha',
      actorSurface: 'captcha',
      targetUserId: verification.user_id,
      verificationEventId: verification.id,
      idempotencyKey: `captcha:apply:${challenge.id}:${challenge.generation}`,
      metadata: {
        challenge_id: challenge.id,
        expected_case_revision: challenge.case_revision_at_issue,
        generation: challenge.generation,
      },
    };

    await expect(challenges.findPassedNeedingApplication(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const queued = await requests.enqueue(requestInput);
    await expect(challenges.findPassedNeedingApplication(10)).resolves.toEqual([]);
    const { verification: newerVerification } = await createCase(
      'guild-captcha-pass-recovery-newer',
      'user-captcha-pass-recovery-newer'
    );
    const newerChallenge = await challenges.create(
      challengeInput(newerVerification, {
        tokenHash: 'pass-recovery-newer-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await recordPass(newerChallenge.id, 1);
    await requests.fail(queued.id, 'Worker interrupted');
    await expect(challenges.findPassedNeedingApplication(1)).resolves.toEqual([
      expect.objectContaining({ id: newerChallenge.id }),
    ]);
    const newerRequest = await requests.enqueue({
      ...requestInput,
      serverId: newerVerification.server_id,
      targetUserId: newerVerification.user_id,
      verificationEventId: newerVerification.id,
      idempotencyKey: `captcha:apply:${newerChallenge.id}:${newerChallenge.generation}`,
      metadata: {
        challenge_id: newerChallenge.id,
        expected_case_revision: newerChallenge.case_revision_at_issue,
        generation: newerChallenge.generation,
      },
    });
    await requests.complete(newerRequest.id, { applied: true });
    await expect(challenges.findPassedNeedingApplication(1)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const requeued = await requests.enqueue(requestInput);
    await requests.complete(requeued.id, { applied: true });
    await expect(challenges.findPassedNeedingApplication(10)).resolves.toEqual([]);
  });

  it('invalidates a passed generation when its resolved case is reopened', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-reopen-revision',
      'user-captcha-reopen-revision'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const verifications = new VerificationEventRepository(prisma);
    await enableAutomaticCaptchaResolution(verification.server_id);
    const challenge = await challenges.create(
      automaticJoinChallenge(verification, 'reopen-revision-hash')
    );
    await markPassed(challenge.id);
    const completion = completionForChallenge(verification, challenge);

    await expect(verifications.completeCaptchaVerification(completion)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.VERIFIED })
    );
    await expect(verifications.reopen(verification.id)).resolves.toEqual(
      expect.objectContaining({
        case_revision: verification.case_revision + 1,
        status: VerificationStatus.PENDING,
      })
    );
    await expect(verifications.completeCaptchaVerification(completion)).resolves.toBeNull();
  });

  it('serializes CAPTCHA finalization against case reopen', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-finalization-lease',
      'user-captcha-finalization-lease'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const verifications = new VerificationEventRepository(prisma);
    await enableAutomaticCaptchaResolution(verification.server_id);
    const challenge = await challenges.create(
      automaticJoinChallenge(verification, 'finalization-lease-hash')
    );
    await markPassed(challenge.id);
    const completion = completionForChallenge(verification, challenge);
    const completed = await verifications.completeCaptchaVerification(completion);
    expect(completed).toEqual(
      expect.objectContaining({
        case_revision: completion.expectedCaseRevision,
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        metadata: expect.objectContaining({
          captcha_resolution: expect.objectContaining({
            challenge_id: completion.challengeId,
            generation: completion.generation,
          }),
        }),
        quarantine_attempt_id: null,
        resolved_by: completion.resolvedBy,
        status: VerificationStatus.VERIFIED,
      })
    );
    const attemptId = `${CAPTCHA_FINALIZATION_ATTEMPT_PREFIX}integration`;

    await expect(
      verifications.claimCaptchaFinalization(completion, attemptId, new Date(0))
    ).resolves.toEqual(
      expect.objectContaining({
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
      })
    );
    await expect(
      verifications.claimCaptchaFinalization(completion, attemptId, new Date(0))
    ).resolves.toEqual(
      expect.objectContaining({
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: attemptId,
      })
    );
    await expect(
      verifications.claimCaptchaFinalization(
        completion,
        `${CAPTCHA_FINALIZATION_ATTEMPT_PREFIX}different`,
        new Date(0)
      )
    ).resolves.toBeNull();
    await expect(verifications.reopen(verification.id)).resolves.toBeNull();
    await expect(
      verifications.releaseCaptchaFinalization(verification.id, attemptId)
    ).resolves.toBe(true);
    await expect(verifications.reopen(verification.id)).resolves.toEqual(
      expect.objectContaining({ status: VerificationStatus.PENDING })
    );
  });
});
