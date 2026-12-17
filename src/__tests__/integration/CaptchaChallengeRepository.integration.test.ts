import { CaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { ModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaptchaChallengePassEffect,
  CaptchaProvider,
  CaptchaChallengeRequestOutcome,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaseKind,
  ModerationActionRequestType,
  VerificationStatus,
} from '../../repositories/types';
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
    orderUpdates,
  } = setupCaptchaChallenges();

  it.each([{ captcha_mode: 'off' }, { captcha_method: 'none', captcha_mode: 'suspicious_join' }])(
    'allows pending standard challenge bypass after disablement %j and preserves generation CAS',
    async (settings) => {
      const { prisma } = getContext();

      const { verification } = await createCase('guild-off-bypass', 'user-off-bypass');
      const repository = new CaptchaChallengeRepository(prisma);
      const challenge = await repository.create(
        challengeInput(verification, {
          tokenHash: 'off-test-hash',
          expiresAt: new Date(Date.now() + 60_000),
          requestedBy: 'moderator',
        })
      );
      // Isolate policy from the separate mode-off cancellation sweep.
      await prisma.servers.update({
        where: { guild_id: verification.server_id! },
        data: { settings },
      });
      expect(
        await repository.bypass(challenge.id, challenge.generation + 1, 'moderator', 'Reviewed')
      ).toBeNull();
      expect(
        await repository.bypass(challenge.id, challenge.generation, 'moderator', 'Reviewed')
      ).toMatchObject({ status: 'bypassed' });
    }
  );

  it('keeps a delivered generation recoverable until its presentation is recorded', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-presentation-recovery',
      'user-captcha-presentation-recovery'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableManualCaptcha(verification.server_id);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'presentation-recovery-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );

    await expect(challenges.recordDelivery(challenge.id, challenge.generation)).resolves.toBe(true);
    await expect(challenges.findDeliveredNeedingPresentation(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id, generation: challenge.generation }),
    ]);

    await expect(challenges.recordPresentation(challenge.id, challenge.generation)).resolves.toBe(
      true
    );
    await expect(challenges.recordPresentation(challenge.id, challenge.generation)).resolves.toBe(
      false
    );
    await expect(challenges.findDeliveredNeedingPresentation(10)).resolves.toEqual([]);
    await expect(
      prisma.captcha_challenge_requests.findUnique({
        where: {
          captcha_challenge_id_generation: {
            captcha_challenge_id: challenge.id,
            generation: challenge.generation,
          },
        },
      })
    ).resolves.toEqual(expect.objectContaining({ presented_at: expect.any(Date) }));
  });

  it('rotates failed delivered-presentation retries behind newer eligible rows', async () => {
    const { prisma } = getContext();

    const first = await createCase(
      'guild-captcha-presentation-rotation-1',
      'user-captcha-presentation-rotation-1'
    );
    const second = await createCase(
      'guild-captcha-presentation-rotation-2',
      'user-captcha-presentation-rotation-2'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    await Promise.all([
      enableManualCaptcha(first.verification.server_id),
      enableManualCaptcha(second.verification.server_id),
    ]);
    const firstChallenge = await challenges.create(
      challengeInput(first.verification, {
        tokenHash: 'presentation-rotation-hash-1',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    const secondChallenge = await challenges.create(
      challengeInput(second.verification, {
        tokenHash: 'presentation-rotation-hash-2',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await Promise.all([
      challenges.recordDelivery(firstChallenge.id, firstChallenge.generation),
      challenges.recordDelivery(secondChallenge.id, secondChallenge.generation),
    ]);
    await orderUpdates(firstChallenge.id, secondChallenge.id);

    await expect(challenges.findDeliveredNeedingPresentation(1)).resolves.toEqual([
      expect.objectContaining({ id: firstChallenge.id }),
    ]);
    await expect(
      challenges.recordPresentationAttempt(firstChallenge.id, firstChallenge.generation)
    ).resolves.toBe(true);
    await expect(challenges.findDeliveredNeedingPresentation(1)).resolves.toEqual([
      expect.objectContaining({ id: secondChallenge.id }),
    ]);
  });

  it('keeps one aggregate per case and preserves per-generation bypass audit on retry', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase('guild-captcha-retry', 'user-captcha-retry');
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableManualCaptcha(verification.server_id);
    const initial = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'initial-hash',
        expiresAt: new Date(Date.now() - 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await challenges.expirePending(new Date(), 10);
    await challenges.bypass(initial.id, initial.generation, 'moderator-bypass', 'Manual review');

    const retried = await challenges.retry({
      ...challengeInput(verification, {
        tokenHash: 'replacement-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-2',
      }),
      expectedChallengeId: initial.id,
      expectedGeneration: initial.generation,
    });

    expect(retried).toMatchObject({
      id: initial.id,
      generation: 2,
      link_token_hash: 'replacement-hash',
      status: CaptchaChallengeStatus.PENDING,
      submission_count: 0,
      requested_by: 'moderator-2',
      bypassed_by: null,
      bypassed_at: null,
      bypass_reason: null,
    });
    await expect(prisma.captcha_challenges.count()).resolves.toBe(1);
    await expect(prisma.captcha_challenge_bypasses.findMany()).resolves.toEqual([
      expect.objectContaining({
        captcha_challenge_id: initial.id,
        generation: initial.generation,
        moderator_id: 'moderator-bypass',
        reason: 'Manual review',
      }),
    ]);
    await expect(
      prisma.captcha_challenge_requests.findMany({
        orderBy: { generation: 'asc' },
      })
    ).resolves.toEqual([
      expect.objectContaining({
        captcha_challenge_id: initial.id,
        generation: 1,
        outcome: CaptchaChallengeRequestOutcome.BYPASSED,
        outcome_at: expect.any(Date),
        request_source: CaptchaChallengeRequestSource.MODERATOR,
        requested_by: 'moderator-1',
      }),
      expect.objectContaining({
        captcha_challenge_id: initial.id,
        generation: 2,
        request_source: CaptchaChallengeRequestSource.MODERATOR,
        requested_by: 'moderator-2',
      }),
    ]);
    await expect(challenges.findByCaseId(verification.id)).resolves.toEqual(
      expect.objectContaining({
        history: [
          expect.objectContaining({
            generation: 1,
            outcome: CaptchaChallengeRequestOutcome.BYPASSED,
            bypassed_by: 'moderator-bypass',
            bypass_reason: 'Manual review',
          }),
          expect.objectContaining({ generation: 2, requested_by: 'moderator-2' }),
        ],
      })
    );
  });

  it('requires suspicious-join mode for automatic creation while preserving manual challenges', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase('guild-captcha-mode-create', 'user-mode-create');
    const challenges = new CaptchaChallengeRepository(prisma);

    await expect(
      challenges.create(automaticJoinChallenge(verification, 'automatic-manual-mode-hash'))
    ).rejects.toThrow('The case changed before the security check could be created.');

    await expect(
      challenges.create(
        challengeInput(verification, {
          tokenHash: 'moderator-manual-mode-hash',
          expiresAt: new Date(Date.now() + 60_000),
          requestedBy: 'moderator-1',
        })
      )
    ).resolves.toEqual(expect.objectContaining({ request_source: 'moderator' }));
  });

  it('derives the automatic pass effect from settings while holding the server lock', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-pass-effect-lock',
      'user-pass-effect-lock'
    );
    const servers = new ServerRepository(prisma);
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableAutomaticCaptchaResolution(verification.server_id);

    const initial = await challenges.create(
      challengeInput(verification, {
        requestSource: CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN,
        tokenHash: 'locked-pass-effect-create',
        expiresAt: new Date(Date.now() - 60_000),
      })
    );
    expect(initial.pass_effect).toBe(CaptchaChallengePassEffect.VERIFY_JOIN_ONLY);

    await challenges.expirePending(new Date(), 10);
    await servers.updateSettings(
      verification.server_id,
      {
        captcha_mode: 'suspicious_join',
        captcha_pass_action: 'evidence_only',
      },
      { turnstile: true, discord_image: true }
    );
    const retried = await challenges.retry({
      ...automaticJoinChallenge(verification, 'locked-pass-effect-retry'),
      expectedChallengeId: initial.id,
      expectedGeneration: initial.generation,
    });
    expect(retried.pass_effect).toBe(CaptchaChallengePassEffect.EVIDENCE_ONLY);
    await expect(
      prisma.captcha_challenge_requests.findMany({
        where: { captcha_challenge_id: initial.id },
        orderBy: { generation: 'asc' },
      })
    ).resolves.toEqual([
      expect.objectContaining({ pass_effect: CaptchaChallengePassEffect.VERIFY_JOIN_ONLY }),
      expect.objectContaining({ pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY }),
    ]);
  });

  it('records the queue mutation receipt in the challenge transaction', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-mutation-receipt',
      'user-mutation-receipt'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    const queued = await requests.enqueue({
      serverId: verification.server_id,
      actionType: ModerationActionRequestType.REQUEST_CAPTCHA_CHALLENGE,
      actorId: 'moderator-receipt',
      actorSurface: 'web',
      targetUserId: verification.user_id,
      verificationEventId: verification.id,
      idempotencyKey: 'captcha-mutation-receipt-request',
    });
    await expect(requests.claimNext()).resolves.toEqual(expect.objectContaining({ id: queued.id }));

    const challenge = await challenges.create(
      challengeInput(verification, {
        actionRequestId: queued.id,
        tokenHash: 'mutation-receipt-token',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-receipt',
      })
    );

    await expect(requests.findById(queued.id)).resolves.toEqual(
      expect.objectContaining({
        metadata: expect.objectContaining({
          captcha_mutation_receipt: {
            challenge_id: challenge.id,
            generation: challenge.generation,
            operation: 'request',
          },
        }),
      })
    );
  });

  it('rechecks suspicious-join mode before an automatic retry', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase('guild-captcha-mode-retry', 'user-mode-retry');
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableAutomaticCaptchaResolution(verification.server_id);
    const initial = await challenges.create(
      challengeInput(verification, {
        requestSource: CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN,
        passEffect: CaptchaChallengePassEffect.VERIFY_JOIN_ONLY,
        tokenHash: 'automatic-retry-initial-hash',
        expiresAt: new Date(Date.now() - 60_000),
      })
    );
    await challenges.expirePending(new Date(), 10);
    await enableManualCaptcha(verification.server_id);

    await expect(
      challenges.retry({
        ...automaticJoinChallenge(verification, 'automatic-retry-manual-mode-hash'),
        expectedChallengeId: initial.id,
        expectedGeneration: initial.generation,
      })
    ).rejects.toThrow('The case changed before the security check could be retried.');
  });

  it('refuses a stale retry after another moderator advances the challenge', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-stale-retry',
      'user-captcha-stale-retry'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableManualCaptcha(verification.server_id);
    const initial = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'stale-retry-initial',
        expiresAt: new Date(Date.now() - 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await challenges.expirePending(new Date(), 10);
    const advanced = await challenges.retry({
      ...challengeInput(verification, {
        tokenHash: 'stale-retry-advanced',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-2',
      }),
      expectedChallengeId: initial.id,
      expectedGeneration: initial.generation,
    });
    await challenges.bypass(advanced.id, advanced.generation, 'moderator-2', 'Reviewed manually');

    await expect(
      challenges.retry({
        ...challengeInput(verification, {
          tokenHash: 'stale-retry-rejected',
          expiresAt: new Date(Date.now() + 120_000),
          requestedBy: 'moderator-1',
        }),
        expectedChallengeId: initial.id,
        expectedGeneration: initial.generation,
      })
    ).rejects.toThrow('The security check changed before it could be retried.');
    await expect(challenges.findById(initial.id)).resolves.toEqual(
      expect.objectContaining({
        generation: advanced.generation,
        status: CaptchaChallengeStatus.BYPASSED,
      })
    );
  });

  it('distinguishes duplicate cases from public-link token collisions', async () => {
    const { prisma } = getContext();

    const first = await createCase('guild-captcha-unique', 'user-captcha-unique-1');
    const second = await createCase('guild-captcha-unique', 'user-captcha-unique-2');
    const challenges = new CaptchaChallengeRepository(prisma);
    const baseInput = {
      serverId: first.verification.server_id,
      requestSource: CaptchaChallengeRequestSource.MODERATOR,
      passEffect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      provider: CaptchaProvider.TURNSTILE,
      methodRevision: 0,
      caseRevision: 0,
      expiresAt: new Date(Date.now() + 60_000),
    };
    await challenges.create({
      ...baseInput,
      verificationEventId: first.verification.id,
      userId: first.verification.user_id,
      tokenHash: 'shared-token-hash',
    });

    await expect(
      challenges.create({
        ...baseInput,
        verificationEventId: first.verification.id,
        userId: first.verification.user_id,
        tokenHash: 'different-token-hash',
      })
    ).rejects.toThrow('This case already has a CAPTCHA challenge.');
    await expect(
      challenges.create({
        ...baseInput,
        verificationEventId: second.verification.id,
        userId: second.verification.user_id,
        tokenHash: 'shared-token-hash',
      })
    ).rejects.toThrow('Could not create a unique CAPTCHA link. Try issuing the check again.');
  });

  it('requires the bound case to remain pending when creating or retrying a challenge', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-pending-guard',
      'user-captcha-pending-guard'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const verifications = new VerificationEventRepository(prisma);
    const input = {
      verificationEventId: verification.id,
      serverId: verification.server_id,
      userId: verification.user_id,
      requestSource: CaptchaChallengeRequestSource.MODERATOR,
      passEffect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      provider: CaptchaProvider.TURNSTILE,
      methodRevision: 0,
      caseRevision: verification.case_revision,
      expiresAt: new Date(Date.now() + 60_000),
      requestedBy: 'moderator-1',
    };
    const challenge = await challenges.create({
      ...input,
      tokenHash: 'pending-guard-initial',
    });
    await challenges.recordDeliveryFailure(challenge.id, challenge.generation, 'delivery_failed');
    await verifications.update(verification.id, {
      resolved_at: new Date(),
      resolved_by: 'moderator-2',
      status: VerificationStatus.VERIFIED,
    });

    await expect(
      challenges.retry({
        ...input,
        expectedChallengeId: challenge.id,
        expectedGeneration: challenge.generation,
        tokenHash: 'pending-guard-retry',
      })
    ).rejects.toThrow('The case changed before the security check could be retried.');
    await expect(
      challenges.create({
        ...input,
        verificationEventId: '2e35afe7-51bf-4b57-8807-699946696aa2',
        tokenHash: 'pending-guard-create',
      })
    ).rejects.toThrow('The case changed before the security check could be created.');
    await expect(challenges.findById(challenge.id)).resolves.toEqual(
      expect.objectContaining({ generation: challenge.generation })
    );
  });

  it('requires a standard case and enabled current mode when creating or retrying', async () => {
    const { prisma } = getContext();

    const challenges = new CaptchaChallengeRepository(prisma);
    const servers = new ServerRepository(prisma);
    const compromised = await createCase(
      'guild-captcha-create-compromised',
      'user-captcha-create-compromised'
    );
    await prisma.verification_events.update({
      where: { id: compromised.verification.id },
      data: { case_kind: CaseKind.COMPROMISED_ACCOUNT },
    });

    await expect(
      challenges.create(
        challengeInput(compromised.verification, {
          tokenHash: 'compromised-create-guard',
          expiresAt: new Date(Date.now() + 60_000),
          requestedBy: 'moderator-1',
        })
      )
    ).rejects.toThrow('The case changed before the security check could be created.');

    const disabled = await createCase(
      'guild-captcha-create-disabled',
      'user-captcha-create-disabled'
    );
    await servers.updateSettings(
      disabled.verification.server_id,
      { captcha_mode: 'off' },
      { turnstile: true, discord_image: true }
    );
    await expect(
      challenges.create(
        challengeInput(disabled.verification, {
          tokenHash: 'disabled-create-guard',
          expiresAt: new Date(Date.now() + 60_000),
          requestedBy: 'moderator-1',
        })
      )
    ).rejects.toThrow('The case changed before the security check could be created.');

    const retryCase = await createCase(
      'guild-captcha-retry-disabled',
      'user-captcha-retry-disabled'
    );
    const challenge = await challenges.create(
      challengeInput(retryCase.verification, {
        tokenHash: 'disabled-retry-initial',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await challenges.recordDeliveryFailure(
      challenge.id,
      challenge.generation,
      'discord_delivery_failed'
    );
    await servers.updateSettings(
      retryCase.verification.server_id,
      { captcha_mode: 'off' },
      { turnstile: true, discord_image: true }
    );

    await expect(
      challenges.retry({
        ...challengeInput(retryCase.verification, {
          tokenHash: 'disabled-retry-replacement',
          expiresAt: new Date(Date.now() + 120_000),
          requestedBy: 'moderator-2',
        }),
        expectedChallengeId: challenge.id,
        expectedGeneration: challenge.generation,
      })
    ).rejects.toThrow('The case changed before the security check could be retried.');
  });
});
