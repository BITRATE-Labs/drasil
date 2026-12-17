import { CaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { ModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaptchaChallengeRequestOutcome,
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
    enableManualCaptcha,
    orderUpdates,
    attentionRequest,
  } = setupCaptchaChallenges();

  it('cancels pending challenges exactly once after the server disables the feature', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase('guild-captcha-disabled', 'user-captcha-disabled');
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    await enableManualCaptcha(verification.server_id);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'disabled-hash',
        expiresAt: new Date(Date.now() - 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await prisma.servers.update({
      where: { guild_id: verification.server_id },
      data: { settings: { captcha_mode: 'off' } },
    });

    await expect(challenges.expirePending(new Date(), 10)).resolves.toEqual([]);
    await expect(challenges.cancelPendingForDisabledServers(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id, status: CaptchaChallengeStatus.CANCELLED }),
    ]);
    await expect(challenges.cancelPendingForDisabledServers(10)).resolves.toEqual([]);

    const idempotencyKey = `captcha:presentation:${challenge.id}:1:cancelled`;
    const requestInput = attentionRequest(verification, challenge.id, idempotencyKey, 'cancelled');
    await expect(challenges.findCancelledNeedingPresentation(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const queued = await requests.enqueue(requestInput);
    await expect(challenges.findCancelledNeedingPresentation(10)).resolves.toEqual([]);
    await requests.fail(queued.id, 'Discord unavailable');
    await expect(challenges.findCancelledNeedingPresentation(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id }),
    ]);
    const requeued = await requests.enqueue(requestInput);
    await requests.complete(requeued.id, { presented: true });
    await expect(challenges.findCancelledNeedingPresentation(10)).resolves.toEqual([]);
  });

  it('rotates failed cancelled-presentation retries behind newer eligible rows', async () => {
    const { prisma } = getContext();

    const first = await createCase(
      'guild-captcha-cancelled-rotation-1',
      'user-captcha-cancelled-rotation-1'
    );
    const second = await createCase(
      'guild-captcha-cancelled-rotation-2',
      'user-captcha-cancelled-rotation-2'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    const firstChallenge = await challenges.create(
      challengeInput(first.verification, {
        tokenHash: 'cancelled-rotation-hash-1',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    const secondChallenge = await challenges.create(
      challengeInput(second.verification, {
        tokenHash: 'cancelled-rotation-hash-2',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await Promise.all([
      challenges.cancelPendingForCase(first.verification.id),
      challenges.cancelPendingForCase(second.verification.id),
    ]);
    await orderUpdates(firstChallenge.id, secondChallenge.id);

    await expect(challenges.findCancelledNeedingPresentation(1)).resolves.toEqual([
      expect.objectContaining({ id: firstChallenge.id }),
    ]);
    const request = await requests.enqueue({
      serverId: first.verification.server_id,
      actionType: ModerationActionRequestType.NOTIFY_CAPTCHA_ATTENTION,
      actorId: 'drasil:captcha',
      actorSurface: 'captcha',
      targetUserId: first.verification.user_id,
      verificationEventId: first.verification.id,
      idempotencyKey: `captcha:presentation:${firstChallenge.id}:${firstChallenge.generation}:cancelled`,
      metadata: {
        challenge_id: firstChallenge.id,
        generation: firstChallenge.generation,
        reason: 'cancelled',
      },
    });
    await requests.fail(request.id, 'Discord unavailable');

    await expect(challenges.findCancelledNeedingPresentation(1)).resolves.toEqual([
      expect.objectContaining({ id: secondChallenge.id }),
    ]);
  });

  it('cancels a pending challenge for a terminal case before it can expire', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-terminal-case',
      'user-captcha-terminal-case'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableManualCaptcha(verification.server_id);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'terminal-case-hash',
        expiresAt: new Date(Date.now() - 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await prisma.verification_events.update({
      where: { id: verification.id },
      data: { status: VerificationStatus.VERIFIED },
    });

    await expect(challenges.expirePending(new Date(), 10)).resolves.toEqual([]);
    await expect(challenges.cancelPendingForTerminalCases(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id, status: CaptchaChallengeStatus.CANCELLED }),
    ]);
    await expect(challenges.cancelPendingForTerminalCases(10)).resolves.toEqual([]);
  });

  it('cancels a surviving pending challenge in the same transaction that reopens its case', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-reopen-pending',
      'user-captcha-reopen-pending'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    const verifications = new VerificationEventRepository(prisma);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'reopen-pending-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await prisma.verification_events.update({
      where: { id: verification.id },
      data: {
        status: VerificationStatus.VERIFIED,
        resolved_at: new Date(),
        resolved_by: 'moderator-1',
      },
    });

    await expect(challenges.findById(challenge.id)).resolves.toEqual(
      expect.objectContaining({ status: CaptchaChallengeStatus.PENDING })
    );
    await expect(verifications.reopen(verification.id)).resolves.toEqual(
      expect.objectContaining({
        case_revision: verification.case_revision + 1,
        status: VerificationStatus.PENDING,
      })
    );
    await expect(challenges.findById(challenge.id)).resolves.toEqual(
      expect.objectContaining({
        cancelled_at: expect.any(Date),
        status: CaptchaChallengeStatus.CANCELLED,
      })
    );
  });

  it('cancels a pending challenge after its case becomes compromised-account review', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase(
      'guild-captcha-compromised-case',
      'user-captcha-compromised-case'
    );
    const challenges = new CaptchaChallengeRepository(prisma);
    await enableManualCaptcha(verification.server_id);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'compromised-case-hash',
        expiresAt: new Date(Date.now() - 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await prisma.verification_events.update({
      where: { id: verification.id },
      data: { case_kind: CaseKind.COMPROMISED_ACCOUNT },
    });

    await expect(challenges.expirePending(new Date(), 10)).resolves.toEqual([]);
    await expect(challenges.cancelPendingForTerminalCases(10)).resolves.toEqual([
      expect.objectContaining({ id: challenge.id, status: CaptchaChallengeStatus.CANCELLED }),
    ]);
  });

  it('retries a cancelled challenge after its case is reopened', async () => {
    const { prisma } = getContext();

    const { verification } = await createCase('guild-captcha-reopened', 'user-captcha-reopened');
    const challenges = new CaptchaChallengeRepository(prisma);
    const requests = new ModerationActionRequestRepository(prisma);
    const challenge = await challenges.create(
      challengeInput(verification, {
        tokenHash: 'cancelled-hash',
        expiresAt: new Date(Date.now() + 60_000),
        requestedBy: 'moderator-1',
      })
    );
    await challenges.cancelPendingForCase(verification.id);

    const cancellationPresentation = await requests.enqueue({
      serverId: verification.server_id,
      actionType: ModerationActionRequestType.NOTIFY_CAPTCHA_ATTENTION,
      actorId: 'drasil:captcha',
      actorSurface: 'captcha',
      targetUserId: verification.user_id,
      verificationEventId: verification.id,
      idempotencyKey: `captcha:presentation:${challenge.id}:${challenge.generation}:cancelled`,
      metadata: {
        challenge_id: challenge.id,
        generation: challenge.generation,
        reason: 'cancelled',
      },
    });

    const retryInput = {
      ...challengeInput(verification, {
        tokenHash: 'reopened-hash',
        expiresAt: new Date(Date.now() + 120_000),
        requestedBy: 'moderator-2',
      }),
      expectedChallengeId: challenge.id,
      expectedGeneration: challenge.generation,
    };

    await expect(challenges.retry(retryInput)).rejects.toThrow(
      'The current security-check status is still being delivered. Wait a moment and try again.'
    );
    await requests.complete(cancellationPresentation.id, { presented: true });

    await expect(challenges.retry(retryInput)).resolves.toEqual(
      expect.objectContaining({
        cancelled_at: null,
        generation: challenge.generation + 1,
        status: CaptchaChallengeStatus.PENDING,
      })
    );
    await expect(
      prisma.captcha_challenge_requests.findUnique({
        where: {
          captcha_challenge_id_generation: {
            captcha_challenge_id: challenge.id,
            generation: challenge.generation,
          },
        },
      })
    ).resolves.toEqual(
      expect.objectContaining({
        outcome: CaptchaChallengeRequestOutcome.CANCELLED,
        outcome_at: expect.any(Date),
      })
    );
  });
});
