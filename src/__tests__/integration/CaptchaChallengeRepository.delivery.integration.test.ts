import { CaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { ModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestOutcome,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  ModerationActionRequestType,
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
    enableAutomaticCaptchaResolution,
    enableManualCaptcha,
    attentionRequest,
  } = setupCaptchaChallenges();

  it('expires a generation exactly once', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase('guild-captcha-expiry', 'user-captcha-expiry');
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableAutomaticCaptchaResolution(verification.server_id);
    const challenge = await challenges.create(
      challengeInput(verification, {
        requestSource: CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN,
        passEffect: CaptchaChallengePassEffect.VERIFY_JOIN_ONLY,
        tokenHash: 'expiry-hash',
        expiresAt: new Date(Date.now() - 60_000),
      })
    );

    await expect(challenges.expirePending(new Date(), 10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id, status: CaptchaChallengeStatus.EXPIRED }),
    ]);
    await expect(challenges.expirePending(new Date(), 10)).resolves.toEqual([]);
  });

  it('rediscovers failed expiry attention but excludes active and completed requests', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-expiry-attention',
      'user-captcha-expiry-attention'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    await enableManualCaptcha(verification.server_id);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'expiry-attention-hash',
        expiresAt: new Date(Date.now() - 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await challenges.expirePending(new Date(), 10);
    const idempotencyKey = `captcha:attention:${challenge.id}:1:expired`;
    const requestInput = attentionRequest(verification, challenge.id, idempotencyKey, 'expired');

    await expect(challenges.findExpiredNeedingAttention(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const queued = await requests.enqueue(requestInput);
    await expect(challenges.findExpiredNeedingAttention(10)).resolves.toEqual([]);
    await requests.fail(queued.id, 'Discord unavailable');
    await expect(challenges.findExpiredNeedingAttention(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const requeued = await requests.enqueue(requestInput);
    await requests.complete(requeued.id, { notified: true });
    await expect(challenges.findExpiredNeedingAttention(10)).resolves.toEqual([]);
  });

  it('rediscovers failed submission-limit attention but excludes active and completed requests', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-submission-attention',
      'user-captcha-submission-attention'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'submission-attention-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await prisma.captcha_challenges.update({
      where: { id: challenge.id },
      data: { status: CaptchaChallengeStatus.FAILED, updated_at: new Date() },
    });
    const requestInput = {
      serverId: verification.server_id,
      actionType: ModerationActionRequestType.NOTIFY_CAPTCHA_ATTENTION,
      actorId: 'drasil:captcha',
      actorSurface: 'captcha',
      targetUserId: verification.user_id,
      verificationEventId: verification.id,
      idempotencyKey: `captcha:attention:${challenge.id}:1:submission-limit`,
      metadata: { challenge_id: challenge.id, generation: 1, reason: 'submission_limit' },
    };

    await expect(challenges.findFailedNeedingAttention(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const queued = await requests.enqueue(requestInput);
    await expect(challenges.findFailedNeedingAttention(10)).resolves.toEqual([]);
    await requests.fail(queued.id, 'Discord unavailable');
    await expect(challenges.findFailedNeedingAttention(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const requeued = await requests.enqueue(requestInput);
    await requests.complete(requeued.id, { notified: true });
    await expect(challenges.findFailedNeedingAttention(10)).resolves.toEqual([]);
  });

  it('rediscovers delivery-failure attention but excludes active and completed requests', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-delivery-attention',
      'user-captcha-delivery-attention'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'delivery-attention-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await challenges.recordDeliveryFailure(challenge.id, 1, 'discord_delivery_failed');
    const requestInput = {
      serverId: verification.server_id,
      actionType: ModerationActionRequestType.NOTIFY_CAPTCHA_ATTENTION,
      actorId: 'drasil:captcha',
      actorSurface: 'captcha',
      targetUserId: verification.user_id,
      verificationEventId: verification.id,
      idempotencyKey: `captcha:attention:${challenge.id}:1:delivery-failed`,
      metadata: { challenge_id: challenge.id, generation: 1, reason: 'delivery_failed' },
    };

    await expect(challenges.findDeliveryFailuresNeedingAttention(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const queued = await requests.enqueue(requestInput);
    await expect(challenges.findDeliveryFailuresNeedingAttention(10)).resolves.toEqual([]);
    await requests.fail(queued.id, 'Discord unavailable');
    await expect(challenges.findDeliveryFailuresNeedingAttention(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const requeued = await requests.enqueue(requestInput);
    await requests.complete(requeued.id, { notified: true });
    await expect(challenges.findDeliveryFailuresNeedingAttention(10)).resolves.toEqual([]);
  });

  it('allows an immediate retry after challenge delivery fails', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-delivery-retry',
      'user-captcha-delivery-retry'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const initial = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'delivery-failed-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await challenges.recordDeliveryFailure(
      initial.id,
      initial.generation,
      'discord_delivery_failed'
    );

    await expect(
      challenges.retry({
        ...challengeInput(verification, {
          tokenHash: 'delivery-retry-hash',
          expiresAt: new Date(Date.now() + 120_000),
          requestedBy: 'moderator-2',
        }),
        expectedChallengeId: initial.id,
        expectedGeneration: initial.generation,
      })
    ).resolves.toEqual(
      expect.objectContaining({
        delivery_error_code: null,
        generation: 2,
        link_token_hash: 'delivery-retry-hash',
        status: CaptchaChallengeStatus.PENDING,
      })
    );
  });

  it('waits for durable delivery-failure attention before retrying a challenge', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-delivery-retry-fence',
      'user-captcha-delivery-retry-fence'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    const initial = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'delivery-retry-fence-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await challenges.recordDeliveryFailure(
      initial.id,
      initial.generation,
      'discord_delivery_failed'
    );
    const attention = await requests.enqueue({
      serverId: verification.server_id,
      actionType: ModerationActionRequestType.NOTIFY_CAPTCHA_ATTENTION,
      actorId: 'drasil:captcha',
      actorSurface: 'captcha',
      targetUserId: verification.user_id,
      verificationEventId: verification.id,
      idempotencyKey: `captcha:attention:${initial.id}:${initial.generation}:delivery-failed`,
      metadata: {
        challenge_id: initial.id,
        generation: initial.generation,
        reason: 'delivery_failed',
      },
    });
    const retryInput = {
      ...challengeInput(verification, {
        tokenHash: 'delivery-retry-after-attention-hash',
        expiresAt: new Date(Date.now() + 120_000),
        requestedBy: 'moderator-2',
      }),
      expectedChallengeId: initial.id,
      expectedGeneration: initial.generation,
    };

    await expect(challenges.retry(retryInput)).rejects.toThrow(
      'The current security-check status is still being delivered. Wait a moment and try again.'
    );
    await requests.complete(attention.id, { notified: true });
    await expect(challenges.retry(retryInput)).resolves.toEqual(
      expect.objectContaining({ generation: initial.generation + 1 })
    );
    await expect(
      prisma.captcha_challenge_requests.findUnique({
        where: {
          captcha_challenge_id_generation: {
            captcha_challenge_id: initial.id,
            generation: initial.generation,
          },
        },
      })
    ).resolves.toEqual(
      expect.objectContaining({
        delivery_error_code: 'discord_delivery_failed',
        outcome: CaptchaChallengeRequestOutcome.DELIVERY_FAILED,
        outcome_at: expect.any(Date),
      })
    );
  });

  it('marks an abandoned delivery attempt as retryable after its lease expires', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-interrupted-delivery',
      'user-captcha-interrupted-delivery'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'interrupted-delivery-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );

    await expect(
      challenges.markStaleUndelivered(new Date(challenge.updated_at.getTime() - 1), 10)
    ).resolves.toEqual([]);
    await expect(
      challenges.markStaleUndelivered(new Date(challenge.updated_at.getTime() + 1), 10)
    ).resolves.toEqual([
      expect.objectContaining({
        delivery_error_code: 'delivery_interrupted',
        generation: challenge.generation,
        status: CaptchaChallengeStatus.PENDING,
      }),
    ]);
    await expect(
      challenges.retry({
        ...challengeInput(verification, {
          tokenHash: 'interrupted-delivery-retry-hash',
          expiresAt: new Date(Date.now() + 120_000),
          requestedBy: 'moderator-2',
        }),
        expectedChallengeId: challenge.id,
        expectedGeneration: challenge.generation,
      })
    ).resolves.toEqual(expect.objectContaining({ generation: challenge.generation + 1 }));
  });
});
