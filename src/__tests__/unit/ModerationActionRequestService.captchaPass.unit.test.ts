import { trapFixture } from '../fakes/trapMember';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  ModerationActionRequestType,
  VerificationStatus,
} from '../../repositories/types';
import {
  buildService,
  pendingCaptchaCase,
  expectNotificationFailure,
  closedCaptchaCase,
} from './moderationActionRequestServiceTestHarness';
import { applyCaptchaPassRequest } from './moderationActionRequestServiceFixtures';

type Worker = ReturnType<typeof buildService>;

function committedCaptchaPass(
  captchaChallengeService: Worker['captchaChallengeService'],
  verificationEventRepository: Worker['verificationEventRepository']
) {
  captchaChallengeService.evaluatePassedChallenge.mockResolvedValueOnce({
    status: 'held',
    reason: 'case_changed',
  } as any);
  verificationEventRepository.findById.mockResolvedValue({
    id: 'ver-1',
    server_id: 'guild-1',
    user_id: 'user-1',
    status: 'verified',
    case_revision: 2,
    resolved_by: 'drasil:captcha',
    metadata: { captcha_resolution: { challenge_id: 'challenge-1', generation: 1 } },
  } as any);
}

async function automaticTrapPass(
  captchaChallengeService: Worker['captchaChallengeService'],
  verificationEventRepository: Worker['verificationEventRepository']
) {
  const original = await captchaChallengeService.findById();
  captchaChallengeService.findById.mockResolvedValue({
    ...original,
    request_source: 'automatic_trap_role',
  } as typeof original);
  Object.assign(verificationEventRepository, {
    patchMetadata: jest.fn().mockResolvedValue({ id: 'ver-1', status: 'pending' }),
  });
}

function expectUnresolvedPass(
  userModerationService: Worker['userModerationService'],
  repository: Worker['repository'],
  error: string
) {
  expect(userModerationService.resolveCaptchaCase).not.toHaveBeenCalled();
  expect(repository.completed).toEqual([]);
  expect(repository.failed).toEqual([{ id: 'captcha-pass-request-1', error }]);
}

describe('ModerationActionRequestService', () => {
  it('resolves an eligible CAPTCHA pass through the exact-case system path', async () => {
    const {
      captchaChallengeService,
      member,
      repository,
      service,
      threadManager,
      userModerationService,
    } = buildService([applyCaptchaPassRequest]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(captchaChallengeService.evaluatePassedChallenge).toHaveBeenCalledWith({
      challengeId: 'challenge-1',
      expectedCaseRevision: 2,
      generation: 1,
      targetUserId: 'user-1',
      verificationEventId: 'ver-1',
    });
    expect(threadManager.sendCaptchaStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'CAPTCHA passed.'
    );
    expect(userModerationService.resolveCaptchaCase).toHaveBeenCalledWith(member, {
      challengeId: 'challenge-1',
      expectedCaseRevision: 2,
      generation: 1,
      verificationEventId: 'ver-1',
    });
    expect(repository.completed[0]).toEqual({
      id: 'captcha-pass-request-1',
      result: expect.objectContaining({
        action_type: ModerationActionRequestType.APPLY_CAPTCHA_PASS,
        resolved: true,
      }),
    });
    expect(repository.failed).toEqual([]);
  });

  it('keeps a passed challenge retryable when the case presentation cannot update', async () => {
    const { notificationManager, repository, service, threadManager, userModerationService } =
      buildService([applyCaptchaPassRequest]);
    notificationManager.updateCaptchaChallengePresentation.mockResolvedValueOnce(false);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(threadManager.sendCaptchaStatus).not.toHaveBeenCalled();
    expectUnresolvedPass(
      userModerationService,
      repository,
      'Failed to refresh passed CAPTCHA presentation for case ver-1.'
    );
  });

  it('keeps a passed challenge retryable when its completion status cannot be delivered', async () => {
    const { repository, service, threadManager, userModerationService } = buildService([
      applyCaptchaPassRequest,
    ]);
    threadManager.sendCaptchaStatus.mockResolvedValueOnce(false);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectUnresolvedPass(
      userModerationService,
      repository,
      'Failed to deliver CAPTCHA completion for case ver-1.'
    );
  });

  it('does not post completion after a moderator resolves the case first', async () => {
    const {
      captchaChallengeService,
      notificationManager,
      repository,
      service,
      threadManager,
      userModerationService,
      verificationEventRepository,
    } = buildService([applyCaptchaPassRequest]);
    captchaChallengeService.evaluatePassedChallenge.mockResolvedValueOnce({
      status: 'held',
      reason: 'case_changed',
    } as any);
    verificationEventRepository.findById
      .mockResolvedValueOnce(pendingCaptchaCase() as any)
      .mockResolvedValueOnce(
        closedCaptchaCase({ case_revision: 2, resolved_by: 'moderator-1' }) as any
      );
    verificationEventRepository.claimCaptchaPresentation.mockResolvedValueOnce(null);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(threadManager.sendCaptchaStatus).not.toHaveBeenCalled();
    expect(userModerationService.resolveCaptchaCase).not.toHaveBeenCalled();
    expect(notificationManager.updateCaptchaChallengePresentation).toHaveBeenCalledWith(
      expect.objectContaining({ status: VerificationStatus.CLOSED_NO_ACTION }),
      expect.objectContaining({ id: 'challenge-1' })
    );
    expect(repository.completed[0]).toEqual({
      id: 'captcha-pass-request-1',
      result: expect.objectContaining({ held_reason: 'case_changed', resolved: false }),
    });
  });

  it('records a held pass when the pending case becomes nonstandard before presentation', async () => {
    const {
      captchaChallengeService,
      notificationManager,
      repository,
      service,
      threadManager,
      userModerationService,
      verificationEventRepository,
    } = buildService([applyCaptchaPassRequest]);
    captchaChallengeService.evaluatePassedChallenge.mockResolvedValueOnce({
      status: 'held',
      reason: 'case_kind_changed',
    } as any);
    const compromisedCase = {
      id: 'ver-1',
      private_evidence_thread_id: 'evidence-thread-1',
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      case_revision: 2,
      containment_status: CaseContainmentStatus.CONTAINED,
      server_id: 'guild-1',
      status: VerificationStatus.PENDING,
      thread_id: 'thread-1',
      user_id: 'user-1',
    } as any;
    verificationEventRepository.findById.mockResolvedValue(compromisedCase);
    verificationEventRepository.claimCaptchaPresentation.mockResolvedValueOnce(null);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(notificationManager.updateCaptchaChallengePresentation).toHaveBeenCalledWith(
      compromisedCase,
      expect.objectContaining({ id: 'challenge-1' })
    );
    expect(threadManager.sendCaptchaStatus).not.toHaveBeenCalled();
    expect(notificationManager.notifyCaptchaAttention).toHaveBeenCalledWith(
      compromisedCase,
      'automatic_resolution_held'
    );
    expect(userModerationService.resolveCaptchaCase).not.toHaveBeenCalled();
    expect(repository.completed[0]).toEqual({
      id: 'captcha-pass-request-1',
      result: expect.objectContaining({
        effect: 'held',
        held_reason: 'case_kind_changed',
        resolved: false,
      }),
    });
  });

  it('resumes exact-case CAPTCHA finalization after the case commit', async () => {
    const {
      captchaChallengeService,
      member,
      notificationManager,
      repository,
      service,
      threadManager,
      userModerationService,
      verificationEventRepository,
    } = buildService([applyCaptchaPassRequest]);
    committedCaptchaPass(captchaChallengeService, verificationEventRepository);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.resolveCaptchaCase).toHaveBeenCalledWith(member, {
      challengeId: 'challenge-1',
      expectedCaseRevision: 2,
      generation: 1,
      verificationEventId: 'ver-1',
    });
    expect(threadManager.sendCaptchaStatus).not.toHaveBeenCalled();
    expect(notificationManager.notifyCaptchaAttention).not.toHaveBeenCalled();
    expect(repository.completed[0]).toEqual({
      id: 'captcha-pass-request-1',
      result: expect.objectContaining({ resolved: true }),
    });
  });

  it('keeps committed CAPTCHA finalization retryable while the member is unavailable', async () => {
    const {
      captchaChallengeService,
      guild,
      repository,
      service,
      userModerationService,
      verificationEventRepository,
    } = buildService([applyCaptchaPassRequest]);
    committedCaptchaPass(captchaChallengeService, verificationEventRepository);
    guild.members.fetch.mockRejectedValueOnce({ code: 10007 });

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectUnresolvedPass(
      userModerationService,
      repository,
      'CAPTCHA case ver-1 was resolved, but the member is unavailable for finalization.'
    );
  });

  it('holds a trap pass when the automatic decision lacks its binding', async () => {
    const {
      captchaChallengeService,
      repository,
      service,
      userModerationService,
      verificationEventRepository,
    } = buildService([applyCaptchaPassRequest]);
    await automaticTrapPass(captchaChallengeService, verificationEventRepository);
    await expect(service.processPendingRequests()).resolves.toBe(1);
    expect(userModerationService.resolveCaptchaCase).not.toHaveBeenCalled();
    expect(repository.completed[0].result).toMatchObject({
      effect: 'held',
      held_reason: 'trap_check_held',
      resolved: false,
    });
  });

  it('keeps the specific role-review handoff when the trap permission changed at execution', async () => {
    const {
      captchaChallengeService,
      notificationManager,
      repository,
      service,
      userModerationService,
      verificationEventRepository,
    } = buildService([applyCaptchaPassRequest]);
    await automaticTrapPass(captchaChallengeService, verificationEventRepository);
    captchaChallengeService.evaluatePassedChallenge.mockResolvedValueOnce({
      status: 'eligible',
      trap: trapFixture(),
    });
    userModerationService.resolveCaptchaCase.mockResolvedValueOnce({
      status: 'held',
      reason: 'trap_role_review',
    } as never);
    await expect(service.processPendingRequests()).resolves.toBe(1);
    expect(notificationManager.notifyCaptchaAttention).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'trap_role_review'
    );
    expect(repository.completed[0].result).toMatchObject({
      effect: 'held',
      held_reason: 'trap_role_review',
      resolved: false,
    });
  });

  it('records a policy-held pass without claiming member verification', async () => {
    const {
      captchaChallengeService,
      notificationManager,
      repository,
      service,
      userModerationService,
    } = buildService([applyCaptchaPassRequest]);
    captchaChallengeService.evaluatePassedChallenge.mockResolvedValueOnce({
      status: 'held',
      reason: 'policy_changed',
    });
    await expect(service.processPendingRequests()).resolves.toBe(1);
    expect(userModerationService.resolveCaptchaCase).not.toHaveBeenCalled();
    expect(notificationManager.notifyCaptchaAttention).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'automatic_resolution_held'
    );
    expect(repository.completed[0]).toEqual({
      id: 'captcha-pass-request-1',
      result: expect.objectContaining({
        effect: 'held',
        held_reason: 'policy_changed',
        resolved: false,
      }),
    });
  });

  it('records a moderator-issued CAPTCHA pass as evidence without resolving the case', async () => {
    const {
      captchaChallengeService,
      notificationManager,
      repository,
      service,
      userModerationService,
    } = buildService([applyCaptchaPassRequest]);
    captchaChallengeService.evaluatePassedChallenge.mockResolvedValueOnce({
      status: 'evidence_only',
    } as any);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.resolveCaptchaCase).not.toHaveBeenCalled();
    expect(notificationManager.notifyCaptchaAttention).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1' }),
      'evidence_only_pass'
    );
    expect(repository.completed[0]).toEqual({
      id: 'captcha-pass-request-1',
      result: expect.objectContaining({ effect: 'evidence_only', resolved: false }),
    });
  });

  it('keeps an evidence-only CAPTCHA pass retryable when moderator attention fails', async () => {
    const { captchaChallengeService, notificationManager, repository, service } = buildService([
      applyCaptchaPassRequest,
    ]);
    captchaChallengeService.evaluatePassedChallenge.mockResolvedValueOnce({
      status: 'evidence_only',
    } as any);
    notificationManager.notifyCaptchaAttention.mockResolvedValueOnce(false);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectNotificationFailure(repository, 'captcha-pass-request-1');
  });

  it('keeps automatic CAPTCHA resolution retryable after a transient member fetch failure', async () => {
    const { guild, repository, service, threadManager, userModerationService } = buildService([
      applyCaptchaPassRequest,
    ]);
    guild.members.fetch.mockRejectedValueOnce(new Error('Discord unavailable'));

    await expect(service.processPendingRequests()).resolves.toBe(1);

    repository.requests.push(repository.byId.get(applyCaptchaPassRequest.id)!);
    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(threadManager.sendCaptchaStatus).toHaveBeenCalledTimes(1);
    expect(repository.metadataMerges).toContainEqual({
      id: applyCaptchaPassRequest.id,
      metadata: {
        captcha_thread_status_receipt: 'captcha-presentation:challenge-1:1:passed',
      },
    });
    expect(userModerationService.resolveCaptchaCase).toHaveBeenCalledTimes(1);
    expect(repository.completed).toHaveLength(1);
    expect(repository.failed).toEqual([
      { id: 'captcha-pass-request-1', error: 'Discord unavailable' },
    ]);
  });

  it('rejects a CAPTCHA pass request that does not use the dedicated system actor', async () => {
    const { captchaChallengeService, repository, service, userModerationService } = buildService([
      { ...applyCaptchaPassRequest, actor_id: 'moderator-1' },
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(captchaChallengeService.evaluatePassedChallenge).not.toHaveBeenCalled();
    expect(userModerationService.resolveCaptchaCase).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      { id: 'captcha-pass-request-1', error: 'Security-check completion request is invalid.' },
    ]);
  });
});
