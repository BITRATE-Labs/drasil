import type { ActionContext, CaseActions, CaseCommand } from '@drasil/application';
import type { Client } from 'discord.js';
import type { IConfigService } from '../../config/ConfigService';
import {
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
  type Server,
  type VerificationEvent,
} from '../../repositories/types';
import {
  MAX_STALE_DISMISSALS_PER_RUN,
  MAX_STALE_WARNINGS_PER_REPORT,
  StaleCaseDismissalService,
} from '../../services/StaleCaseDismissalService';
import {
  InMemoryCaseAutoDismissalRepository,
  SeededVerificationEvents,
} from '../fakes/inMemoryCaseAutoDismissals';
import { buildPendingCase, buildServer } from './caseReviewReminderServiceTestHarness';

const DAY = 24 * 60 * 60 * 1000;
const created = new Date('2026-08-01T00:00:00.000Z');
const at = (days: number, ms = 0): Date => new Date(created.getTime() + days * DAY + ms);
const SEEN_POLICY = {
  case_auto_dismiss_policy_seen: 'true:30',
  case_auto_dismiss_policy_since: '2026-01-01T00:00:00.000Z',
};

interface MemberState {
  roles: string[] | null;
  fetchError?: Error;
}

function pendingCase(id: string, userId: string, metadata: Record<string, unknown> | null = null) {
  return {
    ...buildPendingCase(created, metadata as VerificationEvent['metadata'], {
      id,
      user_id: userId,
    }),
    case_kind: CaseKind.STANDARD,
    containment_status: CaseContainmentStatus.NOT_APPLICABLE,
  };
}

const warnedAt = (days: number, activity = created): Record<string, unknown> => ({
  stale_dismissal: { warned_at: at(days).toISOString(), activity_at: activity.toISOString() },
});

function arrange(settings: Record<string, unknown> = SEEN_POLICY) {
  const server: Server = { ...buildServer({ ...settings }), case_role_id: 'case-role' };
  const cases = new SeededVerificationEvents();
  const dismissals = new InMemoryCaseAutoDismissalRepository(cases);
  const members = new Map<string, MemberState>();
  const memberFetch = jest.fn(async ({ user }: { user: string }) => {
    const state = members.get(user) ?? { roles: null };
    if (state.fetchError) throw state.fetchError;
    if (!state.roles) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
    return { roles: { cache: new Map(state.roles.map((role) => [role, {}])) } };
  });
  const client = {
    guilds: {
      fetch: jest.fn(async () => ({ id: server.guild_id, members: { fetch: memberFetch } })),
    },
  } as unknown as Client;
  const configService = {
    getServerConfig: jest.fn(async () => ({ ...server, settings: { ...server.settings } })),
    updateServerSettings: jest.fn(async (_guild: string, patch: Record<string, unknown>) => {
      server.settings = { ...server.settings, ...patch };
      return server;
    }),
  } as unknown as jest.Mocked<IConfigService>;
  const closeMember = (userId: string): void => {
    for (const event of cases.all())
      if (event.user_id === userId && event.status === VerificationStatus.PENDING)
        cases.replace(event.id, {
          status: VerificationStatus.CLOSED_NO_ACTION,
          resolved_at: new Date(),
          resolved_by: 'drasil:stale-case',
        });
    const state = members.get(userId);
    if (state?.roles) state.roles = state.roles.filter((role) => role !== 'case-role');
  };
  const execute = jest.fn(
    async (_context: ActionContext, command: CaseCommand): ReturnType<CaseActions['execute']> => {
      closeMember(command.targetUserId);
      return {
        kind: 'outcome',
        outcome: { kind: 'close_case_no_action', count: 1 },
      };
    }
  );
  const snapshots = { findActiveByServerAndUser: jest.fn().mockResolvedValue(null) };
  const service = new StaleCaseDismissalService(
    dismissals,
    cases,
    configService,
    client,
    { cases: { execute } },
    snapshots
  );
  return {
    snapshots,
    server,
    cases,
    dismissals,
    members,
    memberFetch,
    configService,
    execute,
    service,
    closeMember,
  };
}

describe('StaleCaseDismissalService', () => {
  it('warns a long-idle case at rollout and closes it only after a full warning period', async () => {
    // Arrange
    const fixture = arrange({});
    fixture.cases.seed(pendingCase('case-1', 'user-1'));
    fixture.members.set('user-1', { roles: ['case-role'] });

    // Act
    const first = await fixture.service.sweep(fixture.server, at(90));
    await fixture.service.recordWarnings(first.warnings, at(90));
    await fixture.service.sweep(fixture.server, at(97, -1));
    const executedEarly = fixture.execute.mock.calls.length;
    const last = await fixture.service.sweep(fixture.server, at(97));

    // Assert
    expect(first.warnings.map((warning) => warning.event.id)).toEqual(['case-1']);
    expect(executedEarly).toBe(0);
    expect(fixture.execute).toHaveBeenCalledTimes(1);
    expect(fixture.execute.mock.calls[0][0].actor).toEqual({
      kind: 'system',
      purpose: 'stale_case_dismissal',
    });
    expect(last.dismissals).toEqual([
      expect.objectContaining({ outcome: 'access_restored', status: 'completed' }),
    ]);
  });

  it('never closes an unwarned case', async () => {
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1'));
    await fixture.service.sweep(fixture.server, at(200));
    expect(fixture.execute).not.toHaveBeenCalled();
  });

  it('only stamps the policy and keeps reporting when disabled', async () => {
    const fixture = arrange({ case_auto_dismiss_enabled: false });
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    const result = await fixture.service.sweep(fixture.server, at(40));
    expect(result).toEqual({ warnings: [], deferredWarnings: 0, dismissals: [] });
    expect(fixture.execute).not.toHaveBeenCalled();
    expect(fixture.server.settings).toMatchObject({ case_auto_dismiss_policy_seen: 'false:30' });
  });

  it.each([
    [
      'the case was resolved',
      (fixture: ReturnType<typeof arrange>) =>
        fixture.cases.replace('case-1', { status: VerificationStatus.VERIFIED }),
    ],
    [
      'the case revision changed',
      (fixture: ReturnType<typeof arrange>) =>
        fixture.cases.replace('case-1', { case_revision: 1 }),
    ],
    [
      'the policy was turned off',
      (fixture: ReturnType<typeof arrange>) => {
        fixture.server.settings = { ...fixture.server.settings, case_auto_dismiss_enabled: false };
      },
    ],
  ])('takes no action when %s before execution', async (_label, change) => {
    // Arrange
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.configService.getServerConfig.mockImplementationOnce(async () => {
      change(fixture);
      return { ...fixture.server, settings: { ...fixture.server.settings } };
    });

    // Act
    await fixture.service.sweep(fixture.server, at(31));

    // Assert
    expect(fixture.execute).not.toHaveBeenCalled();
    expect(fixture.dismissals.records).toEqual([]);
  });

  it('executes a racing claim once', async () => {
    // Arrange
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.members.set('user-1', { roles: ['case-role'] });
    let finish: () => void = () => undefined;
    fixture.execute.mockImplementationOnce(async (_context, command) => {
      await new Promise<void>((resolve) => (finish = resolve));
      fixture.closeMember(command.targetUserId);
      return { kind: 'outcome', outcome: { kind: 'close_case_no_action', count: 1 } };
    });

    // Act
    const first = fixture.service.sweep(fixture.server, at(31));
    await new Promise((resolve) => setImmediate(resolve));
    await fixture.service.sweep(fixture.server, at(31));
    finish();
    await first;

    // Assert
    expect(fixture.execute).toHaveBeenCalledTimes(1);
    expect(fixture.dismissals.records).toHaveLength(1);
  });

  it('skips a close when staff activity lands during the member fetch and warns again later', async () => {
    // Arrange
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.members.set('user-1', { roles: ['case-role'] });
    fixture.memberFetch.mockImplementationOnce(async () => {
      fixture.cases.replace('case-1', {
        metadata: { ...warnedAt(23), staff_activity_at: at(31).toISOString() },
      });
      return { roles: { cache: new Map([['case-role', {}]]) } };
    });

    // Act
    await fixture.service.sweep(fixture.server, at(31));
    const later = await fixture.service.sweep(fixture.server, at(54));

    // Assert
    expect(fixture.execute).not.toHaveBeenCalled();
    expect(fixture.dismissals.records).toEqual([]);
    expect((await fixture.cases.findById('case-1'))?.status).toBe(VerificationStatus.PENDING);
    expect(later.warnings.map((warning) => warning.event.id)).toEqual(['case-1']);
  });

  it('caps closures per server per run', async () => {
    const fixture = arrange();
    for (let index = 0; index < MAX_STALE_DISMISSALS_PER_RUN + 2; index++) {
      fixture.cases.seed(pendingCase(`case-${index}`, `user-${index}`, warnedAt(23)));
      fixture.members.set(`user-${index}`, { roles: [] });
    }
    await fixture.service.sweep(fixture.server, at(31));
    expect(fixture.execute).toHaveBeenCalledTimes(MAX_STALE_DISMISSALS_PER_RUN);
  });

  it('neither claims nor records when the member cannot be observed, and closes on a later run', async () => {
    // Arrange
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.members.set('user-1', { roles: ['case-role'], fetchError: new Error('timeout') });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    // Act
    await fixture.service.sweep(fixture.server, at(31));
    const recordsAfterOutage = [...fixture.dismissals.records];
    fixture.members.set('user-1', { roles: ['case-role'] });
    await fixture.service.sweep(fixture.server, at(31, 15 * 60_000));

    // Assert
    expect(recordsAfterOutage).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('member state unavailable'));
    expect(fixture.execute).toHaveBeenCalledTimes(1);
    expect(fixture.dismissals.records).toEqual([
      expect.objectContaining({ outcome: 'access_restored' }),
    ]);
  });

  it('reports partial access while a role snapshot is still active after the close', async () => {
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.members.set('user-1', { roles: ['case-role'] });
    fixture.snapshots.findActiveByServerAndUser.mockResolvedValue({ id: 'snapshot-1' });
    await fixture.service.sweep(fixture.server, at(31));
    expect(fixture.dismissals.records[0]).toEqual(
      expect.objectContaining({
        outcome: 'partial',
        detail: expect.objectContaining({ snapshot_active: true }),
      })
    );
  });

  it('reports unknown access when the snapshot lookup fails', async () => {
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.members.set('user-1', { roles: ['case-role'] });
    fixture.snapshots.findActiveByServerAndUser.mockRejectedValue(new Error('db down'));
    await fixture.service.sweep(fixture.server, at(31));
    expect(fixture.dismissals.records[0].outcome).toBe('unknown');
  });

  it('closes the case of a departed member and reports the departure', async () => {
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    await fixture.service.sweep(fixture.server, at(31));
    expect(fixture.execute).toHaveBeenCalledTimes(1);
    expect(fixture.dismissals.records[0].outcome).toBe('departed');
  });

  it('reports a close that threw before the case closed and never retries it', async () => {
    // Arrange
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.members.set('user-1', { roles: ['case-role'] });
    fixture.execute.mockRejectedValueOnce(new Error('Account quarantine started'));

    // Act
    await fixture.service.sweep(fixture.server, at(31));
    await fixture.service.sweep(fixture.server, at(45));

    // Assert
    expect(fixture.execute).toHaveBeenCalledTimes(1);
    expect(fixture.dismissals.records).toEqual([
      expect.objectContaining({
        outcome: 'failed',
        detail: expect.objectContaining({ case_open: true, case_role_present: true }),
      }),
    ]);
  });

  it('reports a close that threw after the case closed with the role still applied', async () => {
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.members.set('user-1', { roles: ['case-role'] });
    fixture.execute.mockImplementationOnce(async (_context, command) => {
      fixture.cases.replace('caseId' in command ? command.caseId : '', {
        status: VerificationStatus.CLOSED_NO_ACTION,
      });
      throw new Error('Failed to remove case role');
    });
    await fixture.service.sweep(fixture.server, at(31));
    expect(fixture.dismissals.records[0]).toEqual(
      expect.objectContaining({
        outcome: 'failed',
        detail: expect.objectContaining({ case_open: false, case_role_present: true }),
      })
    );
  });

  it('releases the claim when the shared close refuses a changed case', async () => {
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.members.set('user-1', { roles: [] });
    fixture.execute.mockResolvedValueOnce({ kind: 'denied', code: 'stale_state' });
    await fixture.service.sweep(fixture.server, at(31));
    expect(fixture.dismissals.records).toEqual([]);
  });

  it('completes an interrupted attempt as unknown, reports it once and only retries after new activity', async () => {
    // Arrange
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.members.set('user-1', { roles: ['case-role'] });
    const [interrupted] =
      (await fixture.dismissals.claim({
        serverId: 'guild-1',
        userId: 'user-1',
        startedAt: at(31),
        policy: { seen: 'true:30', since: at(0).toISOString() },
        cases: [{ id: 'case-1', revision: 0, lastActivityAt: created, warnedAt: at(23) }],
      })) ?? [];

    // Act
    const inFlight = await fixture.service.sweep(fixture.server, at(31, 60_000));
    const slow = await fixture.service.sweep(fixture.server, at(31, 16 * 60_000));
    const expired = await fixture.service.sweep(fixture.server, at(31, 61 * 60_000));
    await fixture.service.markReported([interrupted.id], at(31, 61 * 60_000));
    await fixture.dismissals.complete([interrupted.id], 'access_restored', {}, at(32));
    const sameEpoch = await fixture.service.sweep(fixture.server, at(40));
    fixture.dismissals.facts.set('case-1', { latestHumanActionAt: at(41) });
    const rewarn = await fixture.service.sweep(fixture.server, at(64));
    await fixture.service.recordWarnings(rewarn.warnings, at(64));
    await fixture.service.sweep(fixture.server, at(71));

    // Assert
    expect(inFlight.dismissals).toEqual([]);
    expect(slow.dismissals).toEqual([]);
    expect(expired.dismissals).toEqual([
      expect.objectContaining({ outcome: 'unknown', detail: { interrupted: true } }),
    ]);
    expect(sameEpoch.dismissals).toEqual([]);
    expect(fixture.dismissals.records[0]).toEqual(
      expect.objectContaining({ outcome: 'unknown', reported_at: at(31, 61 * 60_000) })
    );
    expect(rewarn.warnings.map((warning) => warning.event.id)).toEqual(['case-1']);
    expect(fixture.execute).toHaveBeenCalledTimes(1);
  });

  it('allows a new cycle after the case is reopened', async () => {
    // Arrange
    const fixture = arrange();
    fixture.cases.seed(pendingCase('case-1', 'user-1', warnedAt(23)));
    fixture.members.set('user-1', { roles: ['case-role'] });
    await fixture.service.sweep(fixture.server, at(31));
    fixture.cases.replace('case-1', {
      status: VerificationStatus.PENDING,
      case_revision: 1,
      resolved_at: null,
      metadata: { review_activity: null },
    });
    fixture.dismissals.facts.set('case-1', { latestHumanActionAt: at(40) });

    // Act
    const reopened = await fixture.service.sweep(fixture.server, at(63));
    await fixture.service.recordWarnings(reopened.warnings, at(63));
    await fixture.service.sweep(fixture.server, at(70));

    // Assert
    expect(fixture.execute).toHaveBeenCalledTimes(2);
    expect(fixture.dismissals.records.map((record) => record.case_revision)).toEqual([0, 1]);
  });

  it('warns a backlog over several reminders, longest idle first', async () => {
    // Arrange
    const fixture = arrange();
    for (let index = 0; index < MAX_STALE_WARNINGS_PER_REPORT + 5; index++)
      fixture.cases.seed(pendingCase(`case-${index}`, `user-${index}`));

    // Act
    const result = await fixture.service.sweep(fixture.server, at(40));

    // Assert
    expect(result.warnings).toHaveLength(MAX_STALE_WARNINGS_PER_REPORT);
    expect(result.deferredWarnings).toBe(5);
    expect(fixture.execute).not.toHaveBeenCalled();
  });
});
