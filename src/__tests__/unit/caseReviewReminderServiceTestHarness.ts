import type { Client, TextChannel, ThreadChannel } from 'discord.js';
import type { IConfigService } from '../../config/ConfigService';
import type { IServerRepository } from '../../repositories/ServerRepository';
import type { IServerMemberRepository } from '../../repositories/ServerMemberRepository';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaseAttentionState,
  Server,
  ServerMember,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { CaseReviewReminderService } from '../../services/CaseReviewReminderService';
import type { IModerationQueueService } from '../../services/ModerationQueueService';
import type { IStaleCaseDismissalService } from '../../services/StaleCaseDismissalService';
import { capturePublicWebUrls } from '../fakes/publicWebUrls';

export const buildServer = (settings: Server['settings']): Server => ({
  guild_id: 'guild-1',
  case_role_id: null,
  admin_channel_id: 'admin-1',
  verification_channel_id: null,
  admin_notification_role_id: null,
  heuristic_message_threshold: 5,
  heuristic_message_timeframe_seconds: 60,
  heuristic_suspicious_keywords: [],
  created_at: null,
  updated_at: null,
  updated_by: null,
  settings,
  is_active: true,
});

function pendingCaseChannels(overrides: Partial<VerificationEvent>) {
  return {
    thread_id: 'thread_id' in overrides ? (overrides.thread_id ?? null) : 'case-thread-1',
    private_evidence_thread_id: overrides.private_evidence_thread_id ?? 'evidence-thread-1',
    notification_channel_id:
      'notification_channel_id' in overrides ? (overrides.notification_channel_id ?? null) : null,
    notification_message_id:
      'notification_message_id' in overrides
        ? (overrides.notification_message_id ?? null)
        : 'message-1',
  };
}

export const buildPendingCase = (
  updatedAt: Date,
  metadata: VerificationEvent['metadata'] = null,
  overrides: Partial<VerificationEvent> = {}
): VerificationEvent => ({
  id: overrides.id ?? 'ver-1',
  server_id: 'guild-1',
  user_id: overrides.user_id ?? 'user-1',
  detection_event_id: overrides.detection_event_id ?? 'det-1',
  ...pendingCaseChannels(overrides),
  status: overrides.status ?? VerificationStatus.PENDING,
  attention_state: overrides.attention_state ?? CaseAttentionState.REVIEW_REQUIRED,
  containment_status: overrides.containment_status,
  review_after: overrides.review_after,
  case_revision: overrides.case_revision ?? 0,
  created_at: overrides.created_at ?? updatedAt,
  updated_at: updatedAt,
  resolved_at: null,
  resolved_by: null,
  notes: null,
  metadata,
});

export const buildLargePendingCases = (count: number, updatedAt: Date): VerificationEvent[] =>
  Array.from({ length: count }, (_, index) => {
    const suffix = String(index + 1).padStart(2, '0');
    const longId = `${suffix}12345678901234567890123456789012345678901234567890`;

    return buildPendingCase(
      updatedAt,
      {
        source_channel_id: `source-channel-${longId}`,
        source_message_id: `source-message-${longId}`,
      },
      {
        id: `ver-${suffix}`,
        user_id: longId,
        notification_message_id: `admin-message-${longId}`,
        private_evidence_thread_id: `evidence-thread-${longId}`,
        thread_id: `case-thread-${longId}`,
      }
    );
  });

export const buildPendingScreeningMember = (
  overrides: Partial<ServerMember> = {}
): ServerMember => ({
  server_id: 'guild-1',
  user_id: overrides.user_id ?? 'screening-user-1',
  join_date: new Date('2026-05-25T10:00:00.000Z'),
  reputation_score: 0,
  case_role_active: false,
  last_verified_at: null,
  last_message_at: null,
  message_count: 0,
  verification_status: VerificationStatus.PENDING,
  last_status_change: null,
  discord_member_pending: true,
  discord_member_pending_since:
    overrides.discord_member_pending_since ?? new Date('2026-05-25T10:00:00.000Z'),
  discord_member_pending_cleared_at: null,
  discord_member_pending_last_checked_at: null,
  discord_member_pending_digest_sent_at: overrides.discord_member_pending_digest_sent_at ?? null,
  created_by: null,
  updated_by: null,
});

export function buildService(input: {
  server: Server;
  pendingCases: VerificationEvent[];
  longPendingScreeningMembers?: ServerMember[];
  pendingScreeningDigestMembers?: ServerMember[];
  adminSend?: jest.Mock;
  threadSend?: jest.Mock;
  staleCaseDismissalService?: IStaleCaseDismissalService;
}): {
  service: CaseReviewReminderService;
  configService: jest.Mocked<IConfigService>;
  verificationEventRepository: jest.Mocked<IVerificationEventRepository>;
  serverMemberRepository: jest.Mocked<IServerMemberRepository>;
  moderationQueueService: jest.Mocked<IModerationQueueService>;
  client: Client;
} {
  const adminSend = input.adminSend ?? jest.fn().mockResolvedValue(undefined);
  const threadSend = input.threadSend ?? jest.fn().mockResolvedValue(undefined);
  const serverRepository = {
    findAllActive: jest.fn().mockResolvedValue([input.server]),
  } as unknown as jest.Mocked<IServerRepository>;
  const verificationEventRepository = {
    findPendingByServer: jest.fn().mockResolvedValue(input.pendingCases),
    findReviewablePendingByServer: jest.fn().mockResolvedValue(input.pendingCases),
    update: jest.fn().mockResolvedValue({} as VerificationEvent),
    patchMetadata: jest.fn().mockResolvedValue({} as VerificationEvent),
    findById: jest
      .fn()
      .mockImplementation(
        async (id: string) => input.pendingCases.find((event) => event.id === id) ?? null
      ),
  } as unknown as jest.Mocked<IVerificationEventRepository>;
  const serverMemberRepository = {
    findByServerAndUser: jest.fn().mockResolvedValue(null),
    findLongPendingDiscordMembers: jest
      .fn()
      .mockResolvedValue(input.longPendingScreeningMembers ?? []),
    findLongPendingDiscordMembersNeedingDigest: jest
      .fn()
      .mockResolvedValue(input.pendingScreeningDigestMembers ?? []),
    markDiscordMemberPendingDigestSent: jest.fn().mockResolvedValue(0),
  } as unknown as jest.Mocked<IServerMemberRepository>;
  const moderationQueueService = {
    upsertPendingScreeningMember: jest.fn().mockResolvedValue(undefined),
    upsertPendingScreeningMembers: jest.fn().mockResolvedValue(undefined),
    deletePendingScreeningMember: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<IModerationQueueService>;
  const configService = {
    getAdminChannel: jest
      .fn()
      .mockResolvedValue({ id: 'admin-channel-actual', send: adminSend } as unknown as TextChannel),
    updateServerSettings: jest.fn().mockResolvedValue({} as Server),
  } as unknown as jest.Mocked<IConfigService>;
  const client = {
    channels: {
      fetch: jest
        .fn()
        .mockResolvedValue({ isThread: () => true, send: threadSend } as unknown as ThreadChannel),
    },
  } as unknown as Client;

  return {
    service: new CaseReviewReminderService(
      serverRepository,
      verificationEventRepository,
      configService,
      client,
      serverMemberRepository,
      moderationQueueService,
      input.staleCaseDismissalService
    ),
    configService,
    verificationEventRepository,
    serverMemberRepository,
    moderationQueueService,
    client,
  };
}

export function setupCaseReminders(): void {
  const webUrls = capturePublicWebUrls();

  beforeEach(webUrls.clear);

  afterEach(webUrls.restore);
}
