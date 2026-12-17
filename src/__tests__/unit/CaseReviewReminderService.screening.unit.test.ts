import {
  ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY,
  CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY,
} from '../../utils/caseReviewReminderSettings';
import {
  buildPendingScreeningMember,
  buildService,
  buildServer,
  buildPendingCase,
  setupCaseReminders,
} from './caseReviewReminderServiceTestHarness';

function expectScreeningQueued(
  moderationQueueService: ReturnType<typeof buildService>['moderationQueueService'],
  member: ReturnType<typeof buildPendingScreeningMember>,
  now: Date
) {
  expect(moderationQueueService.upsertPendingScreeningMembers).toHaveBeenCalledWith(
    'guild-1',
    [member],
    7,
    now
  );
}

describe('CaseReviewReminderService (unit)', () => {
  setupCaseReminders();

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

    expectScreeningQueued(moderationQueueService, member, now);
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

    expectScreeningQueued(moderationQueueService, member, now);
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

    expectScreeningQueued(moderationQueueService, member, now);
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
});
