import { InMemoryReportIntakeRepository } from '../fakes/inMemoryRepositories';
import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import { createAttentionActions } from '@drasil/application';
import { createBotAttentionMessageDeleter } from '../../application/adapters/attention';
import { type Client } from 'discord.js';
import type { IConfigService } from '../../config/ConfigService';
import type { IDetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import type { IServerRepository } from '../../repositories/ServerRepository';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  DetectionEvent,
  DetectionType,
  Server,
  ServerMember,
  VerificationEvent,
  VerificationStatus,
  ReportIntakeStatus,
} from '../../repositories/types';
import { ModerationQueueService } from '../../services/ModerationQueueService';
import {
  FakeDiscordChannel,
  FakeModerationQueueRepository,
} from './moderationQueueServiceFixtures';

export const buildServer = (): Server => ({
  guild_id: 'guild-1',
  case_role_id: null,
  admin_channel_id: null,
  verification_channel_id: null,
  admin_notification_role_id: 'admin-role',
  heuristic_message_threshold: 5,
  heuristic_message_timeframe_seconds: 10,
  heuristic_suspicious_keywords: [],
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  updated_by: null,
  settings: {
    moderation_queue_channel_id: 'queue-channel',
    moderator_ban_action_enabled: true,
  },
  is_active: true,
});

export const buildVerificationEvent = (): VerificationEvent => ({
  id: 'case-1',
  server_id: 'guild-1',
  user_id: 'user-1',
  detection_event_id: 'det-1',
  thread_id: 'support-thread',
  private_evidence_thread_id: 'evidence-thread',
  notification_channel_id: 'admin-channel',
  notification_message_id: 'admin-message',
  status: VerificationStatus.PENDING,
  case_revision: 0,
  created_at: new Date('2026-06-13T10:00:00Z'),
  updated_at: new Date('2026-06-13T10:00:00Z'),
  resolved_at: null,
  resolved_by: null,
  notes: null,
  metadata: {},
});

export const buildDetectionEvent = (): DetectionEvent => ({
  id: 'det-2',
  server_id: 'guild-1',
  user_id: 'user-2',
  thread_id: null,
  message_id: null,
  channel_id: null,
  detection_type: DetectionType.SUSPICIOUS_CONTENT,
  confidence: 0.91,
  reasons: ['Suspicious link'],
  detected_at: new Date('2026-06-13T11:00:00Z'),
  latest_verification_event_id: null,
  metadata: {
    observed_notification_channel_id: 'admin-channel',
    observed_notification_message_id: 'observed-message',
  },
});

export const buildPendingScreeningMember = (): ServerMember => ({
  server_id: 'guild-1',
  user_id: 'user-pending-screening',
  join_date: new Date('2026-06-01T10:00:00Z'),
  reputation_score: 0,
  case_role_active: false,
  last_verified_at: null,
  last_message_at: null,
  message_count: 0,
  verification_status: VerificationStatus.PENDING,
  last_status_change: null,
  discord_member_pending: true,
  discord_member_pending_since: new Date('2026-06-01T10:00:00Z'),
  discord_member_pending_cleared_at: null,
  discord_member_pending_last_checked_at: new Date('2026-06-08T10:00:00Z'),
  discord_member_pending_digest_sent_at: null,
  created_by: null,
  updated_by: null,
});

export const buildService = (
  input: {
    intakeRepository?: InMemoryReportIntakeRepository;
    fallback?: FakeDiscordChannel;
    server?: Server;
    pendingCases?: VerificationEvent[];
    observedAlerts?: DetectionEvent[];
    queueRepository?: FakeModerationQueueRepository;
    channel?: FakeDiscordChannel;
    channelFetchError?: unknown;
  } = {}
) => {
  const server = input.server ?? buildServer();
  const channel = input.channel ?? new FakeDiscordChannel('queue-channel');
  const queueRepository = input.queueRepository ?? new FakeModerationQueueRepository();
  queueRepository.intakeRepository = input.intakeRepository;
  const configService = {
    getServerConfig: jest.fn(async () => server),
  } as unknown as IConfigService;
  const serverRepository = {
    findAllActive: jest.fn(async () => [server]),
  } as unknown as IServerRepository;
  const verificationRepository = {
    findById: jest.fn(
      async (id: string) => input.pendingCases?.find((event) => event.id === id) ?? null
    ),
    findPendingByServer: jest.fn(async () => input.pendingCases ?? []),
    findReviewablePendingByServer: jest.fn(async () => input.pendingCases ?? []),
  } as unknown as IVerificationEventRepository;
  queueRepository.verificationRepository = verificationRepository;
  const detectionRepository = {
    findUnresolvedObservedNotificationsByServer: jest.fn(async () => input.observedAlerts ?? []),
    findById: jest.fn(
      async (id: string) => input.observedAlerts?.find((event) => event.id === id) ?? null
    ),
  } as unknown as IDetectionEventsRepository;
  const client = {
    user: { id: 'bot' },
    channels: {
      fetch: jest.fn(async (channelId: string) => {
        if (input.channelFetchError !== undefined) {
          throw input.channelFetchError;
        }
        return channelId === channel.id
          ? channel
          : channelId === input.fallback?.id
            ? input.fallback
            : null;
      }),
    },
  } as unknown as Client;

  const service = new ModerationQueueService(
    client,
    configService,
    serverRepository,
    verificationRepository,
    detectionRepository,
    queueRepository,
    input.intakeRepository
  );
  const attention = createAttentionActions({
    repository: queueRepository,
    messageDeleter: createBotAttentionMessageDeleter(service),
    authority: {
      loadFresh: async (guildId, userId) => ({
        guildId,
        userId,
        owner: false,
        present: true,
        permissions: String(1n << 40n),
        roleIds: [],
      }),
    },
  });
  return { channel, queueRepository, service, attention };
};

export async function createReviewIntake(repository: InMemoryReportIntakeRepository) {
  const intake = await repository.create({
    serverId: 'guild-1',
    reporterId: 'reporter',
    threadId: 'thread',
    status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
  });
  const { metadata, analysis } = processingMetadata(intake);
  analysis.outcome = {
    kind: 'admin_review',
    reason: 'no_match',
    candidates: [],
    coverage: { kind: 'unavailable', reason: 'transport' },
    includedEvidenceIds: [],
    excludedEvidenceIds: [],
  };
  analysis.handoff = {
    state: 'pending',
    reason: 'no_match',
    attempts: 0,
    nextDueAt: new Date().toISOString(),
    receipt: 'pending',
  };
  await repository.update(intake.id, { metadata: { ...metadata, analysis } });
  const presentation = await repository.claimPendingPresentation(new Date(), intake.id);
  if (!presentation) throw new Error('Expected a pending intake presentation');
  return presentation.intake;
}
