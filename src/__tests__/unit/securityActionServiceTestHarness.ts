import { Client, Guild, GuildMember, Message, User } from 'discord.js';
import { SecurityActionService } from '../../services/SecurityActionService';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import { DetectionType, VerificationStatus } from '../../repositories/types';
import {
  InMemoryDetectionEventsRepository,
  InMemoryServerMemberRepository,
  InMemoryVerificationEventRepository,
  InMemoryUserRepository,
  InMemoryServerRepository,
  InMemoryReportIntakeRepository,
} from '../fakes/inMemoryRepositories';
import { INotificationManager } from '../../services/NotificationManager';
import { IThreadManager } from '../../services/ThreadManager';
import {
  IUserModerationService,
  ICombinedBanLifecycleService,
} from '../../services/UserModerationService';
import { IAdminActionService } from '../../services/AdminActionService';
import type { IModerationQueueService } from '../../services/ModerationQueueService';
import type { ICaptchaChallengeService } from '../../services/CaptchaChallengeService';
import {
  caseNotificationMocks,
  moderationActionMocks,
  caseThreadMocks,
  banLifecycleMocks,
} from '../fakes/moderationMocks';

export const buildMember = (guildId: string, userId: string): GuildMember => {
  const user = {
    id: userId,
    username: 'test-user',
    globalName: 'Test Global',
    tag: 'test-user#0001',
    displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/5.png',
  } as User;

  return {
    id: userId,
    joinedAt: new Date(),
    displayName: 'Test Display',
    nickname: 'Test Nick',
    displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/4.png',
    client: {
      users: {
        fetch: jest.fn().mockResolvedValue(user),
      },
    },
    guild: { id: guildId } as Guild,
    user,
  } as unknown as GuildMember;
};

export const buildMessage = (guildId: string, channelId: string): Message =>
  ({
    id: 'message-1',
    content: 'free discord nitro',
    channelId,
    url: `https://discord.com/channels/${guildId}/${channelId}/message-1`,
  }) as Message;

export const buildDetection = (overrides: Partial<DetectionResult> = {}): DetectionResult => ({
  label: 'SUSPICIOUS',
  confidence: 0.8,
  reasons: [],
  triggerSource: DetectionType.SUSPICIOUS_CONTENT,
  triggerContent: '',
  ...overrides,
});

export function enableDetectionTestMode(runId: string) {
  const mode = process.env.DRASIL_DETECTION_TEST_MODE;
  const previousRunId = process.env.DRASIL_DETECTION_TEST_RUN_ID;
  process.env.DRASIL_DETECTION_TEST_MODE = 'true';
  process.env.DRASIL_DETECTION_TEST_RUN_ID = runId;
  return () => {
    if (mode !== undefined) process.env.DRASIL_DETECTION_TEST_MODE = mode;
    else delete process.env.DRASIL_DETECTION_TEST_MODE;
    if (previousRunId !== undefined) process.env.DRASIL_DETECTION_TEST_RUN_ID = previousRunId;
    else delete process.env.DRASIL_DETECTION_TEST_RUN_ID;
  };
}

export function suspiciousMessage(message: Message) {
  return buildDetection({
    confidence: 0.9,
    reasons: ['Suspicious content'],
    triggerContent: message.content,
  });
}

export function setupSecurityActions() {
  let detectionEventsRepository: InMemoryDetectionEventsRepository;
  let serverMemberRepository: InMemoryServerMemberRepository;
  let verificationEventRepository: InMemoryVerificationEventRepository;
  let userRepository: InMemoryUserRepository;
  let serverRepository: InMemoryServerRepository;
  let notificationManager: jest.Mocked<INotificationManager>;
  let threadManager: jest.Mocked<IThreadManager>;
  let userModerationService: jest.Mocked<IUserModerationService & ICombinedBanLifecycleService>;
  let adminActionService: jest.Mocked<IAdminActionService>;
  let gptService: { analyzeReportEvidence: jest.Mock; describeProfileImages: jest.Mock };
  let fetchSpy: jest.SpiedFunction<typeof fetch>;
  let timeoutSpy: jest.SpiedFunction<typeof setTimeout>;
  let pendingTimeouts: Set<ReturnType<typeof setTimeout>>;

  const realSetTimeout = global.setTimeout;

  beforeEach(() => {
    pendingTimeouts = new Set();
    timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      const timer = realSetTimeout(callback, delay, ...args);
      pendingTimeouts.add(timer);
      return timer;
    });
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      headers: { get: jest.fn().mockReturnValue('4') },
      arrayBuffer: jest.fn().mockResolvedValue(new Uint8Array([1, 2, 3, 4]).buffer),
    } as unknown as Response);
    detectionEventsRepository = new InMemoryDetectionEventsRepository();
    serverMemberRepository = new InMemoryServerMemberRepository();
    verificationEventRepository = new InMemoryVerificationEventRepository();
    userRepository = new InMemoryUserRepository();
    serverRepository = new InMemoryServerRepository();
    notificationManager = {
      upsertSuspiciousUserNotification: jest.fn().mockResolvedValue({ id: 'notif-1' } as Message),
      ...caseNotificationMocks(),
      notifyCaptchaAttention: jest.fn().mockResolvedValue(true),
      upsertObservedDetectionNotification: jest
        .fn()
        .mockResolvedValue({ id: 'observe-1' } as Message),
    };
    threadManager = caseThreadMocks();
    userModerationService = {
      applyCaseRole: jest.fn().mockImplementation(async (member: GuildMember) => {
        await serverMemberRepository.upsertMember(member.guild.id, member.id, {
          case_role_active: true,
          verification_status: VerificationStatus.PENDING,
        });
        return true;
      }),
      ...moderationActionMocks(),
      ...banLifecycleMocks(),
    };

    adminActionService = {
      recordAction: jest.fn().mockResolvedValue({} as any),
      getActionsForUser: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<IAdminActionService>;
    gptService = {
      analyzeReportEvidence: jest.fn().mockResolvedValue({
        result: 'low_risk',
        confidence: 0.2,
        summary: 'Report evidence looks low risk, but moderators should review context.',
        reasonCodes: ['normal_context'],
        evidenceCategories: [],
        concerns: [],
        recommendedAction: 'manual_review',
        analyzedImageCount: 0,
        model: 'gpt-5.4-mini',
        promptVersion: 'report-triage-v1',
        isFallback: false,
      }),
      describeProfileImages: jest.fn().mockResolvedValue({
        summary: 'Profile images contain **mountains**, ||stars||, and ~~clouds~~.',
        analyzedImageCount: 1,
        model: 'gpt-5.4-mini',
        promptVersion: 'profile-image-description-v2',
        isFallback: false,
      }),
    };
  });

  afterEach(() => {
    // Delayed repair belongs to its test, even when its timer is unref'd.
    for (const timer of pendingTimeouts) clearTimeout(timer);
    timeoutSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  function coreDependencies(client: Client) {
    return [
      notificationManager,
      detectionEventsRepository,
      serverMemberRepository,
      verificationEventRepository,
      userRepository,
      serverRepository,
      adminActionService,
      threadManager,
      userModerationService,
      client,
    ] as const;
  }

  function buildWithoutGpt(client: Client = {} as Client) {
    return new SecurityActionService(...coreDependencies(client));
  }

  const buildService = (
    client: Client = {} as Client,
    {
      moderationQueueService,
      reportIntakeRepository,
      captchaChallengeService,
    }: {
      moderationQueueService?: IModerationQueueService;
      reportIntakeRepository?: InMemoryReportIntakeRepository;
      captchaChallengeService?: ICaptchaChallengeService;
    } = {}
  ): SecurityActionService =>
    new SecurityActionService(
      ...coreDependencies(client),
      gptService as unknown as ConstructorParameters<typeof SecurityActionService>[10],
      undefined,
      moderationQueueService,
      undefined,
      undefined,
      reportIntakeRepository,
      captchaChallengeService
    );

  const createSuspiciousDetection = (
    guildId: string,
    userId: string,
    overrides: Partial<
      Pick<Parameters<InMemoryDetectionEventsRepository['create']>[0], 'confidence' | 'metadata'>
    > = {}
  ) =>
    detectionEventsRepository.create({
      server_id: guildId,
      user_id: userId,
      detection_type: DetectionType.SUSPICIOUS_CONTENT,
      confidence: 0.9,
      reasons: ['Suspicious content'],
      detected_at: new Date(),
      ...overrides,
    });

  async function expectOnlyPendingCase(guildId: string, userId: string) {
    const verificationEvents = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );
    expect(verificationEvents).toHaveLength(1);
    expect(verificationEvents[0].status).toBe(VerificationStatus.PENDING);
    return verificationEvents[0];
  }

  function expectNoCaseThreads() {
    expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
    expect(threadManager.createReportReviewThread).not.toHaveBeenCalled();
  }

  async function expectReportAlertWithoutAi(guildId: string, userId: string, member: GuildMember) {
    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(1);
    expect(detectionEvents[0].metadata?.report_ai).toBeUndefined();
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ triggerSource: DetectionType.USER_REPORT })
    );
  }

  function expectKickWithLifecycle(member: GuildMember, botUser: User, detectionId: string) {
    expect(userModerationService.kickUser).toHaveBeenCalledWith(
      member,
      'Suspected compromised account: high-confidence scam activity detected by Drasil.',
      botUser,
      detectionId,
      expect.objectContaining({
        beforeSend: expect.any(Function),
        acknowledged: expect.any(Function),
      })
    );
  }

  async function enableAutomaticKicks(guildId: string) {
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        message_detection_auto_kick_enabled: true,
        join_detection_auto_kick_enabled: true,
        auto_kick_min_confidence_threshold: 95,
      },
    });
  }

  async function checkMessageDelivery(
    member: GuildMember,
    message: Message,
    check: (delivery: Promise<boolean>) => Promise<void>
  ) {
    const detectionResult: DetectionResult = suspiciousMessage(message);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await check(buildService().handleSuspiciousMessage(member, detectionResult, message));
    } finally {
      consoleErrorSpy.mockRestore();
    }
  }

  const createPendingCase = (guildId: string, userId: string, detectionId: string | null = null) =>
    verificationEventRepository.createFromDetection(
      detectionId,
      guildId,
      userId,
      VerificationStatus.PENDING
    );

  return {
    getContext: () => ({
      detectionEventsRepository,
      serverMemberRepository,
      verificationEventRepository,
      userRepository,
      serverRepository,
      notificationManager,
      threadManager,
      userModerationService,
      adminActionService,
      gptService,
      fetchSpy,
    }),
    realSetTimeout,
    buildWithoutGpt,
    buildService,
    createSuspiciousDetection,
    createPendingCase,
    checkMessageDelivery,
    enableAutomaticKicks,
    expectKickWithLifecycle,
    expectReportAlertWithoutAi,
    expectNoCaseThreads,
    expectOnlyPendingCase,
  };
}

export function clientWithMember(member: GuildMember) {
  return {
    guilds: {
      fetch: jest.fn().mockResolvedValue({
        members: {
          fetch: jest.fn().mockResolvedValue(member),
        },
      }),
    },
  } as unknown as Client;
}

export function testModeExclusion(testRunId: string) {
  return {
    test_mode: true,
    test_run_id: testRunId,
    excluded_from_accounting: true,
    accounting_exclusion_scope: 'server',
    accounting_excluded_by: 'system:test-mode',
    accounting_exclusion_reason: 'Detection test mode',
  };
}
