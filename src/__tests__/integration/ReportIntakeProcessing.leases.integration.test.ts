import { ModerationQueueRepository } from '../../repositories/ModerationQueueRepository';
import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import { ReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import { ReportIntakeStatus, ModerationQueueItemType } from '../../repositories/types';
import { fixture, outcome, due } from './reportIntakeProcessingTestHarness';

const describeIntegration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

describeIntegration('durable report intake processing', () => {
  it.each([
    'corrupt',
    ['corrupt'],
    { analysis: { presentation: { nextDueAt: null } } },
    { analysis: { handoff: { state: 'resolved' } } },
    {
      analysis: {
        presentation: {
          nextDueAt: '2999-01-01T00:00:00.000Z',
          lease: { until: '2999-01-01T00:00:00.000Z' },
        },
      },
    },
    {
      unrelated: 'retained',
      analysis: { broken: true },
      confirmation_prompt_message_ids: ['old-prompt'],
    },
  ])(
    'preserves quarantined raw metadata through repeated presentation failures: %p',
    async (raw) => {
      const { prisma, repository, intake } = await fixture();
      const at = new Date();
      await prisma.report_intakes.update({
        where: { id: intake.id },
        data: {
          metadata: raw,
          status: 'needs_admin_confirmation',
          analysis_failure_code: 'invalid_metadata',
          evidence_revision: 3,
          analysis_revision: 1,
          analysis_attempts: 2,
          analysis_deadline_at: at,
        },
      });
      const first = (await repository.claimPendingPresentation(at))!;
      expect(first).not.toBeNull();
      expect(first.intake.metadata).toMatchObject({
        quarantined_metadata: raw,
        analysis: {
          outcome: {
            reason: 'evidence_unavailable',
            coverage: { kind: 'unavailable', reason: 'invalid_metadata' },
          },
        },
      });
      expect(await repository.completePresentation(first, { kind: 'failed' })).toBe(true);
      const second = (await repository.claimPendingPresentation(new Date(at.getTime() + 31_000)))!;
      expect(second.intake.metadata).toMatchObject({ quarantined_metadata: raw });
      expect(second.intake).toMatchObject({
        analysis_failure_code: 'invalid_metadata',
        analysis_attempts: 2,
        evidence_revision: 3,
        analysis_revision: 1,
        analysis_deadline_at: at,
        analysis_due_at: null,
      });
      expect(await repository.claimAnalysis(new Date(at.getTime() + 31_000), 30_000)).toBeNull();
    }
  );

  it('advances beyond future and resolved quarantine envelopes without trusting malformed eligibility', async () => {
    const { prisma, repository, intake } = await fixture();
    const at = new Date();
    const { analysis } = processingMetadata(intake);
    analysis.outcome = outcome;
    analysis.handoff = {
      state: 'pending',
      reason: 'no_match',
      receipt: 'pending',
      attempts: 1,
      nextDueAt: '2999-01-01T00:00:00.000Z',
    };
    analysis.presentation = {
      revision: 0,
      attempts: 1,
      nextDueAt: '2999-01-01T00:00:00.000Z',
      lease: null,
    };
    for (let index = 0; index < 12; index++) {
      const saved =
        index % 2
          ? {
              ...analysis,
              handoff: {
                ...analysis.handoff,
                state: 'resolved',
                resolvedBy: 'staff',
                resolvedAt: at.toISOString(),
              },
            }
          : analysis;
      await prisma.report_intakes.create({
        data: {
          id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          server_id: intake.server_id,
          reporter_id: intake.reporter_id,
          status: 'needs_admin_confirmation',
          analysis_failure_code: 'invalid_metadata',
          metadata: JSON.parse(
            JSON.stringify({ quarantined_metadata: ['original'], analysis: saved })
          ),
        },
      });
    }
    const malformed = await prisma.report_intakes.create({
      data: {
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        server_id: intake.server_id,
        reporter_id: intake.reporter_id,
        status: 'needs_admin_confirmation',
        analysis_failure_code: 'invalid_metadata',
        metadata: { analysis: { handoff: { state: 'resolved' } } },
      },
    });
    expect(await repository.claimPendingPresentation(at)).toBeNull();
    const claim = (await repository.claimPendingPresentation(at))!;
    expect(claim.intake.id).toBe(malformed.id);
    expect(claim.intake.metadata).toMatchObject({ quarantined_metadata: malformed.metadata });
    const future = (await repository.findById('00000000-0000-4000-8000-000000000000'))!;
    expect(processingMetadata(future).analysis.presentation?.nextDueAt).toBe(
      '2999-01-01T00:00:00.000Z'
    );
    expect(processingMetadata(future).analysis.presentation?.attempts).toBe(1);
    const restarted = new ReportIntakeRepository(prisma);
    expect(await restarted.claimPendingPresentation(at)).toBeNull();
    expect(await restarted.claimPendingPresentation(at)).toBeNull();
  });

  it('rechecks quarantined presentation eligibility under concurrent claims', async () => {
    const { prisma, repository, intake } = await fixture();
    const raw = { analysis: { presentation: { nextDueAt: null } } };
    await prisma.report_intakes.update({
      where: { id: intake.id },
      data: {
        status: 'needs_admin_confirmation',
        analysis_failure_code: 'invalid_metadata',
        metadata: raw,
      },
    });
    const at = new Date();
    const claims = await Promise.all([
      repository.claimPendingPresentation(at, intake.id),
      new ReportIntakeRepository(prisma).claimPendingPresentation(at, intake.id),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const claim = claims.find((value) => value !== null)!;
    await repository.update(intake.id, {
      status: ReportIntakeStatus.CLOSED_BY_REPORTER,
      closedAt: new Date(),
    });
    expect(
      await repository.completePresentation(claim, {
        kind: 'delivered',
        channelId: 'queue',
        messageId: 'late',
        receipt: 'sent',
      })
    ).toBe(false);
    expect((await repository.findById(intake.id))?.metadata).toMatchObject({
      quarantined_metadata: raw,
    });
  });

  it('fences a queue receipt against a replaced presentation lease under the report lock', async () => {
    const { prisma, repository, intake, batch } = await fixture();
    const at = new Date();
    await repository.recordEvidenceBatch({ ...batch, observedAt: new Date(at.getTime() - 15_000) });
    const analysis = (await repository.claimAnalysis(at, 30_000))!;
    await repository.completeAnalysis(analysis, outcome, at);
    const oldClaim = (await repository.claimPendingPresentation(at))!;
    const queue = new ModerationQueueRepository(prisma);
    const item = await queue.upsert({
      serverId: intake.server_id,
      userId: intake.reporter_id,
      reportIntakeId: intake.id,
      sourceThreadId: 'thread',
      itemType: ModerationQueueItemType.REPORT_THREAD_ATTENTION,
    });
    let locked!: () => void;
    const lockReady = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const mayCommit = new Promise<void>((resolve) => {
      release = resolve;
    });
    const replacement = prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM report_intakes WHERE id=${intake.id}::uuid FOR UPDATE`;
      const { metadata, analysis: saved } = processingMetadata(oldClaim.intake);
      saved.presentation!.lease!.token = 'replacement-lease';
      await transaction.report_intakes.update({
        where: { id: intake.id },
        data: { metadata: JSON.parse(JSON.stringify({ ...metadata, analysis: saved })) },
      });
      await transaction.moderation_queue_items.update({
        where: { id: item.id },
        data: { queue_channel_id: 'queue', queue_message_id: 'replacement' },
      });
      locked();
      await mayCommit;
    });
    await lockReady;
    const lateWrite = queue.updateDiscordMessage(item.id, 'queue', 'old-send', oldClaim);
    release();
    await replacement;
    expect(await lateWrite).toBeNull();
    expect((await queue.findById(item.id))?.queue_message_id).toBe('replacement');
    expect(await queue.updateDiscordMessage(item.id, 'queue', 'ordinary-update')).toMatchObject({
      queue_message_id: 'ordinary-update',
    });
  });

  it.each(['resolution', 'replacement revision'])(
    'rejects delayed identity metadata and send reservations after %s wins the report lock',
    async (winner) => {
      const { prisma, repository, intake, batch } = await fixture();
      const at = new Date();
      await prisma.report_intakes.update({
        where: { id: intake.id },
        data: { thread_id: 'thread' },
      });
      await repository.recordEvidenceBatch({
        ...batch,
        observedAt: new Date(at.getTime() - 15_000),
      });
      await repository.completeAnalysis((await repository.claimAnalysis(at, 30_000))!, outcome, at);
      const claim = (await repository.claimPendingPresentation(at))!;
      const queue = new ModerationQueueRepository(prisma);
      const data = {
        serverId: intake.server_id,
        userId: intake.reporter_id,
        reportIntakeId: intake.id,
        sourceThreadId: 'thread',
        itemType: ModerationQueueItemType.REPORT_THREAD_ATTENTION,
        metadata: { identity_review: { revision: claim.revision, send_reserved: true } },
      };
      await queue.upsert(data);
      let locked!: () => void;
      const ready = new Promise<void>((resolve) => {
        locked = resolve;
      });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const winning = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM report_intakes WHERE id=${intake.id}::uuid FOR UPDATE`;
        await tx.report_intakes.update({
          where: { id: intake.id },
          data:
            winner === 'resolution'
              ? { status: 'closed_by_reporter', closed_at: at }
              : { evidence_revision: { increment: 1 } },
        });
        await tx.moderation_queue_items.deleteMany({ where: { report_intake_id: intake.id } });
        locked();
        await held;
      });
      await ready;
      const late = queue.upsertIdentityReview(data, claim);
      release();
      await winning;
      expect(await late).toBeNull();
      expect(await queue.listByReportIntake(intake.id)).toEqual([]);
    }
  );

  it('grants one presentation lease and retains delivery proof across repository restart', async () => {
    const { prisma, repository, intake, batch } = await fixture();
    const at = new Date();
    await repository.recordEvidenceBatch({ ...batch, observedAt: new Date(at.getTime() - 15_000) });
    const analysis = (await repository.claimAnalysis(at, 30_000))!;
    expect(await repository.completeAnalysis(analysis, outcome, at)).toBe(true);
    const claims = await Promise.all([
      repository.claimPendingPresentation(at),
      repository.claimPendingPresentation(at),
    ]);
    const claim = claims.find((value) => value !== null)!;
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(
      await repository.completePresentation(claim, {
        kind: 'delivered',
        channelId: 'queue',
        messageId: 'review',
        receipt: 'sent',
      })
    ).toBe(true);
    const restarted = new ReportIntakeRepository(prisma);
    expect(await restarted.claimPendingPresentation(new Date(), intake.id)).toBeNull();
    const saved = (await restarted.findById(intake.id))!;
    expect(processingMetadata(saved).analysis.handoff).toMatchObject({
      state: 'delivered',
      channelId: 'queue',
      messageId: 'review',
      receipt: 'sent',
      reason: 'no_match',
    });
    expect(saved.analysis_attempts).toBe(0);
    expect(await restarted.claimAnalysis(new Date(), 30_000)).toBeNull();
  });

  it('leases presentation separately and rejects a stale completion', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    const analysis = (await repository.claimAnalysis(due, 30_000))!;
    await repository.completeAnalysis(analysis, outcome, due);
    const claim = (await repository.claimPendingPresentation(due))!;
    expect(claim.intake.id).toBe(intake.id);
    expect(await repository.claimPendingPresentation(due)).toBeNull();
    await repository.recordEvidenceBatch({
      ...batch,
      sourceVersion: 2,
      sourceFingerprint: 'v2',
      observedAt: due,
    });
    expect(
      await repository.completePresentation(claim, {
        kind: 'delivered',
        channelId: 'queue',
        messageId: 'review',
        receipt: 'sent',
      })
    ).toBe(false);
    expect((await repository.findById(intake.id))?.analysis_attempts).toBe(0);
  });
});
