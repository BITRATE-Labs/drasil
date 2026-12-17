import { CaseRoleReleaseReconciliationService } from '../../services/CaseRoleReleaseReconciliationService';
import { RoleQuarantineSnapshotRepository } from '../../repositories/RoleQuarantineSnapshotRepository';
import { Pool } from 'pg';
import { insertModerationActionRequestWithReceipt } from '../../../apps/web/lib/moderationActionRequestQueue';
import {
  CaseKind,
  ModerationOutcomeSource,
  ModerationActionRequestType,
  ReportIntakeStatus,
  VerificationStatus,
} from '../../repositories/types';
import { getPrismaClient } from '../testDb';
import { getReportBanAttemptToken } from '../../repositories/ModerationActionRequestRepository';
import {
  fixture,
  PersistenceInput,
  createPausePoint,
  integration,
  expireReportBanLease,
} from './reportBanRecoveryTestHarness';
import { expectReportBanGuardsReleased } from '../fakes/reportBanScenario';

jest.mock('../../../apps/web/lib/setupDataAdapter', () => ({ getPostgresPool: jest.fn() }));

async function persistRetry(
  f: Awaited<ReturnType<typeof fixture>>,
  surface: string,
  input: PersistenceInput
) {
  if (surface === 'web') {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    try {
      await insertModerationActionRequestWithReceipt(pool, input);
    } finally {
      await pool.end();
    }
  } else
    await f.requests.enqueue({
      ...input,
      actionType: ModerationActionRequestType.BAN_OBSERVED_DETECTION,
    });
}

integration('report-ban stale worker recovery with real services and Postgres', () => {
  it('fails a stale phase-less owner and fences its late continuation before explicit retry', async () => {
    const f = await fixture();
    const claimed = (await f.requests.claimNext())!;
    expect(claimed.status).toBe('processing');
    await getPrismaClient().moderation_action_requests.update({
      where: { id: claimed.id },
      data: { updated_at: new Date(Date.now() - 16 * 60_000) },
    });
    // A fresh worker observes the crash boundary before any preparation was saved.
    await f.worker().processPendingRequests();
    expect((await f.requests.findById(claimed.id))?.status).toBe('failed');
    await expect(
      f.security.banObservedDetection(
        f.member,
        f.detection.id,
        f.moderator,
        'Confirmed spam',
        claimed
      )
    ).rejects.toThrow();
    expect(f.ban).not.toHaveBeenCalled();
    const retry = await f.requests.enqueue({
      serverId: 'guild',
      actorId: 'moderator',
      actorSurface: 'web',
      targetUserId: 'target',
      reportIntakeId: f.report.id,
      detectionEventId: f.detection.id,
      actionType: ModerationActionRequestType.BAN_OBSERVED_DETECTION,
      idempotencyKey: f.request.idempotency_key,
      metadata: { reason: 'Confirmed spam' },
    });
    expect(getReportBanAttemptToken(retry)).not.toBe(getReportBanAttemptToken(claimed));
    await expect(
      f.security.banObservedDetection(
        f.member,
        f.detection.id,
        f.moderator,
        'Confirmed spam',
        claimed
      )
    ).rejects.toThrow();
    await f.worker().processPendingRequests();
    expect(f.ban).toHaveBeenCalledTimes(1);
    expect((await f.requests.findById(claimed.id))?.status).toBe('completed');
  });

  it.each(['expiry', 'observer', 'preparing observer', 'unban'])(
    'preserves report-ban ownership and historical cleanup across %s',
    async (boundary) => {
      const f = await fixture();
      const event = await f.createPendingCase();
      await f.cases.update(event.id, { case_kind: CaseKind.COMPROMISED_ACCOUNT });

      const oldWorker = createPausePoint();
      if (boundary === 'preparing observer') {
        const merge = f.requests.transitionReportBan.bind(f.requests);
        jest.spyOn(f.requests, 'transitionReportBan').mockImplementation(async (...args) => {
          if (args[1].kind === 'start_enforcement') {
            oldWorker.arrive();
            await oldWorker.gate;
          }
          return merge(...args);
        });
      } else {
        f.ban.mockImplementationOnce(async () => {
          oldWorker.arrive();
          await oldWorker.gate;
        });
      }
      const executing = f.execute().catch((error: unknown) => error);
      await oldWorker.reached;
      const owned = (await f.cases.findById(event.id))!;
      if (boundary === 'expiry') {
        const expiry = new CaseRoleReleaseReconciliationService(
          f.client,
          f.cases,
          f.roles as never,
          new RoleQuarantineSnapshotRepository(getPrismaClient()),
          {} as never,
          {} as never,
          {} as never,
          f.notifications as never,
          f.queue as never
        );
        await expiry.runOnce(new Date(Date.now() + 6 * 60_000));
        expect((await f.cases.findById(event.id))?.quarantine_attempt_id).toBe(
          owned.quarantine_attempt_id
        );
        expect(
          await f.cases.recoverExpiredQuarantineAttempt(
            event.id,
            owned.quarantine_attempt_id!,
            new Date(Date.now() + 6 * 60_000),
            {}
          )
        ).toBeNull();
      }
      if (boundary.includes('observer')) {
        const observed = await f.moderation.recordObservedDiscordBan(f.guild, f.user, {
          source: ModerationOutcomeSource.UNKNOWN_EXTERNAL,
          sourceDetail: 'guildBanAdd',
        });
        expect(observed).toBe(boundary === 'preparing observer' ? 1 : 0);
        if (boundary === 'observer') {
          // Exercise the mutation fence even when the observer read a pre-enforcement snapshot.
          expect(
            await f.cases.update(
              event.id,
              { status: VerificationStatus.BANNED, metadata: {} },
              { allowQuarantineOverride: true, deferReportBanEnforcement: true }
            )
          ).toBeNull();
        }
      }
      if (boundary === 'unban') {
        jest
          .spyOn(f.moderation, 'finalizeObservedBan')
          .mockRejectedValueOnce(new Error('cleanup interrupted'));
      }
      oldWorker.resume();
      const result = await executing;
      if (boundary === 'preparing observer') {
        expect(result).toBeInstanceOf(Error);
        expect(f.ban).not.toHaveBeenCalled();
        expect(await f.outcomeRepo.findByUserAndServer('target', 'guild')).toMatchObject([
          { source: 'unknown_external' },
        ]);
        return;
      }
      if (boundary === 'unban') {
        expect(result).toMatchObject({ status: 'banned_updates_pending' });
        f.banFetch.mockRejectedValue({ code: 10026, message: 'Unknown Ban' });
        const rejoinedAt = new Date(Date.now() + 1000);
        await f.members.upsertMember('guild', 'target', {
          verification_status: VerificationStatus.VERIFIED,
          case_role_active: false,
          last_status_change: rejoinedAt,
          join_date: rejoinedAt,
        });
        await expireReportBanLease(f);
        await f.worker().processPendingRequests();
        expect(await f.members.findByServerAndUser('guild', 'target')).toMatchObject({
          verification_status: 'verified',
          last_status_change: rejoinedAt,
          join_date: rejoinedAt,
        });
      } else expect(result).toEqual({ status: 'banned' });
      expect(await f.requests.findById(f.request.id)).toMatchObject({
        status: 'completed',
        result: { observed_ban_result: { status: 'banned' } },
        metadata: { report_ban_phase: null },
      });
      expect((await f.cases.findById(event.id))?.status).toBe('banned');
      expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(1);
      expect(await f.outcomeRepo.findByUserAndServer('target', 'guild')).toMatchObject([
        { source: 'drasil' },
      ]);
      expect(f.ban).toHaveBeenCalledTimes(1);
      expect((await f.actionRepo.getActionHistory('target', 'guild'))[0].metadata).toMatchObject({
        user_snapshot: {
          id: 'target',
          username: 'target',
          avatar_url: 'https://example.test/avatar.png',
        },
      });
    }
  );

  it.each(['action', 'outcome'])(
    'does not duplicate %s or regress a successful takeover when the old worker resumes',
    async (boundary) => {
      const f = await fixture();

      const actionCreation = createPausePoint();
      const createAction = f.actionRepo.createAction.bind(f.actionRepo);
      const createOutcome = f.outcomeRepo.createOutcome.bind(f.outcomeRepo);
      if (boundary === 'action')
        jest.spyOn(f.actionRepo, 'createAction').mockImplementationOnce(async (data) => {
          actionCreation.arrive();
          await actionCreation.gate;
          await createAction(data);
          throw new Error('old worker cleanup failed after takeover');
        });
      else
        jest.spyOn(f.outcomeRepo, 'createOutcome').mockImplementationOnce(async (data) => {
          actionCreation.arrive();
          await actionCreation.gate;
          await createOutcome(data);
          throw new Error('old worker cleanup failed after takeover');
        });
      const old = f.execute();
      await actionCreation.reached;
      const due = new Date(Date.now() + 16 * 60_000);
      const takeover = await f.requests.claimReportBanReconciliation(due);
      expect(takeover).not.toBeNull();
      expect(await f.security.reconcileReportBan(takeover!)).toEqual({ status: 'banned' });
      const success = (await f.requests.findById(f.request.id))!;
      actionCreation.resume();
      const stale = await old;
      await f.requests.complete(
        f.request.id,
        { observed_ban_result: stale },
        getReportBanAttemptToken(f.request)
      );
      await f.requests.fail(f.request.id, 'stale failure', getReportBanAttemptToken(f.request));
      expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(1);
      expect(await f.outcomeRepo.findByUserAndServer('target', 'guild')).toHaveLength(1);
      expect(await f.requests.findById(f.request.id)).toMatchObject({
        status: 'completed',
        result: success.result,
        metadata: {
          report_ban_phase: null,
          report_ban_confirmed_at: (success.metadata as Record<string, unknown>)
            .report_ban_confirmed_at,
        },
      });
      expect((await f.reports.findById(f.report.id))?.status).toBe(ReportIntakeStatus.ACTIONED);
      expect(f.ban).toHaveBeenCalledTimes(1);
    }
  );

  it('releases stale preparation before old enforcement resumes without erasing newer departure evidence', async () => {
    const f = await fixture();
    const event = await f.createPendingCase();

    const oldWorker = createPausePoint();
    const merge = f.requests.transitionReportBan.bind(f.requests);
    jest.spyOn(f.requests, 'transitionReportBan').mockImplementation(async (...args) => {
      const patch = args[1];
      if (patch.kind === 'start_enforcement') {
        oldWorker.arrive();
        await oldWorker.gate;
      }
      return merge(...args);
    });
    const old = f.execute();
    await oldWorker.reached;
    const departure = {
      member_left_at: '2026-10-15T12:00:00Z',
      evidence_updated: true,
      reminder_sent: true,
    };
    await f.cases.patchMetadata(event.id, departure);
    const takeover = await f.requests.claimReportBanReconciliation(
      new Date(Date.now() + 16 * 60_000)
    );
    expect(takeover?.metadata).toMatchObject({ report_ban_phase: 'preparing' });
    expect(await f.security.reconcileReportBan(takeover!)).toEqual({ status: 'already_handled' });
    oldWorker.resume();
    await expect(old).rejects.toThrow('Report ban preparation ownership changed');
    expect(f.ban).not.toHaveBeenCalled();
    expect(await f.cases.findById(event.id)).toMatchObject({
      status: 'pending',
      quarantine_attempt_id: null,
      metadata: departure,
    });
    await expectReportBanGuardsReleased(f);
  });

  it('does not release guards when the old preparing snapshot reaches the lock after confirmed enforcement', async () => {
    const f = await fixture();
    const event = await f.createPendingCase();

    const staleSnapshot = createPausePoint();

    const preparation = createPausePoint();
    const merge = f.requests.transitionReportBan.bind(f.requests);
    jest.spyOn(f.requests, 'transitionReportBan').mockImplementation(async (...args) => {
      const patch = args[1];
      if (patch.kind === 'start_enforcement') {
        preparation.arrive();
        await preparation.gate;
      }
      return merge(...args);
    });
    const old = f.execute();
    await preparation.reached;
    expect((await f.requests.findById(f.request.id))?.metadata).toMatchObject({
      report_ban_phase: 'preparing',
    });
    const release = f.requests.releaseReportBanPreparation.bind(f.requests);
    jest
      .spyOn(f.requests, 'releaseReportBanPreparation')
      .mockImplementationOnce(async (...args) => {
        staleSnapshot.arrive();
        await staleSnapshot.gate;
        return release(...args);
      });
    const staleRelease = f.requests.releaseReportBanPreparation(
      f.request.id,
      'preparing',
      getReportBanAttemptToken(f.request)
    );
    await staleSnapshot.reached;
    preparation.resume();
    expect(await old).toEqual({ status: 'banned' });
    const success = (await f.requests.findById(f.request.id))!;
    staleSnapshot.resume();
    expect(await staleRelease).toMatchObject({ status: 'completed', result: success.result });
    expect(await f.cases.findById(event.id)).toMatchObject({
      status: 'banned',
      metadata: { report_ban_operation_id: f.request.id },
    });
    expect((await f.reports.findById(f.report.id))?.metadata).toHaveProperty(
      'report_ban_operation_id',
      f.request.id
    );
    expect((await f.detections.findById(f.detection.id))?.metadata).toHaveProperty(
      'observed_action',
      'ban'
    );
    expect(f.ban).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['bot', 'enforcement'],
    ['web', 'enforcement'],
    ['bot', 'terminal claim'],
    ['web', 'terminal claim'],
  ])('fences paused preparation from an ordinary %s retry at %s', async (surface, pausePoint) => {
    const f = await fixture();
    const event = await f.createPendingCase();

    const workerA = createPausePoint();

    const workerB = createPausePoint();
    const merge = f.requests.transitionReportBan.bind(f.requests);
    let transitions = 0;
    jest.spyOn(f.requests, 'transitionReportBan').mockImplementation(async (...args) => {
      if (pausePoint === 'enforcement' && args[1].kind === 'start_enforcement') {
        transitions++;
        if (transitions === 1) {
          workerA.arrive();
          await workerA.gate;
        } else {
          workerB.arrive();
          await workerB.gate;
        }
      }
      return merge(...args);
    });
    if (pausePoint === 'terminal claim') {
      const claim = f.cases.claimTerminalActions.bind(f.cases);
      let claims = 0;
      jest.spyOn(f.cases, 'claimTerminalActions').mockImplementation(async (...args) => {
        claims++;
        if (claims === 1) {
          workerA.arrive();
          await workerA.gate;
        } else {
          workerB.arrive();
          await workerB.gate;
        }
        return claim(...args);
      });
    }
    try {
      const old = f.execute().then(
        (value) => value,
        (error) => error as Error
      );
      await Promise.race([
        workerA.reached,
        old.then((value) => {
          throw new Error(`A ended before pause: ${String(value)}`);
        }),
      ]);
      const oldSnapshot = (await f.requests.findById(f.request.id))!;
      await f.security.reconcileReportBan(oldSnapshot);
      const input: PersistenceInput = f.retryInput({
        actorSurface: surface,
        metadata: { reason: 'Confirmed spam' },
      });
      await persistRetry(f, surface, input);
      const retry = (await f.requests.claimNext())!;
      expect(retry.id).toBe(f.request.id);
      const newer = f.security.banObservedDetection(
        f.member,
        f.detection.id,
        f.moderator,
        'Confirmed spam',
        retry
      );
      await Promise.race([
        workerB.reached,
        newer.then((value) => {
          throw new Error(`B ended before pause: ${JSON.stringify(value)}`);
        }),
      ]);
      const token = (oldSnapshot.metadata as Record<string, unknown>)
        .report_ban_attempt_token as string;
      const activeBefore = (await f.requests.findById(retry.id))!;
      await f.requests.releaseReportBanPreparation(retry.id, 'preparing', token);
      await f.requests.complete(retry.id, { observed_ban_result: { status: 'banned' } }, token);
      await f.requests.fail(retry.id, 'stale failure', token);
      await f.requests.heartbeat(retry.id, token);
      expect(await f.requests.findById(retry.id)).toEqual(activeBefore);
      expect((await f.reports.findById(f.report.id))?.metadata).toHaveProperty(
        'report_ban_operation_id',
        retry.id
      );
      expect((await f.detections.findById(f.detection.id))?.metadata).toHaveProperty(
        'observed_action',
        'ban'
      );
      expect((await f.cases.findById(event.id))?.quarantine_attempt_id).toBe(
        pausePoint === 'terminal claim'
          ? null
          : (activeBefore.metadata as Record<string, unknown>).report_ban_attempt_id
      );
      workerA.resume();
      expect(await old).toBeInstanceOf(Error);
      const active = (await f.requests.findById(retry.id))!;
      expect(active.metadata).toMatchObject({ report_ban_phase: 'preparing' });
      expect(f.ban).not.toHaveBeenCalled();
      workerB.resume();
      expect(await newer).toEqual({ status: 'banned' });
      expect(f.ban).toHaveBeenCalledTimes(1);
      expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(1);
      expect(await f.outcomeRepo.findByUserAndServer('target', 'guild')).toHaveLength(1);
      expect((await f.cases.findById(event.id))?.status).toBe('banned');
      expect((await f.reports.findById(f.report.id))?.status).toBe('actioned');
      expect(await f.requests.findById(retry.id)).toMatchObject({
        status: 'completed',
        metadata: { report_ban_phase: null },
        result: { observed_ban_result: { status: 'banned' } },
      });
    } finally {
      workerA.resume();
      workerB.resume();
    }
  });

  it.each(['bot', 'web'])(
    'retains uncertain failed %s requests instead of rotating the attempt',
    async (surface) => {
      const f = await fixture();
      const input: PersistenceInput = f.retryInput({
        actorSurface: surface,
      });
      for (const [phase, status] of [
        ['enforcement_started', null],
        ['discord_confirmed', null],
        ['reconciliation_required', null],
        [null, 'ban_outcome_unknown'],
        [null, 'banned_updates_pending'],
      ]) {
        const seeded = await getPrismaClient().moderation_action_requests.update({
          where: { id: f.request.id },
          data: {
            status: 'failed',
            metadata: { ...(f.request.metadata as object), report_ban_phase: phase },
            result: status ? { observed_ban_result: { status, operationId: f.request.id } } : {},
          },
        });
        await persistRetry(f, surface, input);
        expect(await f.requests.findById(f.request.id)).toMatchObject({
          status: 'failed',
          metadata: seeded.metadata,
          result: seeded.result,
        });
        expect(await f.requests.claimNext()).toBeNull();
      }
      expect(f.ban).not.toHaveBeenCalled();
    }
  );
});
