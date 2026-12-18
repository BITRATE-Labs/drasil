import { Prisma } from '../../db/prisma';
import { User } from 'discord.js';
import {
  ModerationOutcomeSource,
  ModerationActionRequestType,
  VerificationStatus,
} from '../../repositories/types';
import { getPrismaClient } from '../testDb';
import {
  getReportBanAttemptToken,
  ModerationActionRequestRepository,
} from '../../repositories/ModerationActionRequestRepository';
import {
  uncertain,
  fixture,
  createPausePoint,
  integration,
  reuseTransactionClient,
} from './reportBanRecoveryTestHarness';
import { expectReportBanGuardsReleased } from '../fakes/reportBanScenario';

jest.mock('../../../apps/web/lib/setupDataAdapter', () => ({ getPostgresPool: jest.fn() }));

function observationAfterReview(f: Awaited<ReturnType<typeof uncertain>>) {
  // The request uses the database clock and the case uses the app clock.
  // These observations arrive after both records and the first review snapshot.
  const requestedAt = f.request.requested_at;
  if (!requestedAt) throw new Error('Expected a persisted ban request time');
  const latest = Math.max(
    requestedAt.getTime(),
    f.event.created_at.getTime(),
    f.reference.updatedAt.getTime()
  );
  return new Date(latest + 1);
}

function enqueueNewDecision(f: Awaited<ReturnType<typeof fixture>>, reason: string) {
  return f.requests.enqueue({
    serverId: 'guild',
    actorId: 'moderator',
    actorSurface: 'discord',
    targetUserId: 'target',
    detectionEventId: f.detection.id,
    reportIntakeId: f.report.id,
    actionType: ModerationActionRequestType.BAN_OBSERVED_DETECTION,
    idempotencyKey: 'ban:report',
    metadata: { reason },
  });
}

integration('report-ban stale worker recovery with real services and Postgres', () => {
  it.each(['observation-first', 'review-first'])(
    'retains delivered bans across uncertain review ownership handoff: %s',
    async (ordering) => {
      const f = await uncertain();
      const observedAt = observationAfterReview(f);

      const reviewLock = createPausePoint();
      const review = f.requests.reviewUncertainReportBan.bind(f.requests);
      jest.spyOn(f.requests, 'reviewUncertainReportBan').mockImplementation(async (input) => {
        if (ordering === 'observation-first') {
          reviewLock.arrive();
          await reviewLock.gate;
          return review(input);
        }
        return getPrismaClient().$transaction(
          async (transaction) => {
            const client = reuseTransactionClient(transaction);
            const result = await new ModerationActionRequestRepository(
              client
            ).reviewUncertainReportBan(input);
            reviewLock.arrive();
            await reviewLock.gate;
            return result;
          },
          { timeout: 15000 }
        );
      });
      const reviewing = f.security
        .reviewUncertainReportBan(f.guild, f.reference, f.moderator, 'No ban at lookup')
        .then(
          () => null,
          (error: unknown) => error
        );
      await reviewLock.reached;
      f.banFetch.mockResolvedValue({ user: f.user });
      const observing = f.moderation.recordObservedDiscordBan(f.guild, f.user, {
        source: ModerationOutcomeSource.UNKNOWN_EXTERNAL,
        sourceDetail: 'guildBanAdd',
        occurredAt: observedAt,
      });
      try {
        if (ordering === 'observation-first') {
          expect(await observing).toBe(0);
          reviewLock.resume();
          expect(await reviewing).toBeInstanceOf(Error);
          const held = (await f.requests.findById(f.request.id))!;
          expect(held.metadata).toMatchObject({
            report_ban_phase: 'reconciliation_required',
            report_ban_observed_ban: {
              source: 'unknown_external',
              source_detail: 'guildBanAdd',
              occurred_at: observedAt.toISOString(),
              attempt_token: f.reference.attemptToken,
              membership_joined_at: f.member.joinedAt!.toISOString(),
              uncertain_result: { observed_ban_result: { status: 'ban_outcome_unknown' } },
            },
          });
          expect((held.metadata as Prisma.JsonObject).report_ban_confirmed_at).toBeUndefined();
          expect(await f.security.reconcileReportBan(held)).toEqual({ status: 'banned' });
        } else {
          // The actual observer has read the still-owned case before waiting on review's lock.
          const observationState = { finished: false };
          void observing.then(() => {
            observationState.finished = true;
          });
          const deadline = Date.now() + 10000;
          while (!observationState.finished) {
            const waiting = await getPrismaClient().$queryRaw<{ count: bigint }[]>`
              SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
                AND wait_event_type = 'Lock' AND query LIKE '%moderation_action_requests%'`;
            if (Number(waiting[0].count)) break;
            if (Date.now() > deadline) throw new Error('Observer did not reach request lock');
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          reviewLock.resume();
          expect(await reviewing).toBeNull();
          expect(await observing).toBe(1);
          expect((await f.requests.findById(f.request.id))?.metadata).not.toHaveProperty(
            'report_ban_observed_ban'
          );
          expect((await f.cases.findById(f.event.id))?.metadata).not.toHaveProperty(
            'report_ban_enforcement_operation_id'
          );
        }
        expect((await f.cases.findById(f.event.id))?.status).toBe('banned');
        expect(f.ban).toHaveBeenCalledTimes(1);
      } finally {
        reviewLock.resume();
        await Promise.all([reviewing, observing]);
      }
    }
  );

  it.each(['newer-attempt', 'newer-revision', 'newer-membership'])(
    'preserves newer state when a delivered ban waits on review: %s',
    async (change) => {
      const f = await uncertain();
      const observedAt = observationAfterReview(f);

      const caseLookup = createPausePoint();
      const find = f.cases.findByUserAndServer.bind(f.cases);
      jest.spyOn(f.cases, 'findByUserAndServer').mockImplementationOnce(async (...args) => {
        const snapshot = await find(...args);
        caseLookup.arrive();
        await caseLookup.gate;
        return snapshot;
      });
      const observing = f.moderation.recordObservedDiscordBan(f.guild, f.user, {
        source: ModerationOutcomeSource.UNKNOWN_EXTERNAL,
        occurredAt: observedAt,
      });
      await caseLookup.reached;
      const newJoin = new Date(observedAt.getTime() + 1000);
      try {
        if (change === 'newer-attempt') {
          await getPrismaClient().moderation_action_requests.update({
            where: { id: f.request.id },
            data: {
              metadata: {
                ...((await f.requests.findById(f.request.id))!.metadata as Prisma.JsonObject),
                report_ban_attempt_token: 'new-attempt',
                report_ban_attempt_id: 'report-ban:new-attempt',
              },
            },
          });
          await getPrismaClient().verification_events.update({
            where: { id: f.event.id },
            data: {
              quarantine_attempt_id: 'report-ban:new-attempt',
            },
          });
        } else if (change === 'newer-revision') {
          await getPrismaClient().verification_events.update({
            where: { id: f.event.id },
            data: {
              case_revision: { increment: 1 },
            },
          });
        } else {
          await f.security.reviewUncertainReportBan(
            f.guild,
            f.reference,
            f.moderator,
            'Absent before delivered event'
          );
          await f.members.upsertMember('guild', 'target', {
            join_date: newJoin,
            verification_status: VerificationStatus.VERIFIED,
            last_status_change: newJoin,
          });
        }
        caseLookup.resume();
        expect(await observing).toBe(change === 'newer-membership' ? 1 : 0);
        const request = (await f.requests.findById(f.request.id))!;
        expect(request.metadata).not.toHaveProperty('report_ban_observed_ban');
        if (change === 'newer-attempt')
          expect(getReportBanAttemptToken(request)).toBe('new-attempt');
        if (change === 'newer-revision')
          expect(await f.cases.findById(f.event.id)).toMatchObject({
            status: 'pending',
            case_revision: 1,
          });
        if (change === 'newer-membership')
          expect(await f.members.findByServerAndUser('guild', 'target')).toMatchObject({
            join_date: newJoin,
            verification_status: 'verified',
            last_status_change: newJoin,
          });
        expect(f.ban).toHaveBeenCalledTimes(1);
      } finally {
        caseLookup.resume();
        await observing;
      }
    }
  );

  it('retains delivered evidence when a fresh later review confirms absence', async () => {
    const f = await uncertain();
    await f.moderation.recordObservedDiscordBan(f.guild, f.user, {
      source: ModerationOutcomeSource.UNKNOWN_EXTERNAL,
      sourceDetail: 'guildBanAdd',
      occurredAt: observationAfterReview(f),
    });
    const reference = await f.security.prepareReportBanReview(f.guild, f.request.id, f.moderator);
    expect(reference.observedBanId).toBeDefined();
    await f.security.reviewUncertainReportBan(
      f.guild,
      reference,
      f.moderator,
      'Ban subsequently removed'
    );
    const stored = (await f.requests.findById(f.request.id))!;
    expect(stored.metadata).toMatchObject({
      observed_ban_reviews: [
        {
          operation_metadata: {
            report_ban_observed_ban: { id: reference.observedBanId, source: 'unknown_external' },
          },
          result: { observed_ban_result: { status: 'ban_outcome_unknown' } },
        },
      ],
    });
    expect(f.ban).toHaveBeenCalledTimes(1);
  });

  it('reviews a detection-only observed ban without requiring or changing a report', async () => {
    const f = await uncertain(false);
    expect(f.request.report_intake_id).toBeNull();
    const reportBefore = await f.reports.findById(f.report.id);
    await f.security.reviewUncertainReportBan(
      f.guild,
      f.reference,
      f.moderator,
      'Reviewed absence'
    );
    expect((await f.requests.findById(f.request.id))?.result).toMatchObject({
      observed_ban_result: { status: 'ban_reviewed_no_current_ban' },
    });
    expect((await f.detections.findById(f.detection.id))?.metadata).not.toHaveProperty(
      'observed_action'
    );
    expect((await f.cases.findById(f.event.id))?.quarantine_attempt_id).toBeNull();
    expect(await f.reports.findById(f.report.id)).toEqual(reportBefore);
    expect(f.ban).toHaveBeenCalledTimes(1);
    expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(0);
  });

  it('reviews absence without enforcement, retains history, and requires a new review for a fresh uncertain attempt', async () => {
    const f = await uncertain();
    const beforeMember = await f.members.findByServerAndUser('guild', 'target');
    await f.security.reviewUncertainReportBan(
      f.guild,
      f.reference,
      f.moderator,
      'Reviewed audit trail'
    );
    await f.security.reviewUncertainReportBan(f.guild, f.reference, f.moderator, 'Repeated review');
    const reviewed = (await f.requests.findById(f.request.id))!;
    expect(reviewed.result).toMatchObject({
      observed_ban_result: { status: 'ban_reviewed_no_current_ban' },
    });
    expect(reviewed.metadata).toMatchObject({
      report_ban_phase: null,
      observed_ban_reviews: [
        expect.objectContaining({
          attempt_token: f.reference.attemptToken,
          reviewed_by: 'moderator',
          reason: 'Reviewed audit trail',
          disposition: 'no_current_ban_historical_outcome_uncertain',
          result: {
            observed_ban_result: { status: 'ban_outcome_unknown', operationId: f.request.id },
          },
        }),
      ],
    });
    expect((reviewed.metadata as Record<string, unknown>).observed_ban_reviews).toHaveLength(1);
    await expectReportBanGuardsReleased(f);
    expect(await f.cases.findById(f.event.id)).toMatchObject({
      status: 'pending',
      quarantine_attempt_id: null,
      containment_status: f.event.containment_status,
    });
    expect(await f.members.findByServerAndUser('guild', 'target')).toEqual(beforeMember);
    expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(0);
    expect(f.ban).toHaveBeenCalledTimes(1);
    const retry = await enqueueNewDecision(f, 'New decision');
    expect(getReportBanAttemptToken(retry)).not.toBe(f.reference.attemptToken);
    const retryResult = await f.security.banObservedDetection(
      f.member,
      f.detection.id,
      f.moderator,
      'New decision',
      retry
    );
    expect(retryResult.status).toBe('ban_outcome_unknown');
    await f.requests.complete(
      retry.id,
      { observed_ban_result: retryResult },
      getReportBanAttemptToken(retry)
    );
    await expect(
      f.security.reviewUncertainReportBan(f.guild, f.reference, f.moderator, 'Old acknowledgment')
    ).rejects.toThrow('operation changed');
    expect((await f.requests.findById(retry.id))?.metadata).toMatchObject({
      report_ban_phase: 'reconciliation_required',
    });
    expect((await f.reports.findById(f.report.id))?.metadata).toHaveProperty(
      'report_ban_operation_id',
      retry.id
    );
    expect(f.ban).toHaveBeenCalledTimes(2);
  });

  it('retains a different reviewer audit separately from a later successful ban and analytics', async () => {
    const f = await uncertain();
    const reviewer = { id: 'reviewer', username: 'reviewer' } as User;
    (f.guild.members.fetch as jest.Mock).mockResolvedValue({ permissions: { has: () => true } });
    await f.security.reviewUncertainReportBan(f.guild, f.reference, reviewer, 'Reviewed absence');
    expect(
      await getPrismaClient().users.findUnique({ where: { discord_id: reviewer.id } })
    ).not.toBeNull();
    const retry = await enqueueNewDecision(f, 'New confirmed decision');
    Object.assign(f.member, { joinedAt: null });
    f.ban.mockResolvedValue(undefined);
    expect(
      await f.security.banObservedDetection(
        f.member,
        f.detection.id,
        f.moderator,
        'New confirmed decision',
        retry
      )
    ).toEqual({ status: 'banned' });
    const completed = (await f.requests.findById(retry.id))!;
    expect(completed.metadata).toMatchObject({
      report_ban_membership_joined_at: null,
      observed_ban_reviews: [
        expect.objectContaining({
          reviewed_by: 'reviewer',
          attempt_token: f.reference.attemptToken,
        }),
      ],
    });
    expect(await f.actionRepo.getActionHistory('target', 'guild')).toEqual([
      expect.objectContaining({ action_type: 'ban', admin_id: 'moderator' }),
    ]);
    expect(await f.outcomeRepo.findByUserAndServer('target', 'guild')).toHaveLength(1);
    expect(f.analytics.captureUserEvent).toHaveBeenCalledTimes(1);
    expect(f.ban).toHaveBeenCalledTimes(2);
  });

  it.each(['present', 'permission', 'operation', 'version', 'timeout', 'confirmed'])(
    'rejects no-current-ban review after %s changes',
    async (change) => {
      const f = await uncertain();
      if (change === 'present') f.banFetch.mockResolvedValue({ user: f.user });
      if (change === 'permission')
        (f.guild.members.fetch as jest.Mock).mockResolvedValue({
          permissions: { has: () => false },
        });
      if (change === 'operation') f.reference.targetUserId = 'other-user';
      if (change === 'version') await f.requests.heartbeat(f.request.id, f.reference.attemptToken);
      if (change === 'confirmed')
        await f.requests.transitionReportBan(
          f.request.id,
          {
            kind: 'confirm_discord',
            report_ban_confirmed_at: new Date().toISOString(),
          },
          f.reference.attemptToken
        );
      if (change === 'timeout') f.banFetch.mockRejectedValue(new Error('timeout'));
      await expect(
        f.security.reviewUncertainReportBan(f.guild, f.reference, f.moderator, 'Review')
      ).rejects.toThrow();
      expect((await f.requests.findById(f.request.id))?.metadata).toMatchObject({
        report_ban_phase: change === 'confirmed' ? 'discord_confirmed' : 'reconciliation_required',
      });
      expect(f.ban).toHaveBeenCalledTimes(1);
    }
  );

  it('fences paused reconciliation and preserves newer case ownership and member state', async () => {
    const f = await uncertain();
    const stale = (await f.requests.findById(f.request.id))!;
    await getPrismaClient().verification_events.update({
      where: { id: f.event.id },
      data: { quarantine_attempt_id: 'new-owner' },
    });
    await f.members.upsertMember('guild', 'target', {
      verification_status: VerificationStatus.VERIFIED,
      last_status_change: new Date(Date.now() + 60000),
    });

    const banLookup = createPausePoint();
    f.banFetch.mockImplementationOnce(async () => {
      banLookup.arrive();
      await banLookup.gate;
      return { user: f.user };
    });
    const reconciling = f.security.reconcileReportBan(stale).catch((error: unknown) => error);
    await banLookup.reached;
    await f.security.reviewUncertainReportBan(
      f.guild,
      f.reference,
      f.moderator,
      'No current ban at review'
    );
    banLookup.resume();
    expect(await reconciling).toMatchObject({
      message: expect.stringContaining('ownership changed'),
    });
    await f.requests.complete(
      f.request.id,
      { observed_ban_result: { status: 'banned' } },
      f.reference.attemptToken
    );
    expect((await f.requests.findById(f.request.id))?.result).toMatchObject({
      observed_ban_result: { status: 'ban_reviewed_no_current_ban' },
    });
    expect(await f.cases.findById(f.event.id)).toMatchObject({
      quarantine_attempt_id: 'new-owner',
      status: 'pending',
    });
    expect(await f.members.findByServerAndUser('guild', 'target')).toMatchObject({
      verification_status: 'verified',
    });
    expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(0);
    expect(f.ban).toHaveBeenCalledTimes(1);
  });

  it('claims successful completion analytics only once across repository instances', async () => {
    const f = await fixture();
    await f.requests.complete(
      f.request.id,
      { observed_ban_result: { status: 'banned' } },
      getReportBanAttemptToken(f.request)
    );
    const second = new ModerationActionRequestRepository(getPrismaClient());
    const claims = await Promise.all(
      [f.requests, second].map((repo) =>
        repo.claimReportBanCompletionAnalytics(f.request.id, getReportBanAttemptToken(f.request)!)
      )
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
});
