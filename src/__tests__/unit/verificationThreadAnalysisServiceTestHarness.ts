import { Collection } from 'discord.js';
import { createTracingRecorder } from '../fakes/recordingTracing';
import {
  DetectionType,
  VerificationStatus,
  type VerificationEvent,
} from '../../repositories/types';
import {
  InMemoryVerificationEventRepository,
  InMemoryDetectionEventsRepository,
} from '../fakes/inMemoryRepositories';
import { VerificationThreadAnalysisService } from '../../services/VerificationThreadAnalysisService';

export function setupTraceRecording() {
  let recorder: ReturnType<typeof createTracingRecorder> | undefined;

  afterEach(async () => {
    if (recorder) await recorder.shutdown();
    recorder = undefined;
  });

  return function startRecording() {
    recorder = createTracingRecorder();
    return recorder;
  };
}

export const messageCreatedTimestamp = Date.parse('2026-06-03T12:00:00.000Z');

export function suspiciousThreadDetection(reason: string) {
  return {
    server_id: 'guild-1',
    user_id: 'user-1',
    detection_type: DetectionType.SUSPICIOUS_CONTENT,
    confidence: 0.8,
    reasons: [reason],
  };
}

export const buildMessage = (overrides: Partial<any> = {}) => {
  const messages = new Collection<string, any>();
  const base = {
    id: 'msg-1',
    guildId: 'guild-1',
    channelId: 'thread-1',
    content: 'I joined for the weekly speedrun races.',
    createdTimestamp: messageCreatedTimestamp,
    author: {
      id: 'user-1',
      username: 'runner',
    },
    attachments: new Collection<string, any>(),
    url: 'https://discord.com/channels/guild-1/thread-1/msg-1',
    channel: {
      name: 'Verification: runner',
      isThread: () => true,
      messages: {
        fetch: jest.fn().mockResolvedValue(messages),
      },
    },
    ...overrides,
  };

  return { message: base, messages };
};
export function createPendingVerification(
  repository: InMemoryVerificationEventRepository,
  detectionId: string | null
) {
  return repository.createFromDetection(
    detectionId,
    'guild-1',
    'user-1',
    VerificationStatus.PENDING
  );
}

export async function pendingThreadWithoutDetection(
  fields: Partial<VerificationEvent> & { thread_id: string }
) {
  const verificationRepo = new InMemoryVerificationEventRepository();
  const detectionRepo = new InMemoryDetectionEventsRepository();
  const pending = await createPendingVerification(verificationRepo, null);
  const verificationEvent = await verificationRepo.update(pending.id, fields);
  if (!verificationEvent) throw new Error('Could not prepare the pending verification thread');
  return { verificationRepo, detectionRepo, verificationEvent };
}

export function analysisConfig(input: {
  enabled: boolean;
  limit: number;
  verification_ai_max_action?: 'hints' | 'restrict';
  verification_ai_restrict_threshold?: number;
}) {
  const { enabled, limit, ...policy } = input;
  return {
    getServerConfig: jest.fn().mockResolvedValue({
      settings: {
        verification_ai_thread_analysis_enabled: enabled,
        verification_ai_thread_analysis_message_limit: limit,
        ...policy,
      },
    }),
  } as any;
}

export function threadNotifications() {
  return {
    mirrorVerificationThreadMessageToEvidenceThread: jest.fn().mockResolvedValue(true),
    notifyVerificationThreadUserResponse: jest.fn().mockResolvedValue(true),
  };
}

export function analysisNotifications(update: jest.Mock) {
  return { updateVerificationThreadAnalysis: update, ...threadNotifications() } as any;
}

type AnalysisDependencies = ConstructorParameters<typeof VerificationThreadAnalysisService>;

export function buildAnalysisService({
  configService,
  gptService,
  notificationManager,
  verificationRepo,
  detectionRepo,
}: {
  configService: AnalysisDependencies[0];
  gptService: AnalysisDependencies[1];
  notificationManager: AnalysisDependencies[2];
  verificationRepo: AnalysisDependencies[3];
  detectionRepo: AnalysisDependencies[4];
}) {
  return new VerificationThreadAnalysisService(
    configService,
    gptService,
    notificationManager,
    verificationRepo,
    detectionRepo
  );
}

export function expectResponseWithoutAnalysis(
  notificationManager: { notifyVerificationThreadUserResponse: jest.Mock },
  gptService: { analyzeVerificationThreadResponses: jest.Mock },
  eventId: string,
  message: unknown
) {
  expect(notificationManager.notifyVerificationThreadUserResponse).toHaveBeenCalledWith(
    expect.objectContaining({ id: eventId }),
    message
  );
  expect(gptService.analyzeVerificationThreadResponses).not.toHaveBeenCalled();
}

export async function expectReplyEvidence(
  verificationRepo: InMemoryVerificationEventRepository,
  eventId: string,
  messageId: string
) {
  await expect(verificationRepo.findById(eventId)).resolves.toEqual(
    expect.objectContaining({
      case_revision: 1,
      metadata: expect.objectContaining({ subject_evidence_message_ids: [messageId] }),
    })
  );
}
