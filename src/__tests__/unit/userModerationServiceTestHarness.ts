import type { IRoleGateService } from '../../services/RoleGateService';
import { Guild, GuildMember, User } from 'discord.js';
import { UserModerationService } from '../../services/UserModerationService';
import { AdminActionService } from '../../services/AdminActionService';
import {
  IModerationOutcomeService,
  ModerationOutcomeService,
} from '../../services/ModerationOutcomeService';
import {
  VerificationEvent,
  VerificationStatus,
  CaseKind,
  CaseAttentionState,
  CaseContainmentStatus,
  type ModerationOutcome,
} from '../../repositories/types';
import {
  InMemoryAdminActionRepository,
  InMemoryDetectionEventsRepository,
  InMemoryModerationOutcomeRepository,
  InMemoryServerMemberRepository,
  InMemoryServerRepository,
  InMemoryUserRepository,
  InMemoryVerificationEventRepository,
} from '../fakes/inMemoryRepositories';
import { INotificationManager } from '../../services/NotificationManager';
import { IRoleManager } from '../../services/RoleManager';
import { IThreadManager } from '../../services/ThreadManager';
import type { IModerationQueueService } from '../../services/ModerationQueueService';
import type { IRoleQuarantineService } from '../../services/RoleQuarantineService';
import type { ICaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { initialSuspiciousDetection } from '../fakes/detectionEvents';
import {
  caseNotificationMocks,
  captchaDeliveryMocks,
  threadMaintenanceMocks,
  memberIdentity,
} from '../fakes/moderationMocks';

export const buildMember = (guildId: string, userId: string): GuildMember =>
  ({
    ...memberIdentity(guildId, userId),
    roles: {
      cache: new Map(),
      add: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn().mockResolvedValue(undefined),
    },
    kick: jest.fn().mockResolvedValue(undefined),
    ban: jest.fn().mockResolvedValue(undefined),
  }) as unknown as GuildMember;

export const buildGuildWithBan = (guildId: string, userId: string, reason?: string): Guild =>
  ({
    id: guildId,
    bans: {
      create: jest.fn().mockResolvedValue({ id: userId }),
      fetch: jest.fn().mockResolvedValue({
        reason,
        user: { id: userId, username: 'test-user', tag: 'test-user#0001' },
      }),
    },
  }) as unknown as Guild;

export const buildGuildWithMember = (guildId: string, member: GuildMember): Guild =>
  ({
    id: guildId,
    members: {
      fetch: jest.fn().mockResolvedValue(member),
    },
  }) as unknown as Guild;

export const buildGuildWithoutMember = (guildId: string): Guild =>
  ({
    id: guildId,
    members: {
      fetch: jest.fn().mockRejectedValue(new Error('Unknown member')),
    },
  }) as unknown as Guild;

export function parkedQuarantineState() {
  return {
    case_kind: CaseKind.COMPROMISED_ACCOUNT,
    attention_state: CaseAttentionState.PARKED,
    containment_status: CaseContainmentStatus.CONTAINED,
    parked_at: new Date('2026-08-18T09:00:00.000Z'),
    parked_by: 'moderator-parked',
  };
}

export function initialCaptchaResolution(verificationEventId: string) {
  return {
    challengeId: 'challenge-1',
    expectedCaseRevision: 0,
    generation: 1,
    verificationEventId,
  };
}

export function captchaResolution(
  event: Pick<VerificationEvent, 'id' | 'case_revision'>,
  challengeId: string,
  generation = 1
) {
  return {
    verificationEventId: event.id,
    challengeId,
    generation,
    expectedCaseRevision: event.case_revision,
  };
}

export function setupUserModeration() {
  let serverMemberRepository: InMemoryServerMemberRepository;
  let verificationEventRepository: InMemoryVerificationEventRepository;
  let adminActionRepository: InMemoryAdminActionRepository;
  let moderationOutcomeRepository: InMemoryModerationOutcomeRepository;
  let userRepository: InMemoryUserRepository;
  let serverRepository: InMemoryServerRepository;
  let detectionEventsRepository: InMemoryDetectionEventsRepository;
  let adminActionService: AdminActionService;
  let moderationOutcomeService: ModerationOutcomeService;
  let roleManager: jest.Mocked<IRoleManager>;
  let notificationManager: jest.Mocked<INotificationManager>;
  let threadManager: jest.Mocked<IThreadManager>;

  interface ServiceOverrides {
    roleManager?: IRoleManager;
    moderationOutcomeService?: IModerationOutcomeService;
    moderationQueueService?: IModerationQueueService;
    roleQuarantineService?: IRoleQuarantineService;
    captchaChallengeRepository?: ICaptchaChallengeRepository;
    roleGateService?: IRoleGateService;
  }

  function buildService(overrides: ServiceOverrides = {}): UserModerationService {
    const dependencies = { roleManager, moderationOutcomeService, ...overrides };
    return new UserModerationService(
      serverMemberRepository,
      notificationManager,
      dependencies.roleManager,
      verificationEventRepository,
      adminActionService,
      threadManager,
      undefined,
      dependencies.moderationOutcomeService,
      dependencies.moderationQueueService,
      dependencies.roleQuarantineService,
      dependencies.captchaChallengeRepository,
      detectionEventsRepository,
      dependencies.roleGateService
    );
  }

  async function registerSubject(guildId: string, userId: string) {
    await serverRepository.getOrCreateServer(guildId);
    await userRepository.getOrCreateUser(userId, 'test-user');
  }

  function createPendingCase(
    guildId: string,
    userId: string,
    detectionEventId: string | null = null
  ): Promise<VerificationEvent> {
    return verificationEventRepository.createFromDetection(
      detectionEventId,
      guildId,
      userId,
      VerificationStatus.PENDING
    );
  }

  async function pendingMember(guildId: string, userId: string) {
    const member = buildMember(guildId, userId);
    await registerSubject(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    return { member, verificationEvent };
  }

  async function createParkedCase(guildId: string, userId: string) {
    const verificationEvent = await createPendingCase(guildId, userId);
    await verificationEventRepository.update(verificationEvent.id, parkedQuarantineState());
    return verificationEvent;
  }

  async function registerRestrictedSubject(guildId: string, userId: string) {
    await registerSubject(guildId, userId);
    await serverMemberRepository.upsertMember(guildId, userId, {
      case_role_active: true,
      verification_status: VerificationStatus.PENDING,
    });
  }

  async function createDetectedCase(guildId: string, userId: string) {
    const detectionEvent = await createDetection(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId, detectionEvent.id);
    return { detectionEvent, verificationEvent };
  }

  async function createIncompleteCase(
    guildId: string,
    userId: string,
    overrides: Pick<Partial<VerificationEvent>, 'quarantine_case_role_id'> = {}
  ) {
    const verificationEvent = await createPendingCase(guildId, userId);
    await verificationEventRepository.update(verificationEvent.id, {
      case_kind: CaseKind.COMPROMISED_ACCOUNT,
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.INCOMPLETE,
      ...overrides,
    });
    return verificationEvent;
  }

  function restoredQuarantine(snapshotId: string) {
    return buildRoleQuarantine({
      restoreMemberRoles: jest.fn().mockResolvedValue({
        status: 'restored',
        snapshotId,
        attemptedRoleIds: ['role-1'],
        restoredRoleIds: ['role-1'],
        skippedRoles: [],
        failedRestores: [],
      }),
      abandonActiveSnapshot: jest
        .fn()
        .mockResolvedValue({ status: 'no_active_snapshot', snapshotId: null }),
    });
  }

  async function expectSingleOutcome(
    guildId: string,
    userId: string,
    expected: Partial<ModerationOutcome>
  ) {
    const outcomes = await moderationOutcomeRepository.findByUserAndServer(userId, guildId);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toEqual(expect.objectContaining(expected));
  }

  function createDetection(guildId: string, userId: string) {
    return detectionEventsRepository.create(initialSuspiciousDetection(guildId, userId));
  }

  function buildRoleQuarantine(
    overrides: Pick<
      jest.Mocked<IRoleQuarantineService>,
      'restoreMemberRoles' | 'abandonActiveSnapshot'
    > &
      Partial<jest.Mocked<IRoleQuarantineService>>
  ): jest.Mocked<IRoleQuarantineService> {
    return {
      previewCompromisedAccount: jest.fn(),
      quarantineCompromisedAccount: jest.fn(),
      quarantineMember: jest.fn(),
      repairCaseRoles: jest.fn(),
      enforceActiveCaseRoleUpdate: jest.fn(),
      ...overrides,
    };
  }

  beforeEach(() => {
    serverMemberRepository = new InMemoryServerMemberRepository();
    verificationEventRepository = new InMemoryVerificationEventRepository();
    adminActionRepository = new InMemoryAdminActionRepository();
    moderationOutcomeRepository = new InMemoryModerationOutcomeRepository();
    userRepository = new InMemoryUserRepository();
    serverRepository = new InMemoryServerRepository();
    detectionEventsRepository = new InMemoryDetectionEventsRepository();
    adminActionService = new AdminActionService(
      adminActionRepository,
      userRepository,
      serverRepository
    );
    moderationOutcomeService = new ModerationOutcomeService(
      moderationOutcomeRepository,
      serverRepository,
      userRepository
    );
    roleManager = {
      assertSafeCaseRole: jest.fn().mockResolvedValue(undefined),
      getCaseRoleId: jest.fn().mockResolvedValue('case-role'),
      assignCaseRole: jest.fn().mockResolvedValue(true),
      removeCaseRole: jest.fn().mockResolvedValue(true),
    };
    notificationManager = {
      upsertSuspiciousUserNotification: jest.fn().mockResolvedValue({} as any),
      ...caseNotificationMocks(),
      upsertObservedDetectionNotification: jest.fn().mockResolvedValue({} as any),
      updateCaptchaChallengePresentation: jest.fn().mockResolvedValue(true),
    };
    threadManager = {
      ...threadMaintenanceMocks(),
      ...captchaDeliveryMocks(),
      createVerificationThread: jest.fn().mockResolvedValue({} as any),
      createReportReviewThread: jest.fn().mockResolvedValue({} as any),
      createPrivateEvidenceThread: jest.fn().mockResolvedValue({} as any),
      createObservedEvidenceThread: jest.fn().mockResolvedValue({} as any),
      createReportIntakeThread: jest.fn().mockResolvedValue({} as any),
      resolveVerificationThread: jest.fn().mockResolvedValue(true),
      reopenVerificationThread: jest.fn().mockResolvedValue(true),
    };
  });

  function abandonedQuarantine() {
    return buildRoleQuarantine({
      restoreMemberRoles: jest.fn(),
      abandonActiveSnapshot: jest
        .fn()
        .mockResolvedValue({ status: 'abandoned', snapshotId: 'role-quarantine-1' }),
    });
  }

  async function observedBanFixture() {
    const f = preemptiveBanFixture();
    await serverRepository.getOrCreateServer(f.guild.id);
    await userRepository.getOrCreateUser(f.userId, 'outside-user');
    const detection = await createDetection(f.guild.id, f.userId);
    await detectionEventsRepository.patchMetadata(detection.id, {
      observed_notification_message_id: 'observed-message',
    });
    return { ...f, detection };
  }

  function preemptiveBanFixture() {
    const userId = '123456789012345678';
    const moderator = { id: 'moderator' } as User;
    const target = { id: userId, tag: 'outside-user', username: 'outside-user' } as User;
    const guild = {
      id: 'preemptive-guild',
      ownerId: 'owner',
      client: { user: { id: 'bot' }, users: { fetch: jest.fn().mockResolvedValue(target) } },
      bans: {
        fetch: jest.fn().mockRejectedValue({ code: 10026 }),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const service = buildService();
    return {
      userId,
      moderator,
      target,
      guild,
      service,
      run: () =>
        service.banUserById(guild as unknown as Guild, userId, 'Pre-emptive moderation', moderator),
    };
  }

  return {
    getContext: () => ({
      serverMemberRepository,
      verificationEventRepository,
      adminActionRepository,
      moderationOutcomeRepository,
      userRepository,
      serverRepository,
      detectionEventsRepository,
      adminActionService,
      roleManager,
      notificationManager,
      threadManager,
    }),
    buildService,
    registerSubject,
    createPendingCase,
    pendingMember,
    createParkedCase,
    expectSingleOutcome,
    restoredQuarantine,
    createIncompleteCase,
    createDetectedCase,
    registerRestrictedSubject,
    createDetection,
    buildRoleQuarantine,
    abandonedQuarantine,
    observedBanFixture,
    preemptiveBanFixture,
  };
}
