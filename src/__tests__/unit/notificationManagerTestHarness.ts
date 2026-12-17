import {
  ChannelType,
  type Client,
  EmbedBuilder,
  Guild,
  GuildMember,
  TextChannel,
  User,
  PermissionFlagsBits,
} from 'discord.js';
import { NotificationManager } from '../../services/NotificationManager';
import { InMemoryDetectionEventsRepository } from '../fakes/inMemoryRepositories';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import { CaptchaChallenge, DetectionType } from '../../repositories/types';
import { IConfigService } from '../../config/ConfigService';
import { notificationChallenge } from '../fakes/notificationChallenges';
import { capturePublicWebUrls } from '../fakes/publicWebUrls';

type MockTextChannel = {
  id?: string;
  type?: ChannelType;
  guildId?: string;
  send: jest.Mock;
  messages: { fetch: jest.Mock };
};

export type MockMessage = {
  id?: string;
  embeds?: EmbedBuilder[];
  edit: jest.Mock;
};

type MockGuildChannel = {
  id: string;
  name?: string;
  type?: ChannelType;
};

type MockChannelPredicate = Parameters<MockGuildChannel[]['find']>[0];

export const buildChannelCollection = (channels: MockGuildChannel[]) => ({
  values: jest.fn(() => channels.values()),
  find: jest.fn((predicate: MockChannelPredicate) =>
    channels.find((channel, index, array) => predicate(channel, index, array))
  ),
});

export const buildMember = (guildId: string, userId: string): GuildMember =>
  ({
    id: userId,
    joinedAt: new Date(),
    guild: {
      id: guildId,
      members: {
        me: { permissions: { has: jest.fn().mockReturnValue(true) } },
      },
    } as unknown as Guild,
    user: {
      id: userId,
      username: 'test-user',
      tag: 'test-user#0001',
      createdTimestamp: Date.now(),
      displayAvatarURL: jest.fn().mockReturnValue('https://example.com/avatar.png'),
    } as unknown as User,
  }) as unknown as GuildMember;

export const buildCaptchaChallenge = (
  overrides: Partial<CaptchaChallenge> = {}
): CaptchaChallenge =>
  notificationChallenge(overrides, {
    requestedAt: '2026-09-02T00:00:00Z',
    expiresAt: '2026-09-03T00:00:00Z',
  });

export const buildSuspiciousDetection = (
  overrides: Partial<DetectionResult> = {}
): DetectionResult => ({
  label: 'SUSPICIOUS',
  confidence: 0.9,
  reasons: ['Suspicious content'],
  triggerSource: DetectionType.SUSPICIOUS_CONTENT,
  triggerContent: 'free discord nitro',
  ...overrides,
});

export function notificationDetection({
  confidence,
  reason,
  detectedAt = new Date(),
}: {
  confidence: number;
  reason: string;
  detectedAt?: Date;
}) {
  return {
    server_id: 'guild-1',
    user_id: 'user-1',
    detection_type: DetectionType.SUSPICIOUS_CONTENT,
    confidence,
    reasons: [reason],
    detected_at: detectedAt,
  };
}

export const buildClientWithBotBanPermission = (): unknown => ({
  guilds: {
    fetch: jest.fn().mockResolvedValue({
      members: {
        me: { permissions: { has: jest.fn().mockReturnValue(true) } },
      },
    }),
  },
});

export const extractLabels = (components: unknown[]): string[] => {
  return components.flatMap((row) =>
    ((row as { components?: unknown[] }).components ?? []).map(
      (button) => (button as { data?: { label?: string } }).data?.label ?? ''
    )
  );
};

export const extractCustomIds = (components: unknown[]): string[] => {
  return components.flatMap((row) =>
    ((row as { components?: unknown[] }).components ?? []).map(
      (button) => (button as { data?: { custom_id?: string } }).data?.custom_id ?? ''
    )
  );
};

export const extractUrls = (components: unknown[]): string[] => {
  return components.flatMap((row) =>
    ((row as { components?: unknown[] }).components ?? [])
      .map((button) => (button as { data?: { url?: string } }).data?.url)
      .filter((url): url is string => typeof url === 'string')
  );
};

export function setupNotifications() {
  const webUrls = capturePublicWebUrls();

  let detectionRepository: InMemoryDetectionEventsRepository;
  let adminChannel: MockTextChannel;
  let configService: IConfigService;

  beforeEach(() => {
    webUrls.clear();
    detectionRepository = new InMemoryDetectionEventsRepository();
    adminChannel = {
      id: 'admin-channel',
      type: ChannelType.GuildText,
      guildId: 'guild-1',
      send: jest.fn(),
      messages: {
        fetch: jest.fn(),
      },
    };
    configService = {
      getAdminChannel: jest.fn().mockResolvedValue(adminChannel as unknown as TextChannel),
      getServerConfig: jest.fn().mockResolvedValue({
        admin_notification_role_id: null,
        settings: {},
      } as any),
      updateServerConfig: jest.fn().mockResolvedValue({}),
      updateServerSettings: jest.fn().mockResolvedValue({}),
    } as unknown as IConfigService;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    webUrls.restore();
  });

  const createManager = (client: Client = {} as Client): NotificationManager =>
    new NotificationManager(client, configService, detectionRepository);

  return {
    getContext: () => ({ detectionRepository, adminChannel, configService }),
    createManager,
  };
}

export function verificationGuild({
  cached = [],
  fetch,
  create,
}: {
  cached?: MockGuildChannel[];
  fetch: jest.Mock;
  create: jest.Mock;
}) {
  return {
    id: 'guild-1',
    roles: { everyone: { id: 'guild-1' }, cache: { filter: jest.fn().mockReturnValue([]) } },
    channels: { cache: buildChannelCollection(cached), fetch, create },
  } as unknown as Guild;
}

export function pausePersistence() {
  let markPersistenceStarted!: () => void;
  let releasePersistence!: () => void;
  const persistenceStarted = new Promise<void>((resolve) => {
    markPersistenceStarted = resolve;
  });
  const persistenceReleased = new Promise<void>((resolve) => {
    releasePersistence = resolve;
  });
  const recordPersistence = jest.fn(async () => {
    markPersistenceStarted();
    await persistenceReleased;
  });
  return { persistenceStarted, releasePersistence, recordPersistence };
}

export function mockSentMessage(adminChannel: MockTextChannel) {
  const sentMessage: MockMessage = { id: 'message-1', edit: jest.fn() };
  adminChannel.send.mockResolvedValue(sentMessage);
}

export function preservedAttachmentPermissions() {
  return {
    existed: true,
    allow: PermissionFlagsBits.AttachFiles.toString(),
    deny: PermissionFlagsBits.MentionEveryone.toString(),
  };
}
