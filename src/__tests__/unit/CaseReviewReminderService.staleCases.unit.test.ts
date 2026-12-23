import type { TextChannel } from 'discord.js';
import type {
  CaseAutoDismissalOutcome,
  UnreportedCaseAutoDismissal,
} from '../../repositories/CaseAutoDismissalRepository';
import type { Server } from '../../repositories/types';
import type { StaleCaseWarning } from '../../services/staleCaseDismissal/policy';
import type { IStaleCaseDismissalService } from '../../services/StaleCaseDismissalService';
import {
  buildPendingCase,
  buildPendingScreeningMember,
  buildServer,
  buildService,
  setupCaseReminders,
} from './caseReviewReminderServiceTestHarness';

const now = new Date('2026-12-20T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const REMINDERS_OFF = { case_review_reminders_enabled: false };

function dismissal(
  id: string,
  outcome: CaseAutoDismissalOutcome | null,
  overrides: Partial<UnreportedCaseAutoDismissal> = {}
): UnreportedCaseAutoDismissal {
  const userId = id.padEnd(18, '0');
  return {
    id,
    server_id: 'guild-1',
    user_id: userId,
    verification_event_id: `case-${id}`,
    case_revision: 0,
    last_activity_at: new Date('2026-10-01T00:00:00.000Z'),
    warned_at: new Date('2026-12-10T00:00:00.000Z'),
    warning_exception: null,
    status: outcome ? 'completed' : 'started',
    outcome,
    detail: {},
    started_at: new Date(now.getTime() - HOUR),
    completed_at: outcome ? new Date(now.getTime() - HOUR) : null,
    reported_at: null,
    report_attempts: 0,
    verification_events: buildPendingCase(now, null, {
      id: `case-${id}`,
      user_id: userId,
      notification_message_id: `message-${id}`,
    }),
    ...overrides,
  };
}

function warning(id: string): StaleCaseWarning {
  return {
    event: buildPendingCase(now, null, { id: `case-${id}`, user_id: `warned-${id}` }),
    lastActivityAt: new Date('2026-11-20T00:00:00.000Z'),
    closesAt: new Date('2026-12-27T12:00:00.000Z'),
  };
}

/** Models what the database keeps across a restart: reported entries and begun sends. */
function staleCases(
  warnings: StaleCaseWarning[],
  dismissals: UnreportedCaseAutoDismissal[],
  persisted = true
): IStaleCaseDismissalService & {
  reported: Set<string>;
  attempts: Map<string, number>;
  failing: { marks: boolean; begins: boolean };
} {
  const reported = new Set<string>();
  const attempts = new Map<string, number>();
  const failing = { marks: !persisted, begins: false };
  const adjust = (ids: readonly string[], change: number): void =>
    ids.forEach((id) => attempts.set(id, (attempts.get(id) ?? 0) + change));
  return {
    reported,
    attempts,
    failing,
    sweep: jest.fn(async (server: Server) => ({
      warnings,
      dismissals: dismissals
        .filter(
          (entry) =>
            entry.server_id === server.guild_id &&
            !reported.has(entry.id) &&
            (attempts.get(entry.id) ?? 0) < 2
        )
        .map((entry) => ({ ...entry, report_attempts: attempts.get(entry.id) ?? 0 })),
    })),
    recordWarnings: jest.fn(async () => persisted),
    beginReport: jest.fn(async (ids: readonly string[]) => {
      if (!failing.begins) adjust(ids, 1);
      return !failing.begins;
    }),
    releaseReport: jest.fn(async (ids: readonly string[]) => adjust(ids, -1)),
    markReported: jest.fn(async (ids: readonly string[]) => {
      if (!failing.marks) ids.forEach((id) => reported.add(id));
      return !failing.marks;
    }),
  };
}

function remind(
  stale: IStaleCaseDismissalService,
  adminSend: jest.Mock = jest.fn().mockResolvedValue(undefined),
  server = buildServer(REMINDERS_OFF)
): ReturnType<typeof buildService> & { adminSend: jest.Mock } {
  return {
    ...buildService({ server, pendingCases: [], adminSend, staleCaseDismissalService: stale }),
    adminSend,
  };
}

function sentContents(send: jest.Mock): string[] {
  return send.mock.calls.map(([payload]) => payload.content as string);
}

describe('CaseReviewReminderService inactivity closures', () => {
  setupCaseReminders();

  it('sends a digest with only closure content while case reminders are off', async () => {
    // Arrange
    const stale = staleCases([], [dismissal('1', 'access_restored')]);
    const { service, configService, adminSend: send } = remind(stale);

    // Act
    await service.runOnce(now);

    // Assert
    const [content] = sentContents(send);
    expect(content).toContain('Closed automatically for inactivity · 1 case · 1 regained access');
    expect(content).toContain(
      '<@100000000000000000> · [Open case](<https://discord.com/channels/guild-1/admin-channel-actual/message-1>) · Access restored'
    );
    expect(stale.markReported).toHaveBeenCalledWith(['1'], now);
    expect(configService.updateServerSettings).toHaveBeenCalled();
  });

  it('pings staff roles for warnings and unsettled closures but not for settled closures alone', async () => {
    // Arrange
    const roles = (stale: IStaleCaseDismissalService) =>
      remind(stale, undefined, {
        ...buildServer(REMINDERS_OFF),
        admin_notification_role_id: 'staff-role',
      });
    const settled = roles(staleCases([], [dismissal('1', 'departed')]));
    const warned = roles(staleCases([warning('1')], []));
    const unsettled = roles(staleCases([], [dismissal('2', 'partial')]));

    // Act
    for (const fixture of [settled, warned, unsettled]) await fixture.service.runOnce(now);

    // Assert
    const pinged = (send: jest.Mock): string[] => send.mock.calls[0][0].allowedMentions.roles;
    expect(pinged(settled.adminSend)).toEqual([]);
    expect(sentContents(settled.adminSend)[0]).not.toContain('<@&staff-role>');
    expect(pinged(warned.adminSend)).toEqual(['staff-role']);
    expect(pinged(unsettled.adminSend)).toEqual(['staff-role']);
  });

  it('pings staff roles when carried-over closures need staff review, on the first message only', async () => {
    // Arrange: an earlier report was stamped but these closures never went out.
    const carryOver = async (outcome: CaseAutoDismissalOutcome): Promise<jest.Mock> => {
      const entries = Array.from({ length: 40 }, (_, index) =>
        dismissal(String(index + 1).padStart(2, '0'), outcome)
      );
      const { service, adminSend } = remind(staleCases([], entries), undefined, {
        ...buildServer({
          ...REMINDERS_OFF,
          case_auto_dismiss_report_last_sent_at: now.toISOString(),
        }),
        admin_notification_role_id: 'staff-role',
      });
      await service.runOnce(new Date(now.getTime() + HOUR));
      return adminSend;
    };

    // Act
    const unsettled = await carryOver('failed');
    const settled = await carryOver('departed');

    // Assert
    const pinged = (send: jest.Mock): string[][] =>
      send.mock.calls.map(([payload]) => payload.allowedMentions.roles);
    expect(pinged(unsettled).length).toBeGreaterThan(1);
    expect(pinged(unsettled)).toEqual([
      ['staff-role'],
      ...pinged(unsettled)
        .slice(1)
        .map(() => []),
    ]);
    expect(sentContents(unsettled)[0].split('\n')[0]).toBe(
      'Daily moderation reminder (continued) <@&staff-role>'
    );
    expect(pinged(settled).flat()).toEqual([]);
  });

  it('sends a digest with only warnings and records them after delivery', async () => {
    const warnings = [warning('1')];
    const stale = staleCases(warnings, []);
    const { service, adminSend } = remind(stale);

    await service.runOnce(now);

    const [content] = sentContents(adminSend);
    expect(content).toContain(
      'Closing automatically · reply in the case thread or take any case action to keep a case open'
    );
    expect(content).toContain('<@warned-1>');
    expect(content).toContain('Closing automatically <t:1798372800:D>');
    expect(stale.recordWarnings).toHaveBeenCalledWith(warnings, now);
  });

  it('records no warning when the admin channel is missing or the send fails', async () => {
    const missing = staleCases([warning('1')], []);
    const first = remind(missing);
    first.configService.getAdminChannel.mockResolvedValue(undefined);
    const failed = staleCases([warning('1')], []);
    const second = remind(failed, jest.fn().mockRejectedValue(new Error('Missing Access')));

    await first.service.runOnce(now);
    await second.service.runOnce(now);

    expect(missing.recordWarnings).not.toHaveBeenCalled();
    expect(failed.recordWarnings).not.toHaveBeenCalled();
  });

  it('lists outcomes needing staff review first, then counted closures', async () => {
    // Arrange
    const stale = staleCases(
      [],
      [
        dismissal('1', 'access_restored'),
        dismissal('2', 'already_unrestricted'),
        dismissal('3', 'departed'),
        dismissal('4', 'failed', { detail: { case_open: true } }),
        dismissal('5', 'failed', { detail: { case_open: false, case_role_present: true } }),
        dismissal('6', 'partial'),
        dismissal('7', 'unknown'),
        dismissal('8', 'unknown', { detail: { interrupted: true } }),
      ]
    );
    const { service, adminSend } = remind(stale);

    // Act
    await service.runOnce(now);

    // Assert
    const lines = sentContents(adminSend)[0].split('\n');
    const review = lines.indexOf('Automatic closures need staff review');
    const summary = lines.indexOf(
      'Closed automatically for inactivity · 3 cases · 1 regained access · 1 already unrestricted · 1 left the server'
    );
    expect(review).toBeGreaterThan(0);
    expect(summary).toBeGreaterThan(review);
    const states = lines
      .slice(review + 1, summary)
      .map((line) => line.split(' · ').slice(2).join(' · '));
    expect(states).toEqual([
      'Case still open · dismissal failed',
      'Case closed · case role still applied',
      'Case closed · roles partly restored',
      'Access not confirmed',
      'Access not confirmed',
    ]);
    expect(lines.slice(summary + 1).map((line) => line.split(' · ').at(-1))).toEqual([
      'Access restored',
      'Already unrestricted',
      'Left the server',
    ]);
  });

  it('marks closures made without the full warning period, settled or not', async () => {
    const backlog = { warned_at: null, warning_exception: 'rollout_backlog' };
    const stale = staleCases(
      [],
      [
        dismissal('1', 'access_restored', backlog),
        dismissal('2', 'failed', { ...backlog, detail: { case_open: true } }),
        dismissal('3', 'departed'),
        dismissal('4', 'departed', { warned_at: null, warning_exception: 'another_exception' }),
      ]
    );
    const { service, adminSend } = remind(stale);

    await service.runOnce(now);

    const states = sentContents(adminSend)[0]
      .split('\n')
      .filter((line) => line.startsWith('- '))
      .map((line) => line.split(' · ').slice(2).join(' · '));
    expect(states).toEqual([
      'Case still open · dismissal failed · Overdue backlog · 7-day warning period not applied',
      'Access restored · Overdue backlog · 7-day warning period not applied',
      'Left the server',
      'Left the server · 7-day warning period not applied',
    ]);
  });

  it('lists every closure across messages without pinging members', async () => {
    // Arrange
    const entries = Array.from({ length: 40 }, (_, index) =>
      dismissal(String(index + 1).padStart(2, '0'), 'access_restored')
    );
    const stale = staleCases([], entries);
    const { service, adminSend } = remind(stale);

    // Act
    await service.runOnce(now);

    // Assert
    const contents = sentContents(adminSend);
    expect(contents.length).toBeGreaterThan(1);
    expect(contents.every((content) => content.length <= 2000)).toBe(true);
    expect(contents[1].startsWith('Daily moderation reminder (continued)')).toBe(true);
    for (const entry of entries) expect(contents.join('\n')).toContain(`<@${entry.user_id}>`);
    expect(
      adminSend.mock.calls.every(([payload]) => payload.allowedMentions.users.length === 0)
    ).toBe(true);
    const reportedPerMessage = (stale.markReported as jest.Mock).mock.calls.map(([ids]) => ids);
    expect(reportedPerMessage).toHaveLength(contents.length);
    expect(reportedPerMessage.flat()).toEqual(entries.map((entry) => entry.id));
  });

  it('keeps delivered entries after a failed continuation and sends only the rest next run', async () => {
    // Arrange
    const entries = Array.from({ length: 40 }, (_, index) =>
      dismissal(String(index + 1).padStart(2, '0'), 'departed')
    );
    const stale = staleCases([], entries);
    const server = buildServer(REMINDERS_OFF);
    const adminSend = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValue(undefined);
    const { service, configService } = remind(stale, adminSend, server);
    configService.updateServerSettings.mockImplementation(async (_guild, patch) => {
      server.settings = { ...server.settings, ...patch };
      return server;
    });

    // Act
    await service.runOnce(now);
    const deliveredFirst = new Set(stale.reported);
    await service.runOnce(new Date(now.getTime() + HOUR));

    // Assert
    const [first, , ...carried] = sentContents(adminSend);
    expect(deliveredFirst.size).toBeGreaterThan(0);
    expect(deliveredFirst.size).toBeLessThan(entries.length);
    expect(carried[0].startsWith('Daily moderation reminder (continued)')).toBe(true);
    for (const entry of entries) {
      const mention = `<@${entry.user_id}>`;
      expect([first, ...carried].filter((content) => content.includes(mention))).toHaveLength(1);
    }
    expect(stale.reported.size).toBe(entries.length);
  });

  it('does not resend between digests when nothing was left over', async () => {
    const stale = staleCases([], [dismissal('1', 'access_restored', { completed_at: now })]);
    const { service, adminSend } = remind(
      stale,
      undefined,
      buildServer({
        ...REMINDERS_OFF,
        case_auto_dismiss_report_last_sent_at: new Date(now.getTime() - HOUR).toISOString(),
      })
    );

    await service.runOnce(now);

    expect(adminSend).not.toHaveBeenCalled();
  });

  it('reports each server only its own closures', async () => {
    // Arrange
    const other: UnreportedCaseAutoDismissal = {
      ...dismissal('9', 'departed'),
      server_id: 'guild-2',
    };
    const stale = staleCases([], [dismissal('1', 'access_restored'), other]);
    const sends = new Map([
      ['guild-1', jest.fn().mockResolvedValue(undefined)],
      ['guild-2', jest.fn().mockResolvedValue(undefined)],
    ]);
    const { service, configService } = remind(stale);
    const serverRepository = (
      service as unknown as { serverRepository: { findAllActive: jest.Mock } }
    ).serverRepository;
    serverRepository.findAllActive.mockResolvedValue([
      buildServer(REMINDERS_OFF),
      { ...buildServer(REMINDERS_OFF), guild_id: 'guild-2' },
    ]);
    configService.getAdminChannel.mockImplementation(
      async (guildId: string) =>
        ({ id: `admin-${guildId}`, send: sends.get(guildId) }) as unknown as TextChannel
    );

    // Act
    await service.runOnce(now);

    // Assert
    const first = sentContents(sends.get('guild-1') as jest.Mock).join('\n');
    const second = sentContents(sends.get('guild-2') as jest.Mock).join('\n');
    expect(first).toContain(`<@${dismissal('1', 'access_restored').user_id}>`);
    expect(first).not.toContain(`<@${other.user_id}>`);
    expect(second).toContain(`<@${other.user_id}>`);
    expect(second).not.toContain(`<@${dismissal('1', 'access_restored').user_id}>`);
  });

  it('stops sending further messages when delivery could not be recorded', async () => {
    const entries = Array.from({ length: 40 }, (_, index) =>
      dismissal(String(index + 1).padStart(2, '0'), 'departed')
    );
    const { service, adminSend } = remind(staleCases([], entries, false));

    await service.runOnce(now);

    expect(adminSend).toHaveBeenCalledTimes(1);
  });

  describe('report cadence', () => {
    function trackedServer(
      stale = staleCases([warning('1')], [dismissal('1', 'access_restored')])
    ) {
      const server = buildServer({});
      const fixture = remind(stale, undefined, server);
      fixture.configService.updateServerSettings.mockImplementation(async (_guild, patch) => {
        server.settings = { ...server.settings, ...patch };
        return server;
      });
      return { ...fixture, server, stale };
    }

    it('does not let a closures-only report delay a review digest that becomes due later', async () => {
      // Arrange
      const { service, adminSend, serverMemberRepository, server } = trackedServer();
      serverMemberRepository.findLongPendingDiscordMembersNeedingDigest
        .mockResolvedValueOnce([])
        .mockResolvedValue([buildPendingScreeningMember()]);

      // Act
      await service.runOnce(now);
      const stampsAfterInactivity = { ...server.settings };
      await service.runOnce(new Date(now.getTime() + 2 * HOUR));

      // Assert
      expect(stampsAfterInactivity.admin_reminder_digest_last_sent_at).toBeUndefined();
      expect(stampsAfterInactivity.case_auto_dismiss_report_last_sent_at).toBe(now.toISOString());
      expect(adminSend).toHaveBeenCalledTimes(2);
      expect(sentContents(adminSend)[1]).toContain('Membership screening');
    });

    it('sends inactivity content on its own at most once per repeat window', async () => {
      const { service, adminSend } = trackedServer();

      await service.runOnce(now);
      await service.runOnce(new Date(now.getTime() + HOUR));
      await service.runOnce(new Date(now.getTime() + 24 * HOUR));

      expect(adminSend).toHaveBeenCalledTimes(2);
    });

    it('stamps the review and inactivity windows on a combined send', async () => {
      const { service, serverMemberRepository, server } = trackedServer();
      serverMemberRepository.findLongPendingDiscordMembersNeedingDigest.mockResolvedValue([
        buildPendingScreeningMember(),
      ]);

      await service.runOnce(now);

      expect(server.settings).toMatchObject({
        admin_reminder_digest_last_sent_at: now.toISOString(),
        case_auto_dismiss_report_last_sent_at: now.toISOString(),
      });
    });

    it('leaves the inactivity window open after a review digest with no inactivity content', async () => {
      const { service, serverMemberRepository, server } = trackedServer(staleCases([], []));
      serverMemberRepository.findLongPendingDiscordMembersNeedingDigest.mockResolvedValue([
        buildPendingScreeningMember(),
      ]);

      await service.runOnce(now);

      expect(server.settings.admin_reminder_digest_last_sent_at).toBe(now.toISOString());
      expect(server.settings.case_auto_dismiss_report_last_sent_at).toBeUndefined();
    });

    it('sends each unsent batch once and repeats none while delivery cannot be recorded', async () => {
      const entries = Array.from({ length: 40 }, (_, index) =>
        dismissal(String(index + 1).padStart(2, '0'), 'departed')
      );
      const { service, adminSend } = trackedServer(staleCases([], entries, false));

      for (const hours of [0, 1, 2, 3])
        await service.runOnce(new Date(now.getTime() + hours * HOUR));

      const contents = sentContents(adminSend);
      expect(contents.length).toBeGreaterThan(1);
      for (const entry of entries)
        expect(contents.filter((content) => content.includes(`<@${entry.user_id}>`))).toHaveLength(
          1
        );
    });

    it('finishes the record without resending once a delivered closure can be marked', async () => {
      const { service, adminSend, stale } = trackedServer(
        staleCases([], [dismissal('1', 'departed')], false)
      );

      await service.runOnce(now);
      stale.failing.marks = false;
      await service.runOnce(new Date(now.getTime() + HOUR));
      await service.runOnce(new Date(now.getTime() + 25 * HOUR));

      expect(adminSend).toHaveBeenCalledTimes(1);
      expect([...stale.reported]).toEqual(['1']);
    });

    it('repeats an unconfirmed closure once after a restart, labelled, and never again', async () => {
      // Arrange: the delivery is never recorded, and every run is a fresh process.
      const stale = staleCases([], [dismissal('1', 'departed')], false);
      const { server, adminSend } = trackedServer(stale);
      const restarted = (): ReturnType<typeof buildService>['service'] =>
        buildService({ server, pendingCases: [], adminSend, staleCaseDismissalService: stale })
          .service;

      // Act
      await restarted().runOnce(now);
      await restarted().runOnce(new Date(now.getTime() + HOUR));
      await restarted().runOnce(new Date(now.getTime() + 2 * HOUR));
      await restarted().runOnce(new Date(now.getTime() + 25 * HOUR));

      // Assert
      const [first, repeat, ...later] = sentContents(adminSend);
      expect(first).not.toContain('May repeat an earlier report');
      expect(repeat).toContain(`<@${dismissal('1', 'departed').user_id}>`);
      expect(repeat).toContain('Left the server · May repeat an earlier report');
      expect(later).toEqual([]);
    });

    it('sends nothing while a report cannot be begun and sends it once that works', async () => {
      const { service, adminSend, stale } = trackedServer(
        staleCases([], [dismissal('1', 'departed')])
      );
      stale.failing.begins = true;

      await service.runOnce(now);
      const sentWhileFailing = adminSend.mock.calls.length;
      stale.failing.begins = false;
      await service.runOnce(new Date(now.getTime() + HOUR));

      expect(sentWhileFailing).toBe(0);
      expect(sentContents(adminSend)).toHaveLength(1);
      expect(sentContents(adminSend)[0]).not.toContain('May repeat an earlier report');
    });

    it('still sends warnings when the closures in the same report cannot be begun', async () => {
      const { service, adminSend, stale } = trackedServer();
      stale.failing.begins = true;

      await service.runOnce(now);
      stale.failing.begins = false;
      await service.runOnce(new Date(now.getTime() + HOUR));

      const [first, carried] = sentContents(adminSend);
      expect(first).toContain('Closing automatically');
      expect(first).not.toContain('Closed automatically for inactivity');
      expect(carried).toContain('Closed automatically for inactivity');
      expect(carried).not.toContain('May repeat an earlier report');
    });

    it('releases a closure whose send failed so the retry is not labelled a repeat', async () => {
      const stale = staleCases([], [dismissal('1', 'departed')]);
      const adminSend = jest
        .fn()
        .mockRejectedValueOnce(new Error('rate limited'))
        .mockResolvedValue(undefined);
      const { service } = remind(stale, adminSend);

      await service.runOnce(now);
      await service.runOnce(new Date(now.getTime() + HOUR));

      expect(stale.attempts.get('1')).toBe(1);
      expect(sentContents(adminSend)[1]).not.toContain('May repeat an earlier report');
      expect([...stale.reported]).toEqual(['1']);
    });
  });
});
