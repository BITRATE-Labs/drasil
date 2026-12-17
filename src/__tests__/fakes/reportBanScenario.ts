import { mock } from 'jest-mock-extended';
import type { Client, Guild, GuildMember, User } from 'discord.js';
import { createBotApplication } from '../../application/createBotApplication';
import type { IIntegrityAuditService } from '../../services/IntegrityAuditService';
import type { ICaseThreadClosureSweepService } from '../../services/CaseThreadClosureSweepService';
import { ModerationActionRequestService } from '../../services/ModerationActionRequestService';
import { SecurityActionService } from '../../services/SecurityActionService';
import type { IServerRepository } from '../../repositories/ServerRepository';
import type { IUserRepository } from '../../repositories/UserRepository';
import type { IDetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import type { IReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import type { IModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import type { IServerMemberRepository } from '../../repositories/ServerMemberRepository';
import type { UserModerationService } from '../../services/UserModerationService';
import type { ModerationEvidenceService } from '../../services/ModerationEvidenceService';
import type { AdminActionService } from '../../services/AdminActionService';
import {
  DetectionType,
  ModerationActionRequestType,
  ReportIntakeStatus,
  type ModerationActionRequest,
  type DetectionEvent,
} from '../../repositories/types';

export function reportBanGuild(user: User) {
  const moderator = { id: 'moderator' } as User;
  const ban = jest.fn().mockResolvedValue(undefined);
  const banFetch = jest.fn().mockResolvedValue({ user });
  const guild = {
    id: 'guild',
    roles: { fetch: jest.fn() },
    bans: { create: ban, fetch: banFetch },
    members: {
      fetch: jest.fn(),
      fetchMe: jest.fn().mockResolvedValue({ permissions: { has: () => true } }),
    },
  } as unknown as Guild;
  return { moderator, ban, banFetch, guild };
}

export function reportBanMember(
  guild: Guild,
  moderator: User,
  user: User,
  ban: jest.Mock,
  joinedAt?: Date
) {
  const member = {
    id: user.id,
    ...(joinedAt === undefined ? {} : { joinedAt }),
    guild,
    user,
    client: { users: { fetch: jest.fn().mockResolvedValue(user) } },
    ban,
  } as unknown as GuildMember;
  (guild.members.fetch as jest.Mock).mockImplementation(async (id) =>
    (typeof id === 'object' ? id.user : id) === moderator.id
      ? {
          id: moderator.id,
          permissions: { has: () => true, bitfield: 8n },
          roles: { cache: new Map() },
        }
      : member
  );
  return member;
}

export function reportBanQueueCleanup() {
  return {
    deleteObservedAlertMirror: jest.fn().mockResolvedValue(undefined),
    deleteReportThreadAttention: jest.fn().mockResolvedValue(undefined),
    deleteCaseMirror: jest.fn().mockResolvedValue(undefined),
    deleteCaseAttention: jest.fn().mockResolvedValue(undefined),
  };
}

type ReportStorage = {
  detections: IDetectionEventsRepository;
  reports: IReportIntakeRepository;
  requests: IModerationActionRequestRepository;
};

type ReportActors = { guild: Guild; user: User; moderator: User };

type ReportBanDependencies = {
  client: Client;
  moderation: UserModerationService;
  cases: IVerificationEventRepository;
  queue: Record<string, jest.Mock>;
};

export function createReportSecurity({
  members,
  users,
  servers,
  actions,
  notifications,
  threads,
  analytics,
  evidence,
  client,
  moderation,
  cases,
  queue,
  detections,
  reports,
  requests,
}: ReportStorage &
  ReportBanDependencies & {
    members: IServerMemberRepository;
    users: IUserRepository;
    servers: IServerRepository;
    actions: AdminActionService;
    notifications: Record<string, jest.Mock>;
    threads: Record<string, jest.Mock>;
    analytics: Record<string, jest.Mock>;
    evidence: ModerationEvidenceService;
  }) {
  const security = new SecurityActionService(
    notifications as never,
    detections,
    members,
    cases,
    users,
    servers,
    actions,
    threads as never,
    moderation,
    client,
    undefined,
    analytics as never,
    queue as never,
    undefined,
    undefined,
    reports,
    undefined,
    undefined,
    evidence,
    requests
  );
  return security;
}

export async function queueReportBan({
  guild,
  user,
  moderator,
  reports,
  detections,
  requests,
  withReport,
}: ReportStorage & ReportActors & { withReport: boolean }) {
  const report = await reports.create({
    serverId: guild.id,
    reporterId: 'reporter',
    confirmedTargetUserId: user.id,
    status: ReportIntakeStatus.SUBMITTED,
    metadata: { reporter_evidence: 'kept' },
  });
  const detection = await detections.create({
    server_id: guild.id,
    user_id: user.id,
    detection_type: DetectionType.USER_REPORT,
    confidence: 1,
    metadata: withReport ? { reportIntakeId: report.id } : {},
  });
  const request = await requests.enqueue({
    serverId: guild.id,
    actorId: moderator.id,
    actorSurface: 'web',
    targetUserId: user.id,
    ...(withReport ? { reportIntakeId: report.id } : {}),
    detectionEventId: detection.id,
    actionType: ModerationActionRequestType.BAN_OBSERVED_DETECTION,
    idempotencyKey: 'ban:report',
    metadata: { reason: 'Confirmed spam' },
  });
  return { report, detection, request };
}

export function reportBanExecution({
  guild,
  user,
  moderator,
  member,
  security,
  detection,
  request,
}: ReportActors & {
  member: GuildMember;
  security: SecurityActionService;
  detection: DetectionEvent;
  request: ModerationActionRequest;
}) {
  const execute = (byId = false) =>
    byId
      ? security.banObservedDetectionById(
          guild,
          user.id,
          detection.id,
          moderator,
          'Confirmed spam',
          request
        )
      : security.banObservedDetection(member, detection.id, moderator, 'Confirmed spam', request);
  return execute;
}

type ApplicationDependencies = Parameters<typeof createBotApplication>[0];

export function buildReportBanWorker({
  client,
  requests,
  security,
  moderation,
  detections,
  cases,
  queue,
  adapters,
}: ReportBanDependencies &
  Pick<ReportStorage, 'requests' | 'detections'> & {
    security: SecurityActionService;
    adapters: Pick<
      ApplicationDependencies,
      | 'productAnalyticsService'
      | 'setupDiagnosticsService'
      | 'threadManager'
      | 'notificationManager'
    >;
  }) {
  const config = {
    getServerConfig: jest
      .fn()
      .mockResolvedValue({ settings: { moderator_ban_action_enabled: true } }),
  };
  const application = createBotApplication({
    ...adapters,
    reportIntakeService: {} as any,
    integrityAuditService: mock<IIntegrityAuditService>(),
    caseThreadClosureSweepService: mock<ICaseThreadClosureSweepService>(),
    messageDeletionJobs: {} as never,
    messageCleanupService: {} as never,
    captchaChallengeService: null,

    accountQuarantineService: null,
    client,
    actionRequests: requests,
    configService: config as never,
    securityActionService: security,
    userModerationService: moderation,
    detectionEventsRepository: detections,
    verificationEventRepository: cases,
    roleGateService: null,
    queueService: queue as never,
    queueRepository: {} as never,
  });
  const worker = () => new ModerationActionRequestService(requests, application, {} as never);
  return { config, application, worker };
}

export async function expectReportBanGuardsReleased(f: {
  reports: Pick<IReportIntakeRepository, 'findById'>;
  report: { id: string };
  detections: Pick<IDetectionEventsRepository, 'findById'>;
  detection: { id: string };
}) {
  expect((await f.reports.findById(f.report.id))?.metadata).not.toHaveProperty(
    'report_ban_operation_id'
  );
  expect((await f.detections.findById(f.detection.id))?.metadata).not.toHaveProperty(
    'observed_action'
  );
}
