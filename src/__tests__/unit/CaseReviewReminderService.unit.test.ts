import {
  CaseAttentionState,
  CaseContainmentStatus,
  VerificationStatus,
} from '../../repositories/types';
import {
  ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY,
  CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY,
} from '../../utils/caseReviewReminderSettings';
import {
  buildPendingCase,
  buildService,
  buildServer,
  buildLargePendingCases,
  setupCaseReminders,
} from './caseReviewReminderServiceTestHarness';

describe('CaseReviewReminderService (unit)', () => {
  setupCaseReminders();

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
