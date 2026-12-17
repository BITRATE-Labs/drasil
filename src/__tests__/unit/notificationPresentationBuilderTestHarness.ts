import { EmbedBuilder, Guild, GuildMember, User } from 'discord.js';
import { NotificationPresentationBuilder } from '../../services/NotificationPresentationBuilder';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import {
  CaptchaChallenge,
  DetectionEvent,
  DetectionType,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { verificationReferences } from '../fakes/verificationEvents';
import { notificationChallenge } from '../fakes/notificationChallenges';
import { capturePublicWebUrls } from '../fakes/publicWebUrls';

export const buildMember = (): GuildMember =>
  ({
    id: 'user-1',
    displayName: 'Server Nick',
    nickname: 'Server Nick',
    joinedAt: new Date('2026-01-02T00:00:00Z'),
    guild: { id: 'guild-1' } as unknown as Guild,
    user: {
      id: 'user-1',
      username: 'test-user',
      tag: 'test-user#0001',
      globalName: 'Global Name',
      createdTimestamp: new Date('2026-01-01T00:00:00Z').getTime(),
      displayAvatarURL: jest.fn().mockReturnValue('https://example.com/avatar.png'),
    } as unknown as User,
  }) as unknown as GuildMember;

export const buildDetectionResult = (
  overrides: Partial<DetectionResult> = {}
): DetectionResult => ({
  label: 'SUSPICIOUS',
  confidence: 0.9,
  reasons: ['Suspicious content'],
  triggerSource: DetectionType.ADMIN_CASE,
  triggerContent: 'Manual review',
  ...overrides,
});

export const buildDetectionEvent = (overrides: Partial<DetectionEvent> = {}): DetectionEvent => ({
  id: overrides.id ?? 'event-1',
  server_id: overrides.server_id ?? 'guild-1',
  user_id: overrides.user_id ?? 'user-1',
  thread_id: overrides.thread_id ?? null,
  message_id: overrides.message_id ?? null,
  channel_id: overrides.channel_id ?? null,
  detection_type: overrides.detection_type ?? DetectionType.ADMIN_CASE,
  confidence: overrides.confidence ?? 0.9,
  reasons: overrides.reasons ?? ['Suspicious content'],
  detected_at: overrides.detected_at ?? new Date('2026-01-03T00:00:00Z'),
  latest_verification_event_id: overrides.latest_verification_event_id ?? null,
  metadata: overrides.metadata,
  admin_actions: overrides.admin_actions,
});

export const buildVerificationEvent = (
  overrides: Partial<VerificationEvent> = {}
): VerificationEvent => ({
  ...verificationReferences(overrides),
  status: overrides.status ?? VerificationStatus.PENDING,
  case_revision: overrides.case_revision ?? 0,
  case_kind: overrides.case_kind,
  attention_state: overrides.attention_state,
  containment_status: overrides.containment_status,
  created_at: overrides.created_at ?? new Date('2026-01-03T00:00:00Z'),
  updated_at: overrides.updated_at ?? new Date('2026-01-03T00:00:00Z'),
  resolved_at: overrides.resolved_at ?? null,
  resolved_by: overrides.resolved_by ?? null,
  notes: overrides.notes ?? null,
  metadata: overrides.metadata ?? null,
});

export const buildCaptchaChallenge = (
  overrides: Partial<CaptchaChallenge> = {}
): CaptchaChallenge => ({
  ...notificationChallenge(overrides, {
    requestedAt: '2026-01-03T00:00:00Z',
    expiresAt: '2026-01-04T00:00:00Z',
  }),
  history: overrides.history,
});

export const getField = (embed: EmbedBuilder, name: string): string | undefined =>
  embed.data.fields?.find((field) => field.name === name)?.value;

export function setupNotificationPresentation() {
  const builder = new NotificationPresentationBuilder();

  const webUrls = capturePublicWebUrls();

  beforeEach(webUrls.clear);

  afterEach(webUrls.restore);

  return { builder };
}
