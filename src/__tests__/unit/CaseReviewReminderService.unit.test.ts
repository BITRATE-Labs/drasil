import type { Client, TextChannel, ThreadChannel } from 'discord.js';
import type { IConfigService } from '../../config/ConfigService';
import type { IServerRepository } from '../../repositories/ServerRepository';
import type { IServerMemberRepository } from '../../repositories/ServerMemberRepository';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaseAttentionState,
  CaseContainmentStatus,
  Server,
  ServerMember,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { CaseReviewReminderService } from '../../services/CaseReviewReminderService';
import type { IModerationQueueService } from '../../services/ModerationQueueService';
import {
  getCaseReviewReminderSettings,
  ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY,
  CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY,
} from '../../utils/caseReviewReminderSettings';
import { pendingCaseReviews } from '../../utils/caseReviewQueue';
import { reviewInstruction, reviewOptionDescription } from '../../utils/caseReviewPresentation';

const buildServer = (settings: Server['settings']): Server => ({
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

const buildPendingCase = (
  updatedAt: Date,
  metadata: VerificationEvent['metadata'] = null,
  overrides: Partial<VerificationEvent> = {}
): VerificationEvent => ({
  id: overrides.id ?? 'ver-1',
  server_id: 'guild-1',
  user_id: overrides.user_id ?? 'user-1',
  detection_event_id: overrides.detection_event_id ?? 'det-1',
  thread_id: 'thread_id' in overrides ? (overrides.thread_id ?? null) : 'case-thread-1',
  private_evidence_thread_id: overrides.private_evidence_thread_id ?? 'evidence-thread-1',
  notification_channel_id:
    'notification_channel_id' in overrides ? (overrides.notification_channel_id ?? null) : null,
  notification_message_id:
    'notification_message_id' in overrides
      ? (overrides.notification_message_id ?? null)
      : 'message-1',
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

const buildLargePendingCases = (count: number, updatedAt: Date): VerificationEvent[] =>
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

const buildPendingScreeningMember = (overrides: Partial<ServerMember> = {}): ServerMember => ({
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

function buildService(input: {
  server: Server;
  pendingCases: VerificationEvent[];
  longPendingScreeningMembers?: ServerMember[];
  pendingScreeningDigestMembers?: ServerMember[];
  adminSend?: jest.Mock;
  threadSend?: jest.Mock;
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
      moderationQueueService
    ),
    configService,
    verificationEventRepository,
    serverMemberRepository,
    moderationQueueService,
    client,
  };
}

describe('CaseReviewReminderService (unit)', () => {
  const originalDrasilWebPublicUrl = process.env.DRASIL_WEB_PUBLIC_URL;
  const originalNextPublicAppUrl = process.env.NEXT_PUBLIC_APP_URL;

  beforeEach(() => {
    delete process.env.DRASIL_WEB_PUBLIC_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
  });

  afterEach(() => {
    if (originalDrasilWebPublicUrl === undefined) {
      delete process.env.DRASIL_WEB_PUBLIC_URL;
    } else {
      process.env.DRASIL_WEB_PUBLIC_URL = originalDrasilWebPublicUrl;
    }

    if (originalNextPublicAppUrl === undefined) {
      delete process.env.NEXT_PUBLIC_APP_URL;
    } else {
      process.env.NEXT_PUBLIC_APP_URL = originalNextPublicAppUrl;
    }
  });

  it.each([
    {
      label: 'departed',
      metadata: { membership_state: 'left_or_removed' },
      memberStatus: VerificationStatus.PENDING,
      sends: false,
    },
    { label: 'verified', metadata: {}, memberStatus: VerificationStatus.VERIFIED, sends: false },
    { label: 'banned', metadata: {}, memberStatus: VerificationStatus.BANNED, sends: false },
    {
      label: 'present pending',
      metadata: {},
      memberStatus: VerificationStatus.PENDING,
      sends: true,
    },
  ])(
    'checks current subject eligibility before reminding a $label member',
    async ({ metadata, memberStatus, sends }) => {
      const event = buildPendingCase(new Date('2026-06-02T10:00:00Z'), metadata);
      const threadSend = jest.fn().mockResolvedValue(undefined);
      const { service, serverMemberRepository } = buildService({
        server: buildServer({
          case_review_reminder_stale_hours: 24,
          case_review_reminder_repeat_hours: 24,
          [CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY]: '2026-06-03T10:00:00Z',
        }),
        pendingCases: [event],
        threadSend,
      });
      serverMemberRepository.findByServerAndUser = jest
        .fn()
        .mockResolvedValue({ verification_status: memberStatus });
      await service.runOnce(new Date('2026-06-03T12:00:00Z'));
      expect(threadSend).toHaveBeenCalledTimes(sends ? 1 : 0);
    }
  );

  it.each(['departed', 'resolved'])(
    'rechecks a case that becomes %s during thread lookup',
    async (change) => {
      const event = buildPendingCase(new Date('2026-06-02T10:00:00Z'));
      const threadSend = jest.fn().mockResolvedValue(undefined);
      const { service, verificationEventRepository } = buildService({
        server: buildServer({
          [CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY]: '2026-06-03T10:00:00Z',
        }),
        pendingCases: [event],
        threadSend,
      });
      verificationEventRepository.findById.mockResolvedValue({
        ...event,
        ...(change === 'resolved'
          ? { status: VerificationStatus.BANNED }
          : { metadata: { membership_state: 'left_or_removed' } }),
      });
      await service.runOnce(new Date('2026-06-03T12:00:00Z'));
      expect(threadSend).not.toHaveBeenCalled();
    }
  );

  it('sends a screening-only daily admin batch when a member crosses the threshold', async () => {
    const now = new Date('2026-06-03T12:00:00.000Z');
    const member = buildPendingScreeningMember({
      user_id: 'screening-user-1',
      discord_member_pending_since: new Date('2026-05-25T10:00:00.000Z'),
    });
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service, configService, moderationQueueService, serverMemberRepository } = buildService(
      {
        server: buildServer({ pending_screening_long_pending_days: 7 }),
        pendingCases: [
          buildPendingCase(new Date('2026-06-03T10:00:00.000Z'), null, {
            id: 'fresh-case',
          }),
        ],
        longPendingScreeningMembers: [member],
        pendingScreeningDigestMembers: [member],
        adminSend,
      }
    );

    await service.runOnce(now);

    expect(moderationQueueService.upsertPendingScreeningMembers).toHaveBeenCalledWith(
      'guild-1',
      [member],
      7,
      now
    );
    expect(adminSend).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Daily moderation reminder'),
        allowedMentions: expect.any(Object),
      })
    );
    const content = adminSend.mock.calls[0][0].content;
    expect(content).toContain('Membership screening');
    expect(content).not.toContain('Case review');
    expect(content).toContain('7 days');
    expect(content).toContain('screening-user-1');
    expect(serverMemberRepository.markDiscordMemberPendingDigestSent).toHaveBeenCalledWith(
      'guild-1',
      [{ userId: member.user_id, pendingSince: member.discord_member_pending_since }],
      now
    );
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      [ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY]: now.toISOString(),
    });
  });

  it('keeps already-digested long-pending screening members queued without another digest', async () => {
    const now = new Date('2026-06-03T12:00:00.000Z');
    const member = buildPendingScreeningMember({
      user_id: 'screening-user-2',
      discord_member_pending_digest_sent_at: new Date('2026-06-02T12:00:00.000Z'),
    });
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service, moderationQueueService, serverMemberRepository } = buildService({
      server: buildServer({ pending_screening_long_pending_days: 7 }),
      pendingCases: [],
      longPendingScreeningMembers: [member],
      pendingScreeningDigestMembers: [],
      adminSend,
    });

    await service.runOnce(now);

    expect(moderationQueueService.upsertPendingScreeningMembers).toHaveBeenCalledWith(
      'guild-1',
      [member],
      7,
      now
    );
    expect(adminSend).not.toHaveBeenCalled();
    expect(serverMemberRepository.markDiscordMemberPendingDigestSent).not.toHaveBeenCalled();
  });

  it('defers newly due screening members until the shared repeat window elapses', async () => {
    const now = new Date('2026-06-03T12:00:00.000Z');
    const member = buildPendingScreeningMember();
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service, configService, moderationQueueService, serverMemberRepository } = buildService(
      {
        server: buildServer({
          case_review_reminder_repeat_hours: 24,
          [CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY]: '2026-06-03T10:00:00.000Z',
        }),
        pendingCases: [],
        longPendingScreeningMembers: [member],
        pendingScreeningDigestMembers: [member],
        adminSend,
      }
    );

    await service.runOnce(now);

    expect(moderationQueueService.upsertPendingScreeningMembers).toHaveBeenCalledWith(
      'guild-1',
      [member],
      7,
      now
    );
    expect(adminSend).not.toHaveBeenCalled();
    expect(configService.updateServerSettings).not.toHaveBeenCalled();
    expect(serverMemberRepository.markDiscordMemberPendingDigestSent).not.toHaveBeenCalled();
  });

  it('batches case review and membership screening with one responder-role mention', async () => {
    const now = new Date('2026-06-03T12:00:00.000Z');
    const staleCase = buildPendingCase(new Date('2026-06-02T10:00:00.000Z'));
    const member = buildPendingScreeningMember();
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service, serverMemberRepository } = buildService({
      server: buildServer({
        case_review_reminder_stale_hours: 24,
        case_review_reminder_repeat_hours: 24,
        case_responder_role_ids: ['123456789012345678'],
        case_responder_routing_mode: 'ping_only',
      }),
      pendingCases: [staleCase],
      longPendingScreeningMembers: [member],
      pendingScreeningDigestMembers: [member],
      adminSend,
    });

    await service.runOnce(now);

    expect(adminSend).toHaveBeenCalledTimes(1);
    const payload = adminSend.mock.calls[0][0];
    expect(payload.content).toContain('Daily moderation reminder <@&123456789012345678>');
    expect(payload.content).not.toContain('Case review');
    expect(payload.content.split('\n')[1]).toBe('1 needs review');
    expect(payload.content).toContain('Membership screening');
    expect(payload.allowedMentions.roles).toEqual(['123456789012345678']);
    expect(payload.components).toHaveLength(1);
    expect(serverMemberRepository.markDiscordMemberPendingDigestSent).toHaveBeenCalledWith(
      'guild-1',
      [{ userId: member.user_id, pendingSince: member.discord_member_pending_since }],
      now
    );
  });

  it('does not delay a due support-thread reminder after a screening-only batch', async () => {
    const now = new Date('2026-06-03T12:00:00.000Z');
    const staleCase = buildPendingCase(new Date('2026-06-02T10:00:00.000Z'));
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const threadSend = jest.fn().mockResolvedValue(undefined);
    const { service, verificationEventRepository } = buildService({
      server: buildServer({
        case_review_reminder_stale_hours: 24,
        case_review_reminder_repeat_hours: 24,
        [ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY]: '2026-06-03T10:00:00.000Z',
      }),
      pendingCases: [staleCase],
      adminSend,
      threadSend,
    });

    await service.runOnce(now);

    expect(adminSend).not.toHaveBeenCalled();
    expect(threadSend).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Ticket reminder: 26h elapsed. <@user-1> See above.' })
    );
    expect(verificationEventRepository.patchMetadata).toHaveBeenCalledWith(
      staleCase.id,
      expect.any(Object),
      { touchUpdatedAt: false }
    );
  });

  it('keeps screening batches enabled when case review reminders are disabled', async () => {
    const now = new Date('2026-06-03T12:00:00.000Z');
    const member = buildPendingScreeningMember();
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service, verificationEventRepository, serverMemberRepository } = buildService({
      server: buildServer({ case_review_reminders_enabled: false }),
      pendingCases: [buildPendingCase(new Date('2026-06-02T10:00:00.000Z'))],
      longPendingScreeningMembers: [member],
      pendingScreeningDigestMembers: [member],
      adminSend,
    });

    await service.runOnce(now);

    expect(verificationEventRepository.findReviewablePendingByServer).not.toHaveBeenCalled();
    expect(adminSend).toHaveBeenCalledTimes(1);
    expect(adminSend.mock.calls[0][0].content).toContain('Membership screening');
    expect(adminSend.mock.calls[0][0].content).not.toContain('Case review');
    expect(serverMemberRepository.markDiscordMemberPendingDigestSent).toHaveBeenCalled();
  });

  it('does not mark screening episodes when the daily admin batch fails', async () => {
    const now = new Date('2026-06-03T12:00:00.000Z');
    const member = buildPendingScreeningMember();
    const adminSend = jest.fn().mockRejectedValue(new Error('Discord unavailable'));
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { service, configService, serverMemberRepository } = buildService({
      server: buildServer({}),
      pendingCases: [],
      longPendingScreeningMembers: [member],
      pendingScreeningDigestMembers: [member],
      adminSend,
    });

    try {
      await service.runOnce(now);
    } finally {
      consoleWarn.mockRestore();
    }

    expect(adminSend).toHaveBeenCalledTimes(1);
    expect(configService.updateServerSettings).not.toHaveBeenCalled();
    expect(serverMemberRepository.markDiscordMemberPendingDigestSent).not.toHaveBeenCalled();
  });

  it('includes the screening batch once and stamps every included episode only on success', async () => {
    const now = new Date('2026-06-03T12:00:00Z');
    const members = Array.from({ length: 25 }, (_, index) =>
      buildPendingScreeningMember({ user_id: 'screening-user-' + index })
    );
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service, serverMemberRepository } = buildService({
      server: buildServer({}),
      pendingCases: [],
      pendingScreeningDigestMembers: members,
      longPendingScreeningMembers: members,
      adminSend,
    });
    await service.runOnce(now);
    expect(adminSend).toHaveBeenCalledTimes(1);
    const payload = adminSend.mock.calls[0][0];
    expect(payload.content.length).toBeLessThanOrEqual(1900);
    expect(payload.content).toContain('25 members');
    expect(serverMemberRepository.markDiscordMemberPendingDigestSent).toHaveBeenCalledWith(
      'guild-1',
      members.map((member) => ({
        userId: member.user_id,
        pendingSince: member.discord_member_pending_since,
      })),
      now
    );
  });

  it.each(['all', 'partial', 'changed', 'none'])(
    'summarizes large screening groups only with complete queue delivery (%s)',
    async (mirror) => {
      const now = new Date('2026-06-03T12:00:00Z');
      const members = Array.from({ length: 25 }, (_, i) =>
        buildPendingScreeningMember({ user_id: 'screening-' + i })
      );
      const adminSend = jest.fn().mockResolvedValue(undefined);
      const { service, moderationQueueService, serverMemberRepository } = buildService({
        server: buildServer({}),
        pendingCases: [],
        pendingScreeningDigestMembers: members,
        longPendingScreeningMembers: members,
        adminSend,
      });
      const episodes = new Map(
        members.map((m) => [m.user_id, m.discord_member_pending_since!.getTime()])
      );
      if (mirror === 'partial') episodes.delete(members[0].user_id);
      if (mirror === 'changed') episodes.set(members[0].user_id, now.getTime());
      moderationQueueService.upsertPendingScreeningMembers.mockResolvedValue(
        mirror === 'none' ? null : { channelId: 'queue-id', episodes }
      );
      await service.runOnce(now);
      const payload = adminSend.mock.calls[0][0];
      expect(payload.content).toContain('25 members');
      if (mirror === 'all') {
        expect(payload.content).toContain('<#queue-id>');
        expect(payload.content).not.toContain('<@screening-');
      } else {
        for (const member of members)
          expect(payload.content).toContain('<@' + member.user_id + '>');
      }
      expect(serverMemberRepository.markDiscordMemberPendingDigestSent).toHaveBeenCalledWith(
        'guild-1',
        members.map((m) => ({ userId: m.user_id, pendingSince: m.discord_member_pending_since })),
        now
      );
    }
  );

  it('surfaces fresh trap restriction, delivery and staff alert failures before replies', async () => {
    const now = new Date('2026-06-03T12:00:00Z');
    const recent = new Date(now.getTime() - 60_000);
    const hold = { effect: 'held', decision: 'staff', reason: 'private diagnostic' };
    const failed = { effect: 'delivery_failed', challenge_id: 'check', generation: 1 };
    const pendingCases = [
      buildPendingCase(
        recent,
        { review_activity: { kind: 'reply', at: recent.toISOString() } },
        { id: 'a', user_id: 'reply' }
      ),
      buildPendingCase(
        recent,
        { trap_check_hold: { ...hold, reason: 'trap_compensation_failed' } },
        { id: 'b', user_id: 'restriction' }
      ),
      buildPendingCase(recent, { trap_check: failed }, { id: 'c', user_id: 'delivery' }),
      buildPendingCase(
        recent,
        { trap_check_hold: { ...hold, staff_notice: 'failed' } },
        { id: 'd', user_id: 'alert' }
      ),
      buildPendingCase(
        recent,
        { trap_check: { effect: 'delivered' } },
        { id: 'e', user_id: 'waiting' }
      ),
      buildPendingCase(recent, { trap_check_hold: hold }, { id: 'f', user_id: 'staff' }),
      buildPendingCase(
        recent,
        { trap_check: failed },
        { id: 'g', status: VerificationStatus.VERIFIED }
      ),
      { ...buildPendingCase(recent, { trap_check_hold: hold }), resolved_at: now },
    ];
    const adminSend = jest.fn();
    const { service, client } = buildService({ server: buildServer({}), pendingCases, adminSend });

    await service.runOnce(now);

    expect(adminSend).toHaveBeenCalledTimes(1);
    const content = adminSend.mock.calls[0][0].content;
    expect(content).toContain('5 need review · 1 waiting');
    expect(content).toContain('<@restriction> · Restriction unconfirmed');
    expect(content).toContain('<@delivery> · Security check delivery failed');
    expect(content).toContain('<@alert> · Trap-role check needs staff · Staff alert failed');
    expect(content).not.toMatch(
      /private diagnostic|Case thread failed|Notification failed|<@reply>/
    );
    expect(content.match(/https:\/\//g)).toHaveLength(3);
    expect(client.channels.fetch).not.toHaveBeenCalled();

    const queue = pendingCaseReviews(
      'guild-1',
      pendingCases,
      getCaseReviewReminderSettings(),
      now.getTime()
    );
    expect(queue.actionable.map(({ item }) => item.id)).toEqual(['b', 'c', 'd', 'a', 'f']);
    expect(reviewInstruction(queue.actionable[0])).toMatch(/access now.*restriction/i);
    expect(reviewInstruction(queue.actionable[1])).toMatch(/delivery status.*review the case/i);
    expect(reviewInstruction(queue.actionable[4])).toMatch(/evidence.*access/i);
    expect(reviewOptionDescription(queue.actionable[1], new Map())).toBe(
      'Security check delivery failed'
    );
  });

  it('keeps a failed staff alert actionable when an undelivered replacement is cancelled', () => {
    const now = new Date();
    const metadata = {
      trap_check_hold: { decision: 'staff', effect: 'held', staff_notice: 'failed' },
    };
    const check = {
      id: 'replacement',
      generation: 2,
      request_source: CaptchaChallengeRequestSource.MODERATOR,
      pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      status: CaptchaChallengeStatus.CANCELLED,
      delivered_at: null,
      delivery_error_code: null,
    };
    const queue = pendingCaseReviews(
      'guild-1',
      [
        { ...buildPendingCase(now, metadata, { id: 'cancelled' }), captcha_challenges: check },
        {
          ...buildPendingCase(now, metadata, { id: 'delivered' }),
          captcha_challenges: { ...check, delivered_at: now },
        },
        {
          ...buildPendingCase(now, metadata, { id: 'bypassed' }),
          captcha_challenges: { ...check, status: CaptchaChallengeStatus.BYPASSED },
        },
      ],
      getCaseReviewReminderSettings(),
      now.getTime()
    );

    expect(queue.actionable.map(({ item }) => item.id)).toEqual(['cancelled']);
    expect(reviewOptionDescription(queue.actionable[0], new Map())).toContain('Staff alert failed');
    expect(queue.waiting).toHaveLength(2);
  });

  it.each([CaptchaChallengeStatus.FAILED, CaptchaChallengeStatus.EXPIRED])(
    'sends a delivered %s trap check to staff even before the assigned deadline',
    (status) => {
      const now = new Date();
      const check = {
        id: 'check',
        generation: 1,
        status,
        request_source: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
        pass_effect: CaptchaChallengePassEffect.VERIFY_TRAP_ONLY,
        delivered_at: now,
        delivery_error_code: null,
      };
      const event = buildPendingCase(
        now,
        { trap_check: { effect: 'delivered' } },
        { review_after: new Date(now.getTime() + 3600000) }
      );
      const queue = pendingCaseReviews(
        'guild-1',
        [
          { ...event, captcha_challenges: check },
          {
            ...event,
            id: 'waiting',
            captcha_challenges: { ...check, status: CaptchaChallengeStatus.PENDING },
          },
        ],
        getCaseReviewReminderSettings(),
        now.getTime()
      );
      expect(queue.actionable).toHaveLength(1);
      expect(reviewOptionDescription(queue.actionable[0], new Map())).toContain(status);
      expect(reviewInstruction(queue.actionable[0])).toMatch(/review.*access/i);
      expect(queue.waiting.map(({ item }) => item.id)).toEqual(['waiting']);
    }
  );

  it('uses the current check after a retry, repair, cancellation or held pass', () => {
    const now = new Date();
    const failed = { effect: 'delivery_failed', challenge_id: 'check', generation: 1 };
    const hold = { effect: 'held', decision: 'staff', staff_notice: 'failed' };
    const delivered: NonNullable<VerificationEvent['captcha_challenges']> = {
      id: 'check',
      generation: 2,
      status: CaptchaChallengeStatus.PENDING,
      request_source: CaptchaChallengeRequestSource.MODERATOR,
      pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      delivered_at: now,
      delivery_error_code: null,
    };
    const automatic = {
      ...delivered,
      request_source: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
      generation: 1,
    };
    const check = (
      id: string,
      metadata: VerificationEvent['metadata'],
      current: typeof delivered
    ) => ({
      ...buildPendingCase(now, metadata, { id }),
      captcha_challenges: current,
    });

    const queue = pendingCaseReviews(
      'guild-1',
      [
        check('replaced', { trap_check: failed }, delivered),
        check('repaired', { trap_check: failed }, automatic),
        check('recorded', { trap_check: failed }, { ...automatic, delivered_at: null }),
        check('retrying', { trap_check: failed }, { ...delivered, delivered_at: null }),
        check('alert-replaced', { trap_check_hold: hold }, delivered),
        check(
          'cancelled',
          { trap_check: failed },
          { ...automatic, status: CaptchaChallengeStatus.CANCELLED }
        ),
        check('manual', {}, { ...delivered, delivered_at: null, delivery_error_code: 'failed' }),
        check(
          'retry-failed',
          { trap_check: { effect: 'delivered' } },
          { ...delivered, delivered_at: null, delivery_error_code: 'failed' }
        ),
        check('pending', { trap_check: { effect: 'delivered' } }, automatic),
        check(
          'stale',
          { trap_check_hold: { ...hold, challenge_id: 'check', generation: 1 } },
          delivered
        ),
        check(
          'held',
          {
            trap_check_hold: {
              ...hold,
              challenge_id: 'check',
              generation: 1,
              reason: 'trap_compensation_failed',
            },
          },
          { ...automatic, status: CaptchaChallengeStatus.PASSED }
        ),
        check(
          'staff-pass',
          { trap_check: { effect: 'delivered' } },
          { ...automatic, status: CaptchaChallengeStatus.PASSED }
        ),
      ],
      getCaseReviewReminderSettings(),
      now.getTime()
    );

    expect(queue.actionable.map(({ item }) => item.id)).toEqual([
      'held',
      'recorded',
      'retry-failed',
      'staff-pass',
    ]);
    expect(reviewInstruction(queue.actionable[0])).toMatch(/access now/);
    expect(reviewInstruction(queue.actionable[1])).toMatch(/delivery status.*review the case/i);
    expect(reviewInstruction(queue.actionable[2])).toMatch(/delivery status.*review the case/i);
    expect(reviewInstruction(queue.actionable[3])).toMatch(/evidence.*access/i);
    expect(queue.waiting).toHaveLength(8);
  });

  it('orders protection and contact failures before replies, counts waits and omits handled cases', async () => {
    const now = new Date('2026-06-03T12:00:00Z');
    const recent = new Date('2026-06-03T11:00:00Z');
    const due = new Date('2026-06-02T10:00:00Z');
    const old = new Date('2026-05-15T12:00:00Z');
    const failure = (action: string) => ({
      action_failures: [{ action, message: 'private diagnostic', at: recent.toISOString() }],
    });
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const pendingCases = [
      buildPendingCase(old, null, { id: 'earlier', user_id: 'earlier' }),
      buildPendingCase(old, null, {
        id: 'resolved',
        user_id: 'resolved',
        status: VerificationStatus.VERIFIED,
      }),
      buildPendingCase(old, null, {
        id: 'parked',
        user_id: 'parked',
        attention_state: CaseAttentionState.PARKED,
      }),
      buildPendingCase(due, null, { id: 'decision', user_id: 'decision' }),
      buildPendingCase(recent, null, { id: 'wait', user_id: 'passive' }),
      buildPendingCase(
        recent,
        { support_thread_reminder: { userRespondedAt: recent.toISOString() } },
        { id: 'reply', user_id: 'responded', thread_id: 'reply-thread' }
      ),
      buildPendingCase(recent, failure('thread'), {
        id: 'contact',
        user_id: 'contact',
        thread_id: null,
      }),
      buildPendingCase(recent, failure('case_role'), {
        id: 'protection',
        user_id: 'protection',
        notification_channel_id: 'original',
        notification_message_id: 'recorded',
      }),
    ];
    const { service, configService, client } = buildService({
      server: buildServer({
        case_responder_role_ids: ['123456789012345678'],
        case_responder_routing_mode: 'ping_only',
      }),
      pendingCases,
      adminSend,
    });
    await service.runOnce(now);
    expect(adminSend).toHaveBeenCalledTimes(1);
    const payload = adminSend.mock.calls[0][0];
    expect(payload.allowedMentions).toEqual({
      parse: [],
      users: [],
      roles: ['123456789012345678'],
      repliedUser: false,
    });
    expect(payload.content).toContain('5 need review');
    expect(payload.content).toContain('5 need review (1 overdue access review) · 1 waiting');
    expect(payload.content).toContain('Restriction incomplete');
    expect(payload.content).toContain('Case thread failed');
    expect(payload.content).toContain('Member replied');
    expect(payload.content.indexOf('Restriction incomplete')).toBeLessThan(
      payload.content.indexOf('Member replied')
    );
    expect(payload.content.indexOf('Case thread failed')).toBeLessThan(
      payload.content.indexOf('Member replied')
    );
    expect(payload.content).not.toMatch(
      /private diagnostic|<@passive>|<@resolved>|<@parked>|<@earlier>/
    );
    expect(payload.content.match(/https:\/\//g)).toHaveLength(3);
    expect(payload.content).toContain('https://discord.com/channels/guild-1/original/recorded');
    expect(payload.content).toContain('https://discord.com/channels/guild-1/reply-thread');
    expect(
      payload.components[0].toJSON().components.map((b: { label: string }) => b.label)
    ).toEqual(['Review next', 'Open queue']);
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      [ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY]: now.toISOString(),
      [CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY]: now.toISOString(),
    });
    expect(client.channels.fetch).not.toHaveBeenCalled();
  });

  it('keeps an unanswered reply due after it ages out of fresh priority despite an unrelated update', async () => {
    const now = new Date('2026-06-03T12:00:00Z');
    const recent = new Date('2026-06-03T11:59:00Z');
    const earlier = new Date('2026-06-02T10:00:00Z');
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service } = buildService({
      server: buildServer({}),
      pendingCases: [
        buildPendingCase(
          recent,
          { support_thread_reminder: { userRespondedAt: earlier.toISOString() } },
          { id: 'older-reply', user_id: 'older-reply', created_at: earlier }
        ),
        buildPendingCase(
          recent,
          { support_thread_reminder: { userRespondedAt: recent.toISOString() } },
          { id: 'recent', user_id: 'recent' }
        ),
        buildPendingCase(
          recent,
          { subject_evidence_message_ids: ['legacy'] },
          { id: 'legacy', user_id: 'legacy', created_at: new Date('2026-05-25T01:00:00Z') }
        ),
      ],
      adminSend,
    });
    await service.runOnce(now);
    const lines = String(adminSend.mock.calls[0][0].content).split('\n');
    expect(lines[2]).toBe(
      '- <@recent> · Member replied · [Read reply](<https://discord.com/channels/guild-1/case-thread-1>) · <t:' +
        recent.getTime() / 1000 +
        ':f>'
    );
    expect(lines[3]).toContain('<@older-reply> · Decision due · [Review access]');
    expect(lines[4]).toContain('<@legacy> · Access review due');
    expect(lines).toHaveLength(5);
    expect(lines.join(' ')).not.toMatch(/Case review|before deciding|Check the evidence/);
    expect(lines.join(' ')).not.toContain('Evidence received');
  });

  it('labels the actual destination and retains evidence time and departures without extra links', async () => {
    const now = new Date('2026-06-03T12:00:00Z');
    const recent = new Date('2026-06-03T11:00:00Z');
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service } = buildService({
      server: buildServer({}),
      pendingCases: [
        buildPendingCase(
          recent,
          {
            review_activity: { kind: 'reply', at: recent.toISOString() },
            membership_state: 'left_or_removed',
          },
          { id: 'reply', thread_id: null }
        ),
        buildPendingCase(
          recent,
          {
            review_activity: { kind: 'evidence', at: recent.toISOString() },
          },
          { id: 'proof', user_id: 'member-2' }
        ),
      ],
      adminSend,
    });
    await service.runOnce(now);
    const content = String(adminSend.mock.calls[0][0].content);
    expect(content).toContain(
      'Member replied · Left or removed · [Open case](<https://discord.com/channels/guild-1/admin-channel-actual/message-1>)'
    );
    expect(content).toContain(
      '<@member-2> · [Review new evidence](<https://discord.com/channels/guild-1/evidence-thread-1>) · <t:' +
        recent.getTime() / 1000 +
        ':f>'
    );
    expect(content).not.toContain('[Read reply]');
    expect(content.match(/https:\/\//g)).toHaveLength(2);
  });

  it('keeps all-passive windows quiet and delivers due user reminders during a scheduled staff wait', async () => {
    const now = new Date('2026-06-03T12:00:00Z');
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const threadSend = jest.fn().mockResolvedValue(undefined);
    const { service, configService } = buildService({
      server: buildServer({
        case_responder_role_ids: ['123456789012345678'],
        case_responder_routing_mode: 'ping_only',
      }),
      pendingCases: [
        buildPendingCase(new Date('2026-06-03T11:00:00Z'), null, { id: 'waiting' }),
        buildPendingCase(
          new Date('2026-06-02T10:00:00Z'),
          { review_owner_id: 'staff-1' },
          {
            id: 'scheduled',
            created_at: new Date('2026-05-25T12:00:00Z'),
            review_after: new Date('2026-06-04T12:00:00Z'),
          }
        ),
      ],
      adminSend,
      threadSend,
    });
    await service.runOnce(now);
    expect(adminSend).not.toHaveBeenCalled();
    expect(configService.updateServerSettings).not.toHaveBeenCalled();
    expect(threadSend).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      reason: 'Restriction incomplete',
      metadata: {},
      containment: CaseContainmentStatus.INCOMPLETE,
    },
    {
      reason: 'Member replied',
      metadata: { support_thread_reminder: { userRespondedAt: '2026-06-03T11:00:00Z' } },
    },
    {
      reason: 'Evidence received',
      metadata: {
        subject_evidence_message_ids: ['evidence-message'],
        review_activity: { kind: 'evidence', at: '2026-06-03T11:00:00Z' },
      },
    },
    {
      reason: 'Notification failed',
      metadata: {
        action_failures: [
          { action: 'notification', message: 'private', at: '2026-06-03T11:00:00Z' },
        ],
      },
    },
  ])(
    'surfaces $reason ahead of an assigned deadline even when no case has aged out',
    async ({ reason, metadata, containment }) => {
      const adminSend = jest.fn().mockResolvedValue(undefined);
      const deadline = new Date('2026-06-04T12:00:00Z');
      const { service } = buildService({
        server: buildServer({}),
        pendingCases: [
          buildPendingCase(
            new Date('2026-06-03T11:00:00Z'),
            { ...metadata, review_owner_id: 'staff-1' },
            {
              review_after: deadline,
              containment_status: containment,
            }
          ),
        ],
        adminSend,
      });
      await service.runOnce(new Date('2026-06-03T12:00:00Z'));
      expect(adminSend).toHaveBeenCalledTimes(1);
      const payload = adminSend.mock.calls[0][0];
      expect(payload.content).toContain(reason);
      expect(payload.content).toContain('<@staff-1>');
      expect(payload.content).toContain('<t:' + deadline.getTime() / 1000 + ':f>');
      expect(payload.allowedMentions.users).toEqual([]);
    }
  );

  it.each([25, 100])(
    'fits configured role mentions around every unsynced screening member (%i roles)',
    async (count) => {
      const roles = Array.from({ length: count }, (_, i) => String(100 + i).padStart(20, '1'));
      const members = Array.from({ length: 25 }, (_, i) =>
        buildPendingScreeningMember({ user_id: String(100 + i).padStart(20, '2') })
      );
      const adminSend = jest.fn().mockResolvedValue(undefined);
      const { service } = buildService({
        server: buildServer({
          case_responder_role_ids: roles,
          case_responder_routing_mode: 'ping_only',
        }),
        pendingCases: [],
        pendingScreeningDigestMembers: members,
        longPendingScreeningMembers: members,
        adminSend,
      });
      await service.runOnce(new Date('2026-06-03T12:00:00Z'));
      const payload = adminSend.mock.calls[0][0];
      expect(payload.content.length).toBeLessThanOrEqual(1900);
      expect(payload.allowedMentions.roles.length).toBeGreaterThanOrEqual(25);
      expect(payload.allowedMentions.roles).toEqual(
        roles.slice(0, payload.allowedMentions.roles.length)
      );
      expect(payload.content.match(/<@&/g)).toHaveLength(payload.allowedMentions.roles.length);
      for (const member of members) expect(payload.content).toContain('<@' + member.user_id + '>');
    }
  );

  it('keeps one bounded post with whole entries and a single role ping for a large queue', async () => {
    const now = new Date('2026-06-03T12:00:00Z');
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service } = buildService({
      server: buildServer({
        case_responder_role_ids: ['123456789012345678'],
        case_responder_routing_mode: 'ping_only',
      }),
      pendingCases: buildLargePendingCases(65, new Date('2026-06-02T10:00:00Z')),
      adminSend,
    });
    await service.runOnce(now);
    expect(adminSend).toHaveBeenCalledTimes(1);
    const payload = adminSend.mock.calls[0][0];
    expect(payload.content.length).toBeLessThanOrEqual(1900);
    expect(payload.content).toContain('65 need review');
    expect(payload.content.match(/<@&/g)).toHaveLength(1);
    expect(payload.content.match(/https:\/\//g)).toHaveLength(3);
    expect(payload.content).toContain('Decision due');
    expect(payload.content).not.toContain('continued');
    expect(payload.allowedMentions.roles).toEqual(['123456789012345678']);
  });

  it('adds a web queue link to the digest when the public web URL is configured', async () => {
    process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasilbot.com';
    delete process.env.NEXT_PUBLIC_APP_URL;
    const now = new Date('2026-06-03T12:00:00.000Z');
    const pendingCase = buildPendingCase(new Date('2026-06-02T10:00:00.000Z'));
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service } = buildService({
      server: buildServer({
        case_review_reminder_stale_hours: 24,
        case_review_reminder_repeat_hours: 24,
      }),
      pendingCases: [pendingCase],
      adminSend,
    });

    await service.runOnce(now);

    const buttons = adminSend.mock.calls[0][0].components[0].toJSON().components as Array<{
      label?: string;
      url?: string;
    }>;
    expect(buttons.map((button) => button.label)).toEqual([
      'Review next',
      'Open queue',
      'Web Queue',
    ]);
    expect(buttons[2]).toMatchObject({
      url: 'https://drasilbot.com/admin/guild/guild-1/inbox',
    });
  });

  it('suppresses newly stale admin digests until the server repeat interval elapses', async () => {
    const now = new Date('2026-06-03T12:00:00.000Z');
    const newlyStaleCase = buildPendingCase(new Date('2026-06-02T10:00:00.000Z'), null, {
      thread_id: null,
    });
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service, configService, verificationEventRepository } = buildService({
      server: buildServer({
        case_review_reminder_stale_hours: 24,
        case_review_reminder_repeat_hours: 24,
        [CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY]: '2026-06-03T10:00:00.000Z',
      }),
      pendingCases: [newlyStaleCase],
      adminSend,
    });

    await service.runOnce(now);

    expect(adminSend).not.toHaveBeenCalled();
    expect(verificationEventRepository.patchMetadata).not.toHaveBeenCalled();
    expect(configService.updateServerSettings).not.toHaveBeenCalled();
  });

  it('sends due user-facing support reminders after the admin review window', async () => {
    const now = new Date('2026-06-03T12:00:00.000Z');
    const staleCase = buildPendingCase(new Date('2026-06-02T10:00:00.000Z'));
    const threadSend = jest.fn().mockResolvedValue(undefined);
    const { service, verificationEventRepository, client } = buildService({
      server: buildServer({
        case_review_reminder_stale_hours: 24,
        case_review_reminder_repeat_hours: 24,
        [CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY]: '2026-06-03T10:00:00.000Z',
      }),
      pendingCases: [staleCase],
      threadSend,
    });

    await service.runOnce(now);

    expect(client.channels.fetch).toHaveBeenCalledWith('case-thread-1');
    expect(threadSend).toHaveBeenCalledWith({
      content: 'Ticket reminder: 26h elapsed. <@user-1> See above.',
      allowedMentions: {
        parse: [],
        users: ['user-1'],
        roles: [],
        repliedUser: false,
      },
    });
    expect(verificationEventRepository.patchMetadata).toHaveBeenCalledWith(
      staleCase.id,
      {
        support_thread_reminder: {
          lastReminderAt: now.toISOString(),
          reminderCount: 1,
        },
      },
      { touchUpdatedAt: false }
    );
  });

  it('continues user reminders when the admin digest fails to send', async () => {
    const now = new Date('2026-06-03T12:00:00.000Z');
    const staleCase = buildPendingCase(new Date('2026-06-02T10:00:00.000Z'));
    const adminSend = jest.fn().mockRejectedValue(new Error('digest too long'));
    const threadSend = jest.fn().mockResolvedValue(undefined);
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { service, configService, verificationEventRepository } = buildService({
      server: buildServer({
        case_review_reminder_stale_hours: 24,
        case_review_reminder_repeat_hours: 24,
      }),
      pendingCases: [staleCase],
      adminSend,
      threadSend,
    });

    try {
      await service.runOnce(now);
    } finally {
      consoleWarn.mockRestore();
    }

    expect(adminSend).toHaveBeenCalled();
    expect(threadSend).toHaveBeenCalledWith({
      content: 'Ticket reminder: 26h elapsed. <@user-1> See above.',
      allowedMentions: {
        parse: [],
        users: ['user-1'],
        roles: [],
        repliedUser: false,
      },
    });
    expect(configService.updateServerSettings).not.toHaveBeenCalled();
    expect(verificationEventRepository.patchMetadata).toHaveBeenCalledWith(
      staleCase.id,
      expect.objectContaining({
        support_thread_reminder: expect.objectContaining({ reminderCount: 1 }),
      }),
      { touchUpdatedAt: false }
    );
  });

  it('counts assigned deadlines even when three failures fill the digest', async () => {
    const now = new Date('2026-06-06T12:00:00Z');
    const old = new Date('2026-06-01T10:00:00Z');
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service } = buildService({
      server: buildServer({}),
      pendingCases: [
        ...['failure-1', 'failure-2', 'failure-3'].map((id) =>
          buildPendingCase(
            now,
            { action_failures: [{ action: 'thread', message: 'private', at: now.toISOString() }] },
            { id }
          )
        ),
        buildPendingCase(old, { review_owner_id: 'mod' }, { id: 'assigned', review_after: now }),
        buildPendingCase(old, null, { id: 'other' }),
      ],
      adminSend,
    });
    await service.runOnce(now);
    expect(adminSend.mock.calls[0][0].content).toContain('1 assigned review due');
  });

  it('keeps very stale cases pending for moderator review after user reminders are complete', async () => {
    const now = new Date('2026-06-06T12:00:00.000Z');
    const veryStaleCase = buildPendingCase(new Date('2026-06-02T10:00:00.000Z'), {
      support_thread_reminder: {
        lastReminderAt: '2026-06-05T12:00:00.000Z',
        reminderCount: 2,
      },
    });
    const adminSend = jest.fn().mockResolvedValue(undefined);
    const { service, verificationEventRepository, client } = buildService({
      server: buildServer({
        case_review_reminder_stale_hours: 24,
        case_review_reminder_repeat_hours: 24,
        case_review_very_stale_days: 3,
      }),
      pendingCases: [veryStaleCase],
      adminSend,
    });

    await service.runOnce(now);

    const content = adminSend.mock.calls[0][0].content;
    expect(content).toContain('Access review due');
    expect(content).toContain('1 needs review (1 overdue access review)');
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(verificationEventRepository.patchMetadata).not.toHaveBeenCalled();
  });
});
