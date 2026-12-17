import { type Client } from 'discord.js';
import { SecurityActionService } from '../../services/SecurityActionService';
import { ServerMemberRepository } from '../../repositories/ServerMemberRepository';
import type { INotificationManager } from '../../services/NotificationManager';
import type { IAdminActionService } from '../../services/AdminActionService';
import type { IThreadManager } from '../../services/ThreadManager';
import type {
  IUserModerationService,
  ICombinedBanLifecycleService,
} from '../../services/UserModerationService';
import { DetectionEventsRepository } from '../../repositories/DetectionEventsRepository';
import { ModerationQueueRepository } from '../../repositories/ModerationQueueRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { ModerationQueueService } from '../../services/ModerationQueueService';
import {
  VerificationEventRepository,
  type IVerificationEventRepository,
} from '../../repositories/VerificationEventRepository';
import { DetectionType, VerificationStatus } from '../../repositories/types';
import type { IConfigService } from '../../config/ConfigService';
import { getPrismaClient } from '../testDb';

export const response = {
  action: 'kick',
  outcome: 'kicked',
  updatedAt: '2026-11-11T00:00:00.000Z',
  failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
  attention: 'required',
  caseId: null,
};

export function suspiciousDetection(detectionEventId: string) {
  return {
    label: 'SUSPICIOUS' as const,
    confidence: 0.8,
    reasons: [],
    triggerSource: DetectionType.SUSPICIOUS_CONTENT,
    triggerContent: '',
    detectionEventId,
  };
}

export async function fixture() {
  const prisma = getPrismaClient();
  const servers = new ServerRepository(prisma);
  const server = await servers.getOrCreateServer('attention-guild');
  await new UserRepository(prisma).getOrCreateUser(
    'attention-user',
    'synthetic',
    new Date('2020-01-01')
  );
  const detections = new DetectionEventsRepository(prisma);
  const queue = new ModerationQueueRepository(prisma);
  const event = await detections.create({
    server_id: server.guild_id,
    user_id: 'attention-user',
    detection_type: DetectionType.SUSPICIOUS_CONTENT,
    confidence: 0.1,
    metadata: { observed_action: 'kick', automatic_moderation_response: response },
  });
  const service = new ModerationQueueService(
    { channels: { fetch: jest.fn() } } as unknown as Client,
    { getServerConfig: async () => server } as unknown as IConfigService,
    servers,
    { findReviewablePendingByServer: async () => [] } as unknown as IVerificationEventRepository,
    detections,
    queue
  );
  function buildSecurity({
    notifications = {} as INotificationManager,
    cases = new VerificationEventRepository(prisma),
    moderation = {} as IUserModerationService & ICombinedBanLifecycleService,
    threads = {} as IThreadManager,
    withQueue = true,
  }: {
    notifications?: INotificationManager;
    cases?: VerificationEventRepository;
    moderation?: IUserModerationService & ICombinedBanLifecycleService;
    threads?: IThreadManager;
    withQueue?: boolean;
  } = {}): SecurityActionService {
    const dependencies = [
      notifications,
      detections,
      new ServerMemberRepository(prisma),
      cases,
      new UserRepository(prisma),
      new ServerRepository(prisma),
      {} as IAdminActionService,
      threads,
      moderation,
      {} as Client,
    ] as const;
    return withQueue
      ? new SecurityActionService(...dependencies, undefined, undefined, service)
      : new SecurityActionService(...dependencies);
  }
  return { prisma, server, detections, queue, event, service, buildSecurity };
}

export function caseRoleFailure() {
  return {
    action_failures: [
      { action: 'case_role', message: 'role_assignment_failed', at: new Date().toISOString() },
    ],
  };
}

export async function pendingAttentionCase(
  f: Awaited<ReturnType<typeof fixture>>,
  metadata: Parameters<VerificationEventRepository['createFromDetection']>[4]
) {
  await f.detections.updateMetadata(f.event.id, {});
  const cases = new VerificationEventRepository(f.prisma);
  const owner = await cases.createFromDetection(
    f.event.id,
    f.server.guild_id,
    'attention-user',
    VerificationStatus.PENDING,
    metadata
  );
  return { cases, owner };
}
