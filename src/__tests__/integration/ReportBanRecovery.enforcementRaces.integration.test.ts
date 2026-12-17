import { ModerationOutcomeSource, VerificationStatus } from '../../repositories/types';
import { getPrismaClient } from '../testDb';
import { getReportBanAttemptToken } from '../../repositories/ModerationActionRequestRepository';
import {
  fixture,
  suspiciousMessageDetection,
  createPausePoint,
  integration,
} from './reportBanRecoveryTestHarness';

jest.mock('../../../apps/web/lib/setupDataAdapter', () => ({ getPostgresPool: jest.fn() }));

function seedVerifiedMember(f: Awaited<ReturnType<typeof fixture>>) {
  return f.members.upsertMember('guild', 'target', {
    verification_status: VerificationStatus.VERIFIED,
    case_role_active: false,
    join_date: f.member.joinedAt,
    last_status_change: new Date('2025-01-02T00:00:00Z'),
  });
}

integration('report-ban stale worker recovery with real services and Postgres', () => {
  it.each(['http-first', 'observer-first'])(
    'adopts an independent automatic case during paused enforcement (%s)',
    async (ordering) => {
      const f = await fixture();

      const banRequest = createPausePoint();
      f.ban.mockImplementation(async () => {
        banRequest.arrive();
        await banRequest.gate;
      });
      const execution = f.execute();
      try {
        await banRequest.reached;
        expect((await f.requests.findById(f.request.id))?.metadata).toMatchObject({
          report_ban_case_ids: [],
        });
        const create = f.cases.createFromDetection.bind(f.cases);
        jest.spyOn(f.cases, 'createFromDetection').mockImplementation(async (...args) => {
          const inserted = await create(...args);
          expect(inserted.metadata).toMatchObject({
            user_snapshot: { joined_at: f.member.joinedAt!.toISOString() },
          });
          return inserted;
        });
        await f.security.handleSuspiciousMessage(f.member, suspiciousMessageDetection());
        const lateCase = (await f.cases.findByUserAndServer('target', 'guild'))[0];
        expect(lateCase.status).toBe('pending');
        if (ordering === 'observer-first') {
          expect(
            await f.moderation.recordObservedDiscordBan(f.guild, f.user, {
              source: ModerationOutcomeSource.UNKNOWN_EXTERNAL,
            })
          ).toBe(0);
          expect((await f.cases.findById(lateCase.id))?.status).toBe('pending');
          expect(await f.outcomeRepo.findByUserAndServer('target', 'guild')).toHaveLength(0);
        }
        banRequest.resume();
        expect(await execution).toEqual({ status: 'banned' });
        expect(await f.cases.findById(lateCase.id)).toMatchObject({
          status: 'banned',
          metadata: { report_ban_operation_id: f.request.id },
        });
        expect((await f.requests.findById(f.request.id))?.metadata).toMatchObject({
          report_ban_case_ids: [lateCase.id],
        });
        expect(await f.actionRepo.getActionHistory('target', 'guild')).toEqual([
          expect.objectContaining({ verification_event_id: lateCase.id }),
        ]);
        expect(f.queue.deleteCaseMirror).toHaveBeenCalledWith(lateCase.id);
        expect(f.ban).toHaveBeenCalledTimes(1);
      } finally {
        banRequest.resume();
        await execution;
      }
    }
  );

  it('retains successful case role state when an in-flight ban is rejected', async () => {
    const f = await fixture();
    await seedVerifiedMember(f);

    const banRequest = createPausePoint();
    f.ban.mockImplementation(async () => {
      banRequest.arrive();
      await banRequest.gate;
      throw Object.assign(new Error('Missing permissions'), { code: 50013 });
    });
    const execution = f.execute().catch((error: unknown) => error);
    try {
      await banRequest.reached;
      await f.security.handleSuspiciousMessage(f.member, suspiciousMessageDetection());
      expect((await f.requests.findById(f.request.id))?.metadata).toMatchObject({
        report_ban_phase: 'enforcement_started',
      });
      expect(f.roles.assignCaseRole).toHaveBeenCalledTimes(1);
      banRequest.resume();
      expect(await execution).toMatchObject({ code: 50013 });
      expect((await f.cases.findByUserAndServer('target', 'guild'))[0].status).toBe('pending');
      expect(await f.members.findByServerAndUser('guild', 'target')).toMatchObject({
        verification_status: 'pending',
        case_role_active: true,
      });
      expect((await f.requests.findById(f.request.id))?.metadata).toMatchObject({
        report_ban_phase: null,
      });
      expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(0);
      expect(f.ban).toHaveBeenCalledTimes(1);
    } finally {
      banRequest.resume();
      await execution;
    }
  });

  it.each(['same-membership', 'newer-decision', 'later-join'])(
    'orders role setup started after confirmation against %s',
    async (state) => {
      const f = await fixture();
      await seedVerifiedMember(f);
      f.ban.mockImplementation(async () => {
        await f.cases.createFromDetection(null, 'guild', 'target', VerificationStatus.PENDING, {
          user_snapshot: { joined_at: f.member.joinedAt!.toISOString() },
        });
      });
      const adopt = f.requests.adoptConfirmedReportBanCases.bind(f.requests);
      jest.spyOn(f.requests, 'adoptConfirmedReportBanCases').mockImplementation(async (...args) => {
        const request = (await f.requests.findById(f.request.id))!;
        const confirmedAt = new Date(
          String((request.metadata as Record<string, unknown>).report_ban_confirmed_at)
        );
        // Start role work strictly after the persisted confirmation boundary.
        while (Date.now() <= confirmedAt.getTime())
          await new Promise((resolve) => setTimeout(resolve, 1));
        if (state !== 'same-membership')
          await f.members.upsertMember('guild', 'target', {
            verification_status: VerificationStatus.VERIFIED,
            case_role_active: false,
            last_status_change: new Date(confirmedAt.getTime() + 1),
            ...(state === 'later-join' ? { join_date: new Date(confirmedAt.getTime() + 1) } : {}),
          });
        await f.moderation.applyCaseRole(f.member);
        const membership = (await f.members.findByServerAndUser('guild', 'target'))!;
        if (state === 'same-membership') {
          expect(membership).toMatchObject({
            verification_status: 'pending',
            case_role_active: true,
          });
          expect(membership.last_status_change).toEqual(confirmedAt);
        } else
          expect(membership).toMatchObject({
            verification_status: 'verified',
            case_role_active: false,
          });
        return adopt(...args);
      });
      expect(await f.execute()).toEqual({ status: 'banned' });
      expect(await f.members.findByServerAndUser('guild', 'target')).toMatchObject({
        verification_status: state === 'same-membership' ? 'banned' : 'verified',
        case_role_active: false,
      });
      expect(f.roles.assignCaseRole).toHaveBeenCalledTimes(1);
      expect(f.ban).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['after-cleanup', 'before-adoption'])(
    'preserves confirmed cleanup when late role assignment finishes %s',
    async (ordering) => {
      const f = await fixture();

      const banRequest = createPausePoint();
      const roleAssignment = createPausePoint();
      f.ban.mockImplementation(async () => {
        banRequest.arrive();
        await banRequest.gate;
      });
      f.roles.assignCaseRole.mockImplementation(async () => {
        roleAssignment.arrive();
        await roleAssignment.gate;
        return true;
      });

      const caseAdoption = createPausePoint();
      if (ordering === 'before-adoption') {
        const adopt = f.requests.adoptConfirmedReportBanCases.bind(f.requests);
        jest
          .spyOn(f.requests, 'adoptConfirmedReportBanCases')
          .mockImplementation(async (...args) => {
            caseAdoption.arrive();
            await caseAdoption.gate;
            return adopt(...args);
          });
      }
      const execution = f.execute();
      await banRequest.reached;
      const setup = f.security.handleSuspiciousMessage(f.member, suspiciousMessageDetection());
      try {
        await roleAssignment.reached;
        const lateCase = (await f.cases.findByUserAndServer('target', 'guild'))[0];
        banRequest.resume();
        if (ordering === 'before-adoption') {
          await caseAdoption.reached;
          expect((await f.requests.findById(f.request.id))?.metadata).toMatchObject({
            report_ban_phase: 'discord_confirmed',
            report_ban_case_ids: [],
          });
          roleAssignment.resume();
          await setup;
          caseAdoption.resume();
        }
        expect(await execution).toEqual({ status: 'banned' });
        roleAssignment.resume();
        await setup;
        expect(await f.members.findByServerAndUser('guild', 'target')).toMatchObject({
          verification_status: 'banned',
          case_role_active: false,
        });
        expect(await f.cases.findById(lateCase.id)).toMatchObject({
          status: 'banned',
          metadata: { report_ban_operation_id: f.request.id },
        });
        if (ordering === 'after-cleanup')
          expect(f.threads.createVerificationThread).not.toHaveBeenCalled();
        expect(f.queue.deleteCaseMirror).toHaveBeenCalledWith(lateCase.id);
        expect(f.ban).toHaveBeenCalledTimes(1);
      } finally {
        banRequest.resume();
        roleAssignment.resume();
        caseAdoption.resume();
        await Promise.all([execution, setup]);
      }
    }
  );

  it.each([
    ['restart', 'banned_updates_pending'],
    ['competing', 'banned_updates_pending'],
    ['unknown-case-epoch', 'banned_updates_pending'],
    ['missing-ban-epoch', 'banned_updates_pending'],
    ['later-join', 'banned'],
    ['later-join-before-confirmation', 'banned'],
    ['after-confirmation', 'banned'],
    ['uncertain', 'ban_outcome_unknown'],
  ] as const)('bounds late-case adoption for %s', async (scenario, expected) => {
    const f = await fixture();
    let lateId = '';
    const newJoin = new Date(
      Date.now() + (scenario === 'later-join-before-confirmation' ? -1000 : 60000)
    );
    if (scenario === 'missing-ban-epoch') Object.assign(f.member, { joinedAt: null });
    f.ban.mockImplementation(async () => {
      const event = await f.cases.createFromDetection(
        null,
        'guild',
        'target',
        VerificationStatus.PENDING,
        scenario === 'unknown-case-epoch'
          ? {}
          : {
              user_snapshot: {
                joined_at: scenario.startsWith('later-join')
                  ? newJoin.toISOString()
                  : '2025-01-01T00:00:00.000Z',
              },
            }
      );
      lateId = event.id;
      if (scenario === 'competing')
        await f.cases.claimTerminalActions(
          [event.id],
          'guild',
          'target',
          'case-terminal-action:other'
        );
      if (scenario === 'after-confirmation')
        await getPrismaClient().verification_events.update({
          where: { id: event.id },
          data: { created_at: new Date(Date.now() + 60000) },
        });
      if (scenario.startsWith('later-join'))
        await f.members.upsertMember('guild', 'target', {
          join_date: newJoin,
          last_status_change: newJoin,
          verification_status: VerificationStatus.VERIFIED,
        });
      if (scenario === 'uncertain') throw new Error('socket closed');
    });
    const finalize = jest.spyOn(f.moderation, 'finalizeObservedBan');
    if (scenario === 'restart')
      finalize.mockRejectedValueOnce(new Error('interrupted after adoption'));
    const result = await f.execute();
    expect(result.status).toBe(expected);
    const stored = (await f.requests.findById(f.request.id))!;
    if (scenario === 'restart') {
      expect(stored.metadata).toMatchObject({ report_ban_case_ids: [lateId] });
      expect(await f.cases.findById(lateId)).toMatchObject({
        status: 'pending',
        metadata: { report_ban_enforcement_operation_id: f.request.id },
      });
      await f.cases.patchMetadata(lateId, { evidence_snapshot: { retained: true } });
      expect(await f.requests.adoptConfirmedReportBanCases(f.request.id, 'stale-token')).toBeNull();
      f.banFetch.mockRejectedValue({ code: 10026 });
      expect(await f.security.reconcileReportBan(stored)).toEqual({ status: 'banned' });
      expect(await f.cases.findById(lateId)).toMatchObject({
        status: 'banned',
        metadata: { evidence_snapshot: { retained: true }, report_ban_operation_id: f.request.id },
      });
      expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(1);
    } else {
      expect(await f.cases.findById(lateId)).toMatchObject({
        status: 'pending',
        quarantine_attempt_id: scenario === 'competing' ? 'case-terminal-action:other' : null,
      });
      if (scenario.startsWith('later-join'))
        expect(await f.members.findByServerAndUser('guild', 'target')).toMatchObject({
          verification_status: 'verified',
          join_date: newJoin,
        });
      if (scenario === 'uncertain')
        expect(
          await f.requests.adoptConfirmedReportBanCases(
            f.request.id,
            getReportBanAttemptToken(stored)!
          )
        ).toBeNull();
      if (expected !== 'banned') expect(finalize).not.toHaveBeenCalled();
    }
    expect(f.ban).toHaveBeenCalledTimes(1);
  });
});
