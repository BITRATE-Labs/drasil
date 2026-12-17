import {
  notifyCaptchaAttentionRequest,
  notifyExpiredCaptchaAttentionRequest,
  notifyDeliveryFailedCaptchaAttentionRequest,
  updateCancelledCaptchaPresentationRequest,
  updateBypassedCaptchaPresentationRequest,
} from './moderationActionRequestServiceFixtures';
import {
  buildService,
  buildCaptchaChallenge,
  pendingCaptchaCase,
  expectNotificationFailure,
  closedCaptchaCase,
} from './moderationActionRequestServiceTestHarness';

type Worker = ReturnType<typeof buildService>;

function expectStaleAttention(
  threadManager: Worker['threadManager'],
  notificationManager: Worker['notificationManager'],
  repository: Worker['repository']
) {
  expect(threadManager.sendCaptchaStatus).not.toHaveBeenCalled();
  expect(notificationManager.notifyCaptchaAttention).not.toHaveBeenCalled();
  expect(repository.completed[0]).toEqual({
    id: 'captcha-attention-request-1',
    result: expect.objectContaining({ notified: false, stale: true }),
  });
}

describe('ModerationActionRequestService', () => {
  it('delivers member assistance once through existing attention without a terminal thread message', async () => {
    const request = {
      ...notifyCaptchaAttentionRequest,
      metadata: { challenge_id: 'challenge-1', generation: 1, reason: 'member_assistance' },
    };
    const { notificationManager, repository, service, threadManager, captchaChallengeService } =
      buildService([request]);
    const challenge = await captchaChallengeService.findByCaseId();
    captchaChallengeService.findByCaseId.mockResolvedValue(
      Object.assign({}, challenge, {
        provider: 'discord_image',
        status: 'pending',
      })
    );
    await expect(service.processPendingRequests()).resolves.toBe(1);
    expect(notificationManager.notifyCaptchaAttention).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'member_assistance'
    );
    expect(threadManager.sendCaptchaStatus).not.toHaveBeenCalled();
    expect(repository.completed[0]).toEqual({
      id: request.id,
      result: expect.objectContaining({ notified: true, reason: 'member_assistance' }),
    });
    expect(repository.failed).toEqual([]);
  });

  it('delivers submission-limit attention through the system-only CAPTCHA action', async () => {
    const { notificationManager, repository, service, threadManager } = buildService([
      notifyCaptchaAttentionRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(threadManager.sendCaptchaStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'Too many incorrect attempts. Ask a moderator for a new CAPTCHA.'
    );
    expect(notificationManager.notifyCaptchaAttention).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'submission_limit'
    );
    expect(repository.completed[0]).toEqual({
      id: 'captcha-attention-request-1',
      result: expect.objectContaining({ notified: true, reason: 'submission_limit' }),
    });
  });

  it('keeps submission-limit attention retryable when moderator notification fails', async () => {
    const { notificationManager, repository, service } = buildService([
      notifyCaptchaAttentionRequest,
    ]);
    notificationManager.notifyCaptchaAttention.mockResolvedValueOnce(false);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectNotificationFailure(repository, 'captcha-attention-request-1');
  });

  it('keeps CAPTCHA attention retryable when case-thread status delivery fails', async () => {
    const { notificationManager, repository, service, threadManager } = buildService([
      notifyCaptchaAttentionRequest,
    ]);
    threadManager.sendCaptchaStatus.mockResolvedValueOnce(false);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(notificationManager.notifyCaptchaAttention).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'captcha-attention-request-1',
        error: 'Failed to deliver CAPTCHA status for case ver-1.',
      },
    ]);
  });

  it('does not post terminal CAPTCHA alerts after a moderator resolves the case first', async () => {
    const { notificationManager, repository, service, threadManager, verificationEventRepository } =
      buildService([notifyCaptchaAttentionRequest]);
    verificationEventRepository.findById
      .mockResolvedValueOnce(pendingCaptchaCase() as any)
      .mockResolvedValueOnce(closedCaptchaCase() as any);
    verificationEventRepository.claimCaptchaPresentation.mockResolvedValueOnce(null);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectStaleAttention(threadManager, notificationManager, repository);
  });

  it('keeps expired attention retryable when moderator notification fails', async () => {
    const { captchaChallengeService, notificationManager, repository, service, threadManager } =
      buildService([notifyExpiredCaptchaAttentionRequest]);
    captchaChallengeService.findByCaseId.mockResolvedValue(
      buildCaptchaChallenge({
        delivered_at: new Date(),
        status: 'expired',
      })
    );
    notificationManager.notifyCaptchaAttention.mockResolvedValueOnce(false);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    repository.requests.push(repository.byId.get(notifyExpiredCaptchaAttentionRequest.id)!);
    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(threadManager.sendCaptchaStatus).toHaveBeenCalledTimes(1);
    expect(threadManager.sendCaptchaStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'CAPTCHA expired. Ask a moderator for a new one.'
    );
    expect(repository.metadataMerges).toContainEqual({
      id: notifyExpiredCaptchaAttentionRequest.id,
      metadata: {
        captcha_thread_status_receipt: 'captcha-presentation:challenge-1:1:expired',
      },
    });
    expect(notificationManager.notifyCaptchaAttention).toHaveBeenCalledTimes(2);
    expect(notificationManager.notifyCaptchaAttention).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'expired'
    );
    expect(repository.completed).toHaveLength(1);
    expect(repository.failed).toEqual([
      {
        id: 'captcha-expired-attention-request-1',
        error: 'Failed to notify moderators about CAPTCHA case ver-1.',
      },
    ]);
  });

  it('does not duplicate moderator attention after a later presentation failure', async () => {
    const {
      captchaChallengeService,
      notificationManager,
      repository,
      service,
      verificationEventRepository,
    } = buildService([notifyExpiredCaptchaAttentionRequest]);
    captchaChallengeService.findByCaseId.mockResolvedValue(
      buildCaptchaChallenge({
        delivered_at: new Date(),
        status: 'expired',
      })
    );
    verificationEventRepository.updateQuarantineAttempt
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'ver-1' } as any);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    repository.requests.push(repository.byId.get(notifyExpiredCaptchaAttentionRequest.id)!);
    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(notificationManager.notifyCaptchaAttention).toHaveBeenCalledTimes(1);
    expect(repository.metadataMerges).toContainEqual({
      id: notifyExpiredCaptchaAttentionRequest.id,
      metadata: {
        captcha_attention_receipt: 'captcha-presentation:challenge-1:1:expired:attention',
      },
    });
    expect(repository.completed).toHaveLength(1);
    expect(repository.failed).toEqual([
      {
        id: 'captcha-expired-attention-request-1',
        error: 'Failed to release CAPTCHA presentation claim for case ver-1.',
      },
    ]);
  });

  it('delivers durable attention for a failed security-check link', async () => {
    const { captchaChallengeService, notificationManager, repository, service, threadManager } =
      buildService([notifyDeliveryFailedCaptchaAttentionRequest]);
    captchaChallengeService.findByCaseId.mockResolvedValueOnce(
      buildCaptchaChallenge({
        delivered_at: null,
        delivery_error_code: 'discord_delivery_failed',
        status: 'pending',
      })
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(threadManager.sendCaptchaStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'CAPTCHA delivery failed. Ask a moderator to retry.'
    );
    expect(notificationManager.notifyCaptchaAttention).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'delivery_failed'
    );
    expect(repository.completed[0]).toEqual({
      id: 'captcha-delivery-attention-request-1',
      result: expect.objectContaining({ notified: true, reason: 'delivery_failed' }),
    });
  });

  it('completes cancelled presentation only after both Discord surfaces update', async () => {
    const { captchaChallengeService, notificationManager, repository, service, threadManager } =
      buildService([updateCancelledCaptchaPresentationRequest]);
    captchaChallengeService.findByCaseId.mockResolvedValueOnce(
      buildCaptchaChallenge({
        delivered_at: new Date(),
        status: 'cancelled',
      })
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(notificationManager.updateCaptchaChallengePresentation).toHaveBeenCalled();
    expect(threadManager.sendCaptchaStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'This CAPTCHA is no longer active.'
    );
    expect(notificationManager.notifyCaptchaAttention).not.toHaveBeenCalled();
    expect(repository.completed[0]).toEqual({
      id: 'captcha-cancelled-presentation-request-1',
      result: expect.objectContaining({ presented: true, reason: 'cancelled' }),
    });
  });

  it('completes bypassed presentation after refreshing the case embed', async () => {
    const { captchaChallengeService, notificationManager, repository, service, threadManager } =
      buildService([updateBypassedCaptchaPresentationRequest]);
    captchaChallengeService.findByCaseId.mockResolvedValueOnce(
      buildCaptchaChallenge({
        delivered_at: new Date(),
        status: 'bypassed',
      })
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(notificationManager.updateCaptchaChallengePresentation).toHaveBeenCalled();
    expect(threadManager.sendCaptchaStatus).not.toHaveBeenCalled();
    expect(notificationManager.notifyCaptchaAttention).not.toHaveBeenCalled();
    expect(repository.completed[0]).toEqual({
      id: 'captcha-bypassed-presentation-request-1',
      result: expect.objectContaining({ presented: true, reason: 'bypassed' }),
    });
  });

  it.each([
    { reason: 'cancelled', request: updateCancelledCaptchaPresentationRequest },
    { reason: 'bypassed', request: updateBypassedCaptchaPresentationRequest },
  ])(
    'keeps $reason presentation retryable when the embed refresh fails',
    async ({ reason, request }) => {
      const { captchaChallengeService, notificationManager, repository, service, threadManager } =
        buildService([request]);
      captchaChallengeService.findByCaseId.mockResolvedValueOnce(
        buildCaptchaChallenge({
          delivered_at: new Date(),
          status: reason,
        })
      );
      notificationManager.updateCaptchaChallengePresentation.mockResolvedValueOnce(false);

      await expect(service.processPendingRequests()).resolves.toBe(1);

      expect(threadManager.sendCaptchaStatus).not.toHaveBeenCalled();
      expect(repository.completed).toEqual([]);
      expect(repository.failed).toEqual([
        {
          id: request.id,
          error: `Failed to refresh ${reason} CAPTCHA presentation for case ver-1.`,
        },
      ]);
    }
  );

  it('discards submission-limit attention after the challenge generation changes', async () => {
    const { captchaChallengeService, notificationManager, repository, service, threadManager } =
      buildService([notifyCaptchaAttentionRequest]);
    captchaChallengeService.findByCaseId.mockResolvedValueOnce(
      buildCaptchaChallenge({
        delivered_at: new Date(),
        generation: 2,
        status: 'pending',
      })
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectStaleAttention(threadManager, notificationManager, repository);
  });
});
