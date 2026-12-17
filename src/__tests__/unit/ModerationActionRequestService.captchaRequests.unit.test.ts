import type { Prisma } from '../../db/prisma';
import { buildService, buildCaptchaChallenge } from './moderationActionRequestServiceTestHarness';
import {
  requestCaptchaChallengeRequest,
  retryCaptchaChallengeRequest,
  bypassCaptchaChallengeRequest,
} from './moderationActionRequestServiceFixtures';

function differentCaseSubject() {
  return {
    id: 'ver-1',
    notification_channel_id: 'admin-channel-1',
    notification_message_id: 'admin-message-1',
    server_id: 'guild-1',
    status: 'pending',
    thread_id: 'thread-1',
    user_id: 'different-user',
  };
}

type Worker = ReturnType<typeof buildService>;

function expectRejectedRequest(
  captchaChallengeService: Worker['captchaChallengeService'],
  repository: Worker['repository'],
  error: string
) {
  expect(captchaChallengeService.requestChallenge).not.toHaveBeenCalled();
  expect(repository.failed).toEqual([{ id: 'captcha-request-1', error }]);
}

describe('ModerationActionRequestService', () => {
  it('refuses to issue a CAPTCHA after the target member leaves the server', async () => {
    const { captchaChallengeService, guild, repository, service } = buildService([
      requestCaptchaChallengeRequest,
    ]);
    guild.members.fetch.mockRejectedValueOnce(new Error('Unknown member'));

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(captchaChallengeService.requestChallenge).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([{ id: 'captcha-request-1', error: 'Unknown member' }]);
  });

  it('refuses a queued CAPTCHA action after the moderator loses permission', async () => {
    const { captchaChallengeService, guild, reporterMember, repository, service } = buildService([
      requestCaptchaChallengeRequest,
    ]);
    reporterMember.permissions.has.mockReturnValue(false);
    reporterMember.permissions.bitfield = 0n;
    guild.members.fetch.mockImplementation(async (value: string | { user: string }) => {
      const id = typeof value === 'string' ? value : value.user;
      return id === 'moderator-1' ? reporterMember : { guild, id: 'user-1' };
    });

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectRejectedRequest(
      captchaChallengeService,
      repository,
      'Security-check actions require current moderation permission.'
    );
  });

  it('refuses to issue a CAPTCHA when the queued target does not match the case subject', async () => {
    const { captchaChallengeService, repository, service, verificationEventRepository } =
      buildService([requestCaptchaChallengeRequest]);
    verificationEventRepository.findById.mockResolvedValueOnce(differentCaseSubject());

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectRejectedRequest(
      captchaChallengeService,
      repository,
      'Security-check request does not match its case subject.'
    );
  });

  it('binds a queued CAPTCHA retry to the displayed challenge generation', async () => {
    const { captchaChallengeService, repository, service } = buildService([
      retryCaptchaChallengeRequest,
    ]);
    captchaChallengeService.findByCaseId.mockResolvedValue(
      buildCaptchaChallenge({
        generation: 4,
        status: 'failed',
        delivered_at: null,
        delivery_error_code: null,
      })
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(captchaChallengeService.requestChallenge).toHaveBeenCalledWith({
      actionRequestId: 'captcha-retry-request-1',
      expectedChallengeId: 'challenge-1',
      expectedGeneration: 4,
      requestedBy: 'moderator-1',
      requestSource: 'moderator',
      retry: true,
      verificationEventId: 'ver-1',
    });
    expect(repository.failed).toEqual([]);
  });

  it('refuses to bypass a CAPTCHA when the queued target does not match the case subject', async () => {
    const { captchaChallengeService, repository, service, verificationEventRepository } =
      buildService([bypassCaptchaChallengeRequest]);
    verificationEventRepository.findById.mockResolvedValueOnce(differentCaseSubject());

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(captchaChallengeService.bypassChallenge).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      {
        id: 'captcha-bypass-request-1',
        error: 'Security-check request does not match its case subject.',
      },
    ]);
  });

  it('binds a queued CAPTCHA bypass to the displayed challenge generation', async () => {
    const { captchaChallengeService, repository, service } = buildService([
      bypassCaptchaChallengeRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(captchaChallengeService.bypassChallenge).toHaveBeenCalledWith({
      actionRequestId: 'captcha-bypass-request-1',
      expectedChallengeId: 'challenge-1',
      expectedGeneration: 1,
      moderatorId: 'moderator-1',
      reason: 'Moderator confirmed access another way.',
      verificationEventId: 'ver-1',
    });
    expect(repository.failed).toEqual([]);
  });

  it('reconciles an already-committed CAPTCHA request mutation on queue retry', async () => {
    const request = {
      ...requestCaptchaChallengeRequest,
      metadata: {
        captcha_mutation_receipt: {
          challenge_id: 'challenge-1',
          generation: 1,
          operation: 'request',
        },
      },
    };
    const { captchaChallengeService, repository, service } = buildService([request]);
    captchaChallengeService.findByCaseId.mockResolvedValueOnce({
      ...{
        server_id: 'guild-1',
        user_id: 'user-1',
        verification_event_id: 'ver-1',
        case_revision_at_issue: 2,
      },
      bypass_reason: null,
      bypassed_by: null,
      delivered_at: new Date(),
      generation: 1,
      history: [
        {
          generation: 1,
          request_source: 'moderator',
          requested_by: 'moderator-1',
        },
      ],
      id: 'challenge-1',
      request_source: 'moderator',
      requested_by: 'moderator-1',
      server_id: 'guild-1',
      status: 'pending',
      user_id: 'user-1',
      verification_event_id: 'ver-1',
    } as any);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(captchaChallengeService.requestChallenge).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([
      {
        id: 'captcha-request-1',
        result: expect.objectContaining({ delivered: true, resumed: true }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('reconciles an already-committed CAPTCHA bypass mutation on queue retry', async () => {
    const request = {
      ...bypassCaptchaChallengeRequest,
      metadata: {
        ...(bypassCaptchaChallengeRequest.metadata as Prisma.JsonObject),
        captcha_mutation_receipt: {
          challenge_id: 'challenge-1',
          generation: 1,
          operation: 'bypass',
        },
      },
    };
    const { captchaChallengeService, repository, service } = buildService([request]);
    captchaChallengeService.findByCaseId.mockResolvedValueOnce({
      bypass_reason: 'Moderator confirmed access another way.',
      bypassed_by: 'moderator-1',
      delivered_at: new Date(),
      generation: 1,
      history: [
        {
          bypass_reason: 'Moderator confirmed access another way.',
          bypassed_by: 'moderator-1',
          generation: 1,
        },
      ],
      id: 'challenge-1',
      request_source: 'moderator',
      requested_by: 'moderator-1',
      server_id: 'guild-1',
      status: 'bypassed',
      user_id: 'user-1',
      verification_event_id: 'ver-1',
    } as any);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(captchaChallengeService.bypassChallenge).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([
      {
        id: 'captcha-bypass-request-1',
        result: expect.objectContaining({ bypassed: true, resumed: true }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });
});
