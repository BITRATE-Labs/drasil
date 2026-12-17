import { PermissionsBitField } from 'discord.js';
import { InMemoryVerificationEventRepository } from '../fakes/inMemoryRepositories';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
} from '../../repositories/types';
import {
  buildHandler,
  buildQuarantineConfigService,
  buildMessage,
} from './eventHandlerTestHarness';

function breachQueue() {
  return {
    recordQuarantineBreachAttention: jest.fn().mockResolvedValue(undefined),
  };
}

function breachNotifier() {
  return {
    notifyAccountQuarantineAttention: jest.fn().mockResolvedValue(true),
  };
}

function parkedBreachCase(
  owner: { user_id?: string; server_id?: string } = {},
  id = 'verification-1'
) {
  return {
    id,
    status: VerificationStatus.PENDING,
    ...owner,
    thread_id: 'recovery-thread',
    case_kind: CaseKind.COMPROMISED_ACCOUNT,
    attention_state: CaseAttentionState.PARKED,
    containment_status: CaseContainmentStatus.CONTAINED,
    quarantine_attempt_id: null,
  };
}

function parkedByModerator(id: string) {
  return {
    ...parkedBreachCase({ user_id: 'user-1', server_id: 'guild-1' }, id),
    parked_at: new Date('2026-08-18T12:00:00.000Z'),
    parked_by: 'moderator-1',
    metadata: {},
  };
}

function breachCaseRepository(activeCase: { id: string }) {
  return {
    findPendingByServer: jest.fn().mockResolvedValue([activeCase]),
    findActiveByUserAndServer: jest.fn().mockResolvedValue(activeCase),
  };
}

async function expectDirectBreachNotification(
  handler: ReturnType<typeof buildHandler>,
  notificationManager: ReturnType<typeof breachNotifier>,
  activeCase: ReturnType<typeof parkedBreachCase>
) {
  const message = buildMessage(new PermissionsBitField());
  await (handler as any).recordParkedQuarantineBreach(message);
  expect(notificationManager.notifyAccountQuarantineAttention).toHaveBeenCalledWith(
    activeCase,
    'containment_breach',
    message
  );
}

describe('EventHandler (unit)', () => {
  it('records a parked quarantine breach before report-intake handling returns', async () => {
    const activeCase = parkedBreachCase();
    const moderationQueueService = breachQueue();
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn().mockResolvedValue(activeCase),
    };
    const reportIntakeService = { handleThreadMessage: jest.fn().mockResolvedValue(true) };
    const reportIntakeAgentService = { scheduleAnalysisForThreadMessage: jest.fn() };
    const detectionOrchestrator = { detectMessage: jest.fn(), detectNewJoin: jest.fn() };
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      moderationQueueService,
      verificationEventRepository,
      reportIntakeService,
      reportIntakeAgentService,
      detectionOrchestrator,
    });
    const message = buildMessage(new PermissionsBitField()) as any;
    message.channelId = 'report-intake-thread';
    message.channel = { isThread: jest.fn().mockReturnValue(true), name: 'report-intake-test' };

    await (handler as any).handleMessage(message);

    expect(moderationQueueService.recordQuarantineBreachAttention).toHaveBeenCalledWith(
      activeCase,
      message
    );
    expect(reportIntakeService.handleThreadMessage).toHaveBeenCalledWith(message);
    expect(reportIntakeAgentService.scheduleAnalysisForThreadMessage).toHaveBeenCalledWith(message);
    expect(detectionOrchestrator.detectMessage).not.toHaveBeenCalled();
  });

  it('directly notifies admins of a parked breach without a moderation queue', async () => {
    const activeCase = parkedBreachCase({ user_id: 'user-1' });
    const notificationManager = breachNotifier();
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      notificationManager,
      verificationEventRepository: breachCaseRepository(activeCase),
    });
    await expectDirectBreachNotification(handler, notificationManager, activeCase);
  });

  it('directly notifies admins when the optional breach queue write fails', async () => {
    const activeCase = parkedBreachCase({ user_id: 'user-1', server_id: 'guild-1' });
    const notificationManager = breachNotifier();
    const moderationQueueService = {
      recordQuarantineBreachAttention: jest.fn().mockRejectedValue(new Error('Queue unavailable')),
    };
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      notificationManager,
      moderationQueueService,
      verificationEventRepository: breachCaseRepository(activeCase),
    });
    await expectDirectBreachNotification(handler, notificationManager, activeCase);
  });

  it('deduplicates direct breach notifications while the queue attention item remains open', async () => {
    let currentCase: any = parkedByModerator('verification-deduped-breach');
    const notificationManager = breachNotifier();
    const moderationQueueService = {
      recordQuarantineBreachAttention: jest
        .fn()
        .mockResolvedValueOnce({ delivered: true, created: true })
        .mockResolvedValueOnce({ delivered: true, created: false }),
    };
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      notificationManager,
      moderationQueueService,
      verificationEventRepository: {
        findPendingByServer: jest.fn().mockImplementation(async () => [currentCase]),
        findActiveByUserAndServer: jest.fn().mockImplementation(async () => currentCase),
        claimAccountQuarantineAttention: jest
          .fn()
          .mockImplementation(async (_id, _serverId, _userId, attemptId) => ({
            ...currentCase,
            containment_status: CaseContainmentStatus.IN_PROGRESS,
            quarantine_attempt_id: attemptId,
          })),
        updateQuarantineAttempt: jest.fn().mockImplementation(async (_id, _attemptId, data) => {
          currentCase = {
            ...currentCase,
            ...data,
            metadata: data.metadata ?? currentCase.metadata,
            quarantine_attempt_id: null,
          };
          return currentCase;
        }),
      },
    });
    const firstMessage = buildMessage(new PermissionsBitField());
    (firstMessage as any).id = 'message-1';
    const secondMessage = { ...firstMessage, id: 'message-2' };

    await (handler as any).recordParkedQuarantineBreach(firstMessage);
    await (handler as any).recordParkedQuarantineBreach(secondMessage);

    expect(moderationQueueService.recordQuarantineBreachAttention).toHaveBeenCalledTimes(2);
    expect(notificationManager.notifyAccountQuarantineAttention).toHaveBeenCalledTimes(1);
    expect(currentCase.metadata).toEqual(
      expect.objectContaining({
        breach_attention_direct_notified_at: expect.any(String),
        breach_attention_direct_message_id: firstMessage.id,
      })
    );
  });

  it.each([true, false])(
    'preserves newer metadata after breach attention delivery (direct delivered: %s)',
    async (directDelivered) => {
      const repository = new InMemoryVerificationEventRepository();
      const event = await repository.createFromDetection(
        null,
        'guild-1',
        'user-1',
        VerificationStatus.PENDING
      );
      await repository.update(event.id, {
        thread_id: 'recovery-thread',
        case_kind: CaseKind.COMPROMISED_ACCOUNT,
        attention_state: CaseAttentionState.PARKED,
        containment_status: CaseContainmentStatus.CONTAINED,
        metadata: {
          evidence_bundle: { detection_history_count: 1 },
          support_thread_reminder: { reminderCount: 1 },
        },
      });
      const handler = buildHandler({
        configService: buildQuarantineConfigService(),
        notificationManager: {
          notifyAccountQuarantineAttention: jest.fn().mockImplementation(async () => {
            await repository.patchMetadata(event.id, {
              evidence_bundle: { detection_history_count: 2 },
              support_thread_reminder: { reminderCount: 2 },
            });
            return directDelivered;
          }),
        },
        verificationEventRepository: {
          findPendingByServer: jest.fn(repository.findPendingByServer.bind(repository)),
          findByUserAndServer: jest.fn(repository.findByUserAndServer.bind(repository)),
          findActiveByUserAndServer: jest.fn(repository.findActiveByUserAndServer.bind(repository)),
          claimAccountQuarantineAttention: jest.fn(
            repository.claimAccountQuarantineAttention.bind(repository)
          ),
          updateQuarantineAttempt: jest.fn(repository.updateQuarantineAttempt.bind(repository)),
        },
      });
      const message = buildMessage(new PermissionsBitField());
      await (handler as any).recordParkedQuarantineBreach(message);
      const latest = await repository.findById(event.id);
      expect(latest).toMatchObject({
        status: VerificationStatus.PENDING,
        quarantine_attempt_id: null,
        attention_state: directDelivered
          ? CaseAttentionState.PARKED
          : CaseAttentionState.REVIEW_REQUIRED,
        containment_status: directDelivered
          ? CaseContainmentStatus.CONTAINED
          : CaseContainmentStatus.INCOMPLETE,
        metadata: {
          evidence_bundle: { detection_history_count: 2 },
          support_thread_reminder: { reminderCount: 2 },
        },
      });
      if (directDelivered)
        expect(latest?.metadata).toMatchObject({
          breach_attention_direct_notified_at: expect.any(String),
          breach_attention_direct_message_id: message.id,
        });
      else
        expect(latest?.metadata).toMatchObject({
          breach_attention_delivery_failed_at: expect.any(String),
          breach_attention_message_id: message.id,
        });
    }
  );

  it('returns a breach to durable review when every attention delivery path fails', async () => {
    const activeCase = parkedByModerator('verification-1');
    const updateQuarantineAttempt = jest.fn().mockResolvedValue(activeCase);
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      notificationManager: {
        notifyAccountQuarantineAttention: jest.fn().mockResolvedValue(false),
      },
      moderationQueueService: {
        recordQuarantineBreachAttention: jest.fn().mockResolvedValue(false),
      },
      verificationEventRepository: {
        ...breachCaseRepository(activeCase),
        updateQuarantineAttempt,
      },
    });
    const message = buildMessage(new PermissionsBitField());

    await (handler as any).recordParkedQuarantineBreach(message);

    expect(updateQuarantineAttempt).toHaveBeenCalledWith(
      activeCase.id,
      expect.stringMatching(/^case-attention:/),
      expect.objectContaining({
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.INCOMPLETE,
        parked_at: null,
        parked_by: null,
        metadata: expect.objectContaining({
          breach_attention_message_id: message.id,
        }),
      })
    );
  });

  it('keeps breach monitoring active while compromised containment is incomplete', async () => {
    const activeCase = {
      id: 'verification-incomplete-breach',
      status: VerificationStatus.PENDING,
      user_id: 'user-1',
      server_id: 'guild-1',
      thread_id: 'recovery-thread',
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
      quarantine_attempt_id: null,
      parked_at: null,
      parked_by: null,
      metadata: {},
    };
    const updateQuarantineAttempt = jest.fn().mockResolvedValue(activeCase);
    const moderationQueueService = {
      recordQuarantineBreachAttention: jest.fn().mockResolvedValue(true),
    };
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      notificationManager: {
        notifyAccountQuarantineAttention: jest.fn().mockResolvedValue(true),
      },
      moderationQueueService,
      verificationEventRepository: {
        ...breachCaseRepository(activeCase),
        updateQuarantineAttempt,
      },
    });
    const message = buildMessage(new PermissionsBitField());

    await (handler as any).recordParkedQuarantineBreach(message);

    expect(moderationQueueService.recordQuarantineBreachAttention).toHaveBeenCalled();
    expect(updateQuarantineAttempt).toHaveBeenCalledWith(
      activeCase.id,
      expect.stringMatching(/^case-attention:/),
      expect.objectContaining({
        attention_state: CaseAttentionState.REVIEW_REQUIRED,
        containment_status: CaseContainmentStatus.INCOMPLETE,
        parked_at: null,
        parked_by: null,
      })
    );
  });

  it('suppresses breach attention during an active verification release', async () => {
    const activeCase = {
      id: 'verification-1',
      user_id: 'user-1',
      thread_id: 'recovery-thread',
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
      quarantine_attempt_id: 'case-role-release:active',
      quarantine_lease_renewed_at: new Date(),
    };
    const notificationManager = breachNotifier();
    const moderationQueueService = breachQueue();
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      notificationManager,
      moderationQueueService,
      verificationEventRepository: breachCaseRepository(activeCase),
    });

    await (handler as any).recordParkedQuarantineBreach(buildMessage(new PermissionsBitField()));

    expect(notificationManager.notifyAccountQuarantineAttention).not.toHaveBeenCalled();
    expect(moderationQueueService.recordQuarantineBreachAttention).not.toHaveBeenCalled();
  });

  it('does not recreate breach attention when release wins after the initial case read', async () => {
    const activeCase = parkedBreachCase({ user_id: 'user-1', server_id: 'guild-1' });
    const notificationManager = breachNotifier();
    const moderationQueueService = breachQueue();
    const claimAccountQuarantineAttention = jest.fn().mockResolvedValue(null);
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      notificationManager,
      moderationQueueService,
      verificationEventRepository: {
        ...breachCaseRepository(activeCase),
        claimAccountQuarantineAttention,
      },
    });

    await (handler as any).recordParkedQuarantineBreach(buildMessage(new PermissionsBitField()));

    expect(claimAccountQuarantineAttention).toHaveBeenCalled();
    expect(notificationManager.notifyAccountQuarantineAttention).not.toHaveBeenCalled();
    expect(moderationQueueService.recordQuarantineBreachAttention).not.toHaveBeenCalled();
  });

  it('waits for configuration initialization before evaluating a parked breach', async () => {
    const activeCase = parkedBreachCase();
    const serverConfig = {
      case_role_id: 'case-role-1',
      verification_channel_id: '999999999999999999',
      settings: { account_quarantine_enabled: true },
    };
    let initialized = false;
    const configService = {
      initialize: jest.fn().mockImplementation(async () => {
        initialized = true;
      }),
      getCachedServerConfig: jest
        .fn()
        .mockImplementation(() => (initialized ? serverConfig : undefined)),
      getServerConfig: jest.fn().mockResolvedValue(serverConfig),
      updateServerConfig: jest.fn(),
      updateServerSettings: jest.fn(),
    };
    const moderationQueueService = breachQueue();
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn().mockResolvedValue(activeCase),
    };
    const handler = buildHandler({
      configService,
      moderationQueueService,
      verificationEventRepository,
    });
    const message = buildMessage(new PermissionsBitField());

    await (handler as any).recordParkedQuarantineBreach(message);

    expect(configService.initialize).toHaveBeenCalledTimes(1);
    expect(configService.getCachedServerConfig).toHaveBeenCalledWith('guild-1');
    expect(moderationQueueService.recordQuarantineBreachAttention).toHaveBeenCalledWith(
      activeCase,
      message
    );
  });

  it('does not treat a recovery-thread reply as a quarantine breach', async () => {
    const activeCase = {
      id: 'verification-1',
      thread_id: 'recovery-thread',
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.PARKED,
    };
    const moderationQueueService = breachQueue();
    const verificationEventRepository = {
      findActiveByUserAndServer: jest.fn().mockResolvedValue(activeCase),
    };
    const handler = buildHandler({
      configService: buildQuarantineConfigService(),
      moderationQueueService,
      verificationEventRepository,
    });
    const message = buildMessage(new PermissionsBitField()) as any;
    message.channelId = 'recovery-thread';

    await (handler as any).recordParkedQuarantineBreach(message);

    expect(moderationQueueService.recordQuarantineBreachAttention).not.toHaveBeenCalled();
  });
});
