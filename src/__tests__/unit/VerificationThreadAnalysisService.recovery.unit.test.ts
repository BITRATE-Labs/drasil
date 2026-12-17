import {
  InMemoryDetectionEventsRepository,
  InMemoryVerificationEventRepository,
} from '../fakes/inMemoryRepositories';
import { VerificationThreadAnalysisService } from '../../services/VerificationThreadAnalysisService';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
} from '../../repositories/types';
import { CASE_ROLE_RELEASE_ATTEMPT_PREFIX } from '../../utils/caseRoleRelease';
import {
  buildMessage,
  setupTraceRecording,
  createPendingVerification,
  threadNotifications,
  expectResponseWithoutAnalysis,
  expectReplyEvidence,
} from './verificationThreadAnalysisServiceTestHarness';

function parkedRecoveryThread() {
  return {
    thread_id: 'thread-1',
    case_kind: CaseKind.COMPROMISED_ACCOUNT,
    attention_state: CaseAttentionState.PARKED,
    containment_status: CaseContainmentStatus.CONTAINED,
  };
}

function buildRecoveryService({
  notificationManager,
  verificationRepo,
  detectionRepo,
  moderationQueueService,
}: {
  notificationManager: { notifyVerificationThreadUserResponse: jest.Mock };
  verificationRepo: InMemoryVerificationEventRepository;
  detectionRepo: InMemoryDetectionEventsRepository;
  moderationQueueService: { recordSupportThreadAttention: jest.Mock };
}) {
  return new VerificationThreadAnalysisService(
    { getServerConfig: jest.fn() } as any,
    { analyzeVerificationThreadResponses: jest.fn() } as any,
    notificationManager as any,
    verificationRepo,
    detectionRepo,
    moderationQueueService as any
  );
}

async function expectRecoveryParked(
  verificationRepo: InMemoryVerificationEventRepository,
  eventId: string
) {
  await expect(verificationRepo.findById(eventId)).resolves.toEqual(
    expect.objectContaining({
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.CONTAINED,
    })
  );
}

function respondedRecoveryThread() {
  return {
    ...parkedRecoveryThread(),
    metadata: {
      support_thread_reminder: {
        userRespondedAt: '2026-06-03T11:00:00.000Z',
      },
    },
  };
}

function recoveryReply(
  verificationRepo: InMemoryVerificationEventRepository,
  detectionRepo: InMemoryDetectionEventsRepository,
  moderationQueueService: Parameters<typeof buildRecoveryService>[0]['moderationQueueService']
) {
  const notificationManager = {
    mirrorVerificationThreadMessageToEvidenceThread: jest.fn(),
    notifyVerificationThreadUserResponse: jest.fn(),
  };
  const service = buildRecoveryService({
    notificationManager,
    verificationRepo,
    detectionRepo,
    moderationQueueService,
  });
  const { message } = buildMessage({ content: 'I have my account back.' });
  return { notificationManager, service, message };
}

describe('VerificationThreadAnalysisService (unit)', () => {
  setupTraceRecording();

  it('re-alerts moderators when a parked recovery queue item is recreated', async () => {
    const verificationRepo = new InMemoryVerificationEventRepository();
    const detectionRepo = new InMemoryDetectionEventsRepository();
    const verificationEvent = await createPendingVerification(verificationRepo, null);
    await verificationRepo.update(verificationEvent.id, respondedRecoveryThread());
    const moderationQueueService = {
      recordSupportThreadAttention: jest.fn().mockResolvedValue({ delivered: true, created: true }),
    };
    const notificationManager = {
      updateVerificationThreadAnalysis: jest.fn(),
      mirrorVerificationThreadMessageToEvidenceThread: jest.fn().mockResolvedValue(true),
      notifyVerificationThreadUserResponse: jest.fn(),
    };
    const gptService = { analyzeVerificationThreadResponses: jest.fn() };
    const service = new VerificationThreadAnalysisService(
      { getServerConfig: jest.fn() } as any,
      gptService as any,
      notificationManager as any,
      verificationRepo,
      detectionRepo,
      moderationQueueService as any
    );

    const { message } = buildMessage({ id: 'recovery-msg-2', content: 'I have my account back.' });
    await expect(service.handleThreadMessage(message as any)).resolves.toBe(true);

    expect(moderationQueueService.recordSupportThreadAttention).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      message
    );
    expectResponseWithoutAnalysis(notificationManager, gptService, verificationEvent.id, message);
    expect((await verificationRepo.findById(verificationEvent.id))?.status).toBe(
      VerificationStatus.PENDING
    );
  });

  it('does not repeat the direct recovery alert while queue attention remains open', async () => {
    const verificationRepo = new InMemoryVerificationEventRepository();
    const verificationEvent = await createPendingVerification(verificationRepo, null);
    await verificationRepo.update(verificationEvent.id, respondedRecoveryThread());
    const moderationQueueService = {
      recordSupportThreadAttention: jest
        .fn()
        .mockResolvedValue({ delivered: true, created: false }),
    };
    const notificationManager = threadNotifications();
    const service = buildRecoveryService({
      notificationManager,
      verificationRepo,
      detectionRepo: new InMemoryDetectionEventsRepository(),
      moderationQueueService,
    });
    const { message } = buildMessage({ id: 'recovery-repeat', content: 'One more detail.' });

    await expect(service.handleThreadMessage(message as any)).resolves.toBe(true);

    expect(notificationManager.notifyVerificationThreadUserResponse).not.toHaveBeenCalled();
    await expectRecoveryParked(verificationRepo, verificationEvent.id);
  });

  it('still sends direct recovery attention when the queue write fails', async () => {
    const verificationRepo = new InMemoryVerificationEventRepository();
    const verificationEvent = await createPendingVerification(verificationRepo, null);
    await verificationRepo.update(verificationEvent.id, parkedRecoveryThread());
    const moderationQueueService = {
      recordSupportThreadAttention: jest.fn().mockRejectedValue(new Error('queue unavailable')),
    };
    const notificationManager = threadNotifications();
    const service = buildRecoveryService({
      notificationManager,
      verificationRepo,
      detectionRepo: new InMemoryDetectionEventsRepository(),
      moderationQueueService,
    });
    const { message } = buildMessage({ id: 'recovery-direct', content: 'I am back.' });

    await expect(service.handleThreadMessage(message as any)).resolves.toBe(true);

    expect(notificationManager.notifyVerificationThreadUserResponse).toHaveBeenCalled();
    await expectRecoveryParked(verificationRepo, verificationEvent.id);
  });

  it('still sends direct parked recovery attention when response metadata fails to persist', async () => {
    const verificationRepo = new InMemoryVerificationEventRepository();
    const verificationEvent = await createPendingVerification(verificationRepo, null);
    await verificationRepo.update(verificationEvent.id, parkedRecoveryThread());
    jest
      .spyOn(verificationRepo, 'patchMetadata')
      .mockRejectedValueOnce(new Error('db unavailable'));
    const notificationManager = threadNotifications();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const service = new VerificationThreadAnalysisService(
      { getServerConfig: jest.fn() } as any,
      { analyzeVerificationThreadResponses: jest.fn() } as any,
      notificationManager as any,
      verificationRepo,
      new InMemoryDetectionEventsRepository()
    );
    const { message } = buildMessage({ id: 'recovery-persist-failed', content: 'I am back.' });

    try {
      await expect(service.handleThreadMessage(message as any)).resolves.toBe(true);
    } finally {
      warnSpy.mockRestore();
    }

    expect(notificationManager.notifyVerificationThreadUserResponse).toHaveBeenCalled();
    await expectRecoveryParked(verificationRepo, verificationEvent.id);
  });

  it('returns a parked case to review when no recovery attention delivery succeeds', async () => {
    const verificationRepo = new InMemoryVerificationEventRepository();
    const verificationEvent = await createPendingVerification(verificationRepo, null);
    await verificationRepo.update(verificationEvent.id, {
      ...parkedRecoveryThread(),
      parked_at: new Date(),
      parked_by: 'moderator-1',
    });
    const moderationQueueService = {
      recordSupportThreadAttention: jest.fn().mockRejectedValue(new Error('queue unavailable')),
    };
    const notificationManager = {
      mirrorVerificationThreadMessageToEvidenceThread: jest.fn().mockResolvedValue(false),
      notifyVerificationThreadUserResponse: jest.fn().mockResolvedValue(false),
    };
    const service = buildRecoveryService({
      notificationManager,
      verificationRepo,
      detectionRepo: new InMemoryDetectionEventsRepository(),
      moderationQueueService,
    });
    const { message } = buildMessage({ id: 'recovery-undelivered', content: 'I am back.' });

    await expect(service.handleThreadMessage(message as any)).resolves.toBe(true);

    await expect(verificationRepo.findById(verificationEvent.id)).resolves.toEqual(
      expect.objectContaining({
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.INCOMPLETE,
        parked_at: null,
        parked_by: null,
        metadata: expect.objectContaining({
          recovery_attention_message_id: 'recovery-undelivered',
        }),
      })
    );
  });

  it('uses the persisted thread id when a recovery thread has been renamed', async () => {
    const verificationRepo = new InMemoryVerificationEventRepository();
    const detectionRepo = new InMemoryDetectionEventsRepository();
    const verificationEvent = await createPendingVerification(verificationRepo, null);
    await verificationRepo.update(verificationEvent.id, parkedRecoveryThread());
    const moderationQueueService = {
      recordSupportThreadAttention: jest.fn().mockResolvedValue({ delivered: true, created: true }),
    };
    const notificationManager = threadNotifications();
    const service = buildRecoveryService({
      notificationManager,
      verificationRepo,
      detectionRepo,
      moderationQueueService,
    });
    const { message } = buildMessage({
      channel: {
        name: 'Account recovery for runner',
        isThread: () => true,
        messages: { fetch: jest.fn() },
      },
    });

    await expect(service.handleThreadMessage(message as any)).resolves.toBe(true);

    expect(moderationQueueService.recordSupportThreadAttention).toHaveBeenCalled();
    expect(notificationManager.notifyVerificationThreadUserResponse).toHaveBeenCalled();
  });

  it('suppresses recovery attention while a verification release lease is active', async () => {
    const verificationRepo = new InMemoryVerificationEventRepository();
    const detectionRepo = new InMemoryDetectionEventsRepository();
    const verificationEvent = await createPendingVerification(verificationRepo, null);
    await verificationRepo.update(verificationEvent.id, {
      thread_id: 'thread-1',
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      containment_status: CaseContainmentStatus.IN_PROGRESS,
      quarantine_attempt_id: `${CASE_ROLE_RELEASE_ATTEMPT_PREFIX}verify-1`,
      quarantine_lease_renewed_at: new Date(),
    });
    const moderationQueueService = {
      recordSupportThreadAttention: jest.fn(),
    };
    const { notificationManager, service, message } = recoveryReply(
      verificationRepo,
      detectionRepo,
      moderationQueueService
    );

    await expect(service.handleThreadMessage(message as any)).resolves.toBe(true);

    expect(moderationQueueService.recordSupportThreadAttention).not.toHaveBeenCalled();
    expect(notificationManager.notifyVerificationThreadUserResponse).not.toHaveBeenCalled();
    await expectReplyEvidence(verificationRepo, verificationEvent.id, message.id);
  });

  it('does not recreate recovery attention when release wins after the initial case read', async () => {
    const verificationRepo = new InMemoryVerificationEventRepository();
    const detectionRepo = new InMemoryDetectionEventsRepository();
    const verificationEvent = await createPendingVerification(verificationRepo, null);
    await verificationRepo.update(verificationEvent.id, parkedRecoveryThread());
    const claimSpy = jest
      .spyOn(verificationRepo, 'claimAccountQuarantineAttention')
      .mockResolvedValueOnce(null);
    const moderationQueueService = { recordSupportThreadAttention: jest.fn() };
    const { notificationManager, service, message } = recoveryReply(
      verificationRepo,
      detectionRepo,
      moderationQueueService
    );

    await expect(service.handleThreadMessage(message as any)).resolves.toBe(true);

    expect(claimSpy).toHaveBeenCalledWith(
      verificationEvent.id,
      'guild-1',
      'user-1',
      expect.stringMatching(/^case-attention:/)
    );
    expect(moderationQueueService.recordSupportThreadAttention).not.toHaveBeenCalled();
    expect(notificationManager.notifyVerificationThreadUserResponse).not.toHaveBeenCalled();
  });
});
