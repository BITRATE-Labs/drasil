import {
  InMemoryDetectionEventsRepository,
  InMemoryVerificationEventRepository,
} from '../fakes/inMemoryRepositories';

import { VerificationStatus } from '../../repositories/types';
import {
  buildMessage,
  setupTraceRecording,
  suspiciousThreadDetection,
  createPendingVerification,
  analysisNotifications,
  analysisConfig,
  buildAnalysisService,
} from './verificationThreadAnalysisServiceTestHarness';

async function flaggedThread() {
  const verificationRepo = new InMemoryVerificationEventRepository();
  const detectionRepo = new InMemoryDetectionEventsRepository();
  const detectionEvent = await detectionRepo.create(
    suspiciousThreadDetection('Recent suspicious activity')
  );
  const verificationEvent = await createPendingVerification(verificationRepo, detectionEvent.id);
  await verificationRepo.update(verificationEvent.id, {
    thread_id: 'thread-1',
    notification_message_id: 'notif-1',
  });
  return { verificationRepo, detectionRepo, verificationEvent };
}

function memberReply(content: string) {
  return { id: 'msg-1', author: { id: 'user-1' }, content, createdTimestamp: 2 };
}

function normalReplyAnalysis() {
  return {
    analyzeVerificationThreadResponses: jest.fn().mockResolvedValue({
      result: 'OK',
      confidence: 0.67,
      summary: 'Looks like a real user answering normally.',
    }),
  } as any;
}

function restrictRecommendation() {
  return {
    legitimacySignals: [],
    suspicionSignals: ['Does not answer server-specific prompt'],
    recommendedAction: 'restrict',
    model: 'gpt-4o-mini',
    promptVersion: 'verification-thread-legitimacy-v2',
    isFallback: false,
  };
}

async function expectManualReview(
  service: ReturnType<typeof buildAnalysisService>,
  notificationManager: ReturnType<typeof analysisNotifications>,
  eventId: string
) {
  const { message, messages } = buildMessage();
  messages.set('msg-1', memberReply('why do you need to know'));
  await expect(service.handleThreadMessage(message as any)).resolves.toBe(true);
  expect(notificationManager.updateVerificationThreadAnalysis).toHaveBeenCalledWith(
    expect.objectContaining({ id: eventId }),
    expect.objectContaining({ recommendedAction: 'manual_review' }),
    1
  );
}

function replyMetadata() {
  return {
    review_activity: { kind: 'reply', at: '2026-06-03T12:00:00.000Z' },
    subject_evidence_message_ids: ['msg-1'],
    support_thread_reminder: { reminderCount: 0, userRespondedAt: '2026-06-03T12:00:00.000Z' },
  };
}

function enabledAnalysis(
  verificationRepo: InMemoryVerificationEventRepository,
  detectionRepo: InMemoryDetectionEventsRepository,
  gptService: Parameters<typeof buildAnalysisService>[0]['gptService'],
  notificationUpdated: boolean
) {
  const notificationManager = analysisNotifications(
    jest.fn().mockResolvedValue(notificationUpdated)
  );
  const configService = analysisConfig({ enabled: true, limit: 3 });
  const service = buildAnalysisService({
    configService,
    gptService,
    notificationManager,
    verificationRepo,
    detectionRepo,
  });
  return { service, notificationManager };
}

describe('VerificationThreadAnalysisService (unit)', () => {
  const startRecording = setupTraceRecording();

  it('analyzes flagged-user verification replies and updates the admin notification', async () => {
    const { verificationRepo, detectionRepo, verificationEvent } = await flaggedThread();

    const gptService = {
      analyzeVerificationThreadResponses: jest.fn().mockResolvedValue({
        result: 'likely_legitimate',
        confidence: 0.67,
        summary: 'Looks like a real user answering normally.',
        reasonCodes: ['server_context_match'],
        legitimacySignals: ['Mentions weekly speedrun races'],
        suspicionSignals: [],
        recommendedNextQuestion: 'Which category do you run?',
        recommendedAction: 'ask_followup',
        model: 'gpt-4o-mini',
        promptVersion: 'verification-thread-legitimacy-v2',
        isFallback: false,
      }),
    } as any;
    const { service, notificationManager } = enabledAnalysis(
      verificationRepo,
      detectionRepo,
      gptService,
      true
    );

    const { message, messages } = buildMessage();
    messages.set('msg-0', {
      id: 'msg-0',
      author: { id: 'user-1' },
      content: 'Hi, I found the server from the Doom Discord.',
      createdTimestamp: 1,
    });
    messages.set('msg-1', memberReply('I joined for the weekly speedrun races.'));

    const handled = await service.handleThreadMessage(message as any);

    expect(handled).toBe(true);
    expect(gptService.analyzeVerificationThreadResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: 'guild-1',
        userId: 'user-1',
        messages: [
          JSON.stringify({
            role: 'member',
            content: 'Hi, I found the server from the Doom Discord.',
            attachments: [],
          }),
          JSON.stringify({
            role: 'member',
            content: 'I joined for the weekly speedrun races.',
            attachments: [],
          }),
        ],
        detectionReasons: ['Recent suspicious activity'],
      })
    );
    expect(notificationManager.updateVerificationThreadAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEvent.id }),
      expect.objectContaining({ result: 'likely_legitimate', recommendedAction: 'ask_followup' }),
      2
    );
    expect(
      notificationManager.mirrorVerificationThreadMessageToEvidenceThread
    ).toHaveBeenCalledWith(expect.objectContaining({ id: verificationEvent.id }), message);

    const updated = await verificationRepo.findById(verificationEvent.id);
    expect(updated?.metadata).toEqual({
      ...replyMetadata(),
      thread_analysis: {
        analyzedMessageIds: ['msg-1'],
        latestAnalysis: {
          result: 'likely_legitimate',
          confidence: 0.67,
          summary: 'Looks like a real user answering normally.',
          reasonCodes: ['server_context_match'],
          legitimacySignals: ['Mentions weekly speedrun races'],
          suspicionSignals: [],
          recommendedNextQuestion: 'Which category do you run?',
          recommendedAction: 'ask_followup',
          isFallback: false,
          analyzedMessageCount: 2,
        },
      },
    });
  });

  it('downgrades verification restrict recommendations when max action is hints', async () => {
    const recorder = startRecording();
    const { verificationRepo, detectionRepo, verificationEvent } = await flaggedThread();

    const gptService = {
      analyzeVerificationThreadResponses: jest.fn().mockResolvedValue({
        result: 'likely_suspicious',
        confidence: 0.99,
        summary: 'Responses look evasive.',
        reasonCodes: ['evasive_reply'],
        ...restrictRecommendation(),
      }),
    } as any;
    const notificationManager = analysisNotifications(jest.fn().mockResolvedValue(true));
    const configService = analysisConfig({
      enabled: true,
      limit: 3,
      verification_ai_max_action: 'hints',
    });
    const service = buildAnalysisService({
      configService,
      gptService,
      notificationManager,
      verificationRepo,
      detectionRepo,
    });

    await expectManualReview(service, notificationManager, verificationEvent.id);

    const updated = await verificationRepo.findById(verificationEvent.id);
    expect(updated?.metadata).toMatchObject({
      thread_analysis: {
        latestAnalysis: {
          recommendedAction: 'manual_review',
        },
      },
    });
    const root = recorder.spans.find((span) => span.name === 'verification-review');
    expect(root).toBeDefined();
    expect(JSON.parse(String(root?.attributes['langfuse.observation.output']))).toMatchObject({
      actual_outcome: 'notified_and_persisted',
    });
    expect(JSON.parse(String(root?.attributes['langfuse.observation.output']))).toMatchObject({
      recommended_action: 'manual_review',
    });
  });

  it.each([
    {
      name: 'confidence is below the restrict threshold',
      result: 'likely_suspicious',
      confidence: 0.94,
    },
    {
      name: 'result is not suspicious',
      result: 'likely_legitimate',
      confidence: 0.99,
    },
  ])('downgrades verification restrict recommendations when $name', async (analysisCase) => {
    const { verificationRepo, detectionRepo, verificationEvent } = await flaggedThread();

    const gptService = {
      analyzeVerificationThreadResponses: jest.fn().mockResolvedValue({
        result: analysisCase.result,
        confidence: analysisCase.confidence,
        summary: 'Responses need review.',
        reasonCodes: ['reply_review_needed'],
        ...restrictRecommendation(),
      }),
    } as any;
    const notificationManager = analysisNotifications(jest.fn().mockResolvedValue(true));
    const configService = analysisConfig({
      enabled: true,
      limit: 3,
      verification_ai_max_action: 'restrict',
      verification_ai_restrict_threshold: 0.95,
    });
    const service = buildAnalysisService({
      configService,
      gptService,
      notificationManager,
      verificationRepo,
      detectionRepo,
    });

    await expectManualReview(service, notificationManager, verificationEvent.id);
  });

  it('stops analyzing once the configured message limit is reached', async () => {
    const recorder = startRecording();
    const verificationRepo = new InMemoryVerificationEventRepository();
    const detectionRepo = new InMemoryDetectionEventsRepository();
    const verificationEvent = await createPendingVerification(verificationRepo, null);
    await verificationRepo.update(verificationEvent.id, {
      thread_id: 'thread-1',
      notification_message_id: 'notif-1',
      metadata: {
        thread_analysis: {
          analyzedMessageIds: ['msg-0', 'msg-1'],
        },
      },
    });

    const gptService = {
      analyzeVerificationThreadResponses: jest.fn(),
    } as any;
    const notificationManager = analysisNotifications(jest.fn());
    const configService = analysisConfig({ enabled: true, limit: 2 });
    const service = buildAnalysisService({
      configService,
      gptService,
      notificationManager,
      verificationRepo,
      detectionRepo,
    });

    const { message } = buildMessage({ id: 'msg-2' });
    const handled = await service.handleThreadMessage(message as any);

    expect(handled).toBe(true);
    expect(gptService.analyzeVerificationThreadResponses).not.toHaveBeenCalled();
    expect(notificationManager.updateVerificationThreadAnalysis).not.toHaveBeenCalled();
    expect(recorder.spans.some((span) => span.name === 'verification-review')).toBe(false);
  });

  it('does not consume an analysis slot when the notification update fails', async () => {
    const recorder = startRecording();
    const { verificationRepo, detectionRepo, verificationEvent } = await flaggedThread();

    const gptService = normalReplyAnalysis();
    const { service, notificationManager } = enabledAnalysis(
      verificationRepo,
      detectionRepo,
      gptService,
      false
    );
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const { message, messages } = buildMessage();
      messages.set('msg-1', memberReply('I joined for the weekly speedrun races.'));

      const handled = await service.handleThreadMessage(message as any);

      expect(handled).toBe(true);
      expect(notificationManager.updateVerificationThreadAnalysis).toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        `[VerificationThreadAnalysis] Failed to update notification for verification event ${verificationEvent.id}`
      );

      const updated = await verificationRepo.findById(verificationEvent.id);
      expect(updated?.metadata).toEqual({
        ...replyMetadata(),
      });
    } finally {
      warnSpy.mockRestore();
    }
    const root = recorder.spans.find((span) => span.name === 'verification-review');
    expect(root).toBeDefined();
    expect(JSON.parse(String(root?.attributes['langfuse.observation.output']))).toMatchObject({
      actual_outcome: 'delivery_failed',
    });
  });

  it('warns and continues when metadata persistence fails after notification succeeds', async () => {
    const recorder = startRecording();
    const verificationEvent = {
      id: 'verification-1',
      detection_event_id: 'detection-1',
      server_id: 'guild-1',
      user_id: 'user-1',
      status: VerificationStatus.PENDING,
      thread_id: 'thread-1',
      notification_message_id: 'notif-1',
      metadata: null,
      created_at: new Date(),
      updated_at: new Date(),
      resolved_at: null,
      resolved_by: null,
      notes: null,
    } as any;
    const supportThreadReminderMetadata = {
      support_thread_reminder: {
        reminderCount: 0,
        userRespondedAt: '2026-06-03T12:00:00.000Z',
      },
    };
    const verificationRepo = {
      findByThreadId: jest.fn().mockResolvedValue(verificationEvent),
      findById: jest.fn().mockResolvedValue(verificationEvent),
      recordSubjectCaseEvidence: jest.fn().mockResolvedValue({
        ...verificationEvent,
        case_revision: 1,
        metadata: { subject_evidence_message_ids: ['msg-1'] },
      }),
      patchMetadata: jest
        .fn()
        .mockResolvedValueOnce({ ...verificationEvent, metadata: supportThreadReminderMetadata })
        .mockRejectedValueOnce(new Error('db down')),
    } as any;
    const detectionRepo = {
      findById: jest.fn().mockResolvedValue({ reasons: ['Recent suspicious activity'] }),
    } as any;
    const gptService = normalReplyAnalysis();
    const { service, notificationManager } = enabledAnalysis(
      verificationRepo,
      detectionRepo,
      gptService,
      true
    );
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const { message, messages } = buildMessage();
      messages.set('msg-1', memberReply('I joined for the weekly speedrun races.'));

      await expect(service.handleThreadMessage(message as any)).resolves.toBe(true);
      expect(notificationManager.notifyVerificationThreadUserResponse).toHaveBeenCalledWith(
        expect.objectContaining({ id: verificationEvent.id }),
        message
      );
      expect(notificationManager.updateVerificationThreadAnalysis).toHaveBeenCalled();
      expect(verificationRepo.patchMetadata).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledWith(
        '[VerificationThreadAnalysis] Failed to persist metadata for verification event verification-1',
        expect.any(Error)
      );
    } finally {
      warnSpy.mockRestore();
    }
    const root = recorder.spans.find((span) => span.name === 'verification-review');
    expect(root).toBeDefined();
    expect(JSON.parse(String(root?.attributes['langfuse.observation.output']))).toMatchObject({
      actual_outcome: 'notified_persistence_failed',
    });
  });
});
