import { ReportIntakeAnalysisWorker } from '../../services/ReportIntakeAnalysisWorker';
import type { IReportIntakeAgentService } from '../../services/ReportIntakeAgentService';
import type { IConfigService } from '../../config/ConfigService';
import { readFileSync } from 'fs';
import { join } from 'path';
import { InMemoryReportIntakeRepository } from '../fakes/inMemoryRepositories';
import { userIdMatch } from '../fakes/reportIntakeAnalysis';
import { ReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import { ServerRepository } from '../../repositories/ServerRepository';
import { ReportIntakeStatus, ReportIntakeEvidenceKind } from '../../repositories/types';
import { getPrismaClient } from '../testDb';
import { fixture, now, due, outcome, matchedCandidate } from './reportIntakeProcessingTestHarness';

const describeIntegration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

describeIntegration('durable report intake processing', () => {
  it('keeps ordinary updates unconditional alongside concurrent processing metadata writes', async () => {
    const f = await fixture({ reporter_presentation: { nextDueAt: now.toISOString() } });
    const [updated, recorded] = await Promise.all([
      f.repository.update(f.intake.id, { summary: 'Updated summary' }),
      f.repository.recordEvidenceBatch(f.batch),
    ]);
    expect(updated).not.toBeNull();
    expect(recorded).toBe('recorded');
    const saved = (await f.repository.findById(f.intake.id))!;
    expect(saved.summary).toBe('Updated summary');
    expect(saved.evidence_revision).toBe(1);
    expect(saved.metadata).toMatchObject({ reporter_presentation: expect.any(Object) });
  });

  it('skips disabled earliest work without changing its budget or starving enabled work', async () => {
    const { prisma, repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch({ ...batch, observedAt: new Date(now.getTime() - 1000) });
    await new ServerRepository(prisma).updateSettings(intake.server_id, {
      report_intake_staged_enabled: false,
    });
    await new ServerRepository(prisma).getOrCreateServer('enabled-guild');
    await new ServerRepository(prisma).updateSettings('enabled-guild', {
      report_intake_staged_enabled: true,
    });
    const enabled = await repository.create({
      serverId: 'enabled-guild',
      reporterId: intake.reporter_id,
    });
    await repository.recordEvidenceBatch({ ...batch, intakeId: enabled.id });
    const disabledBefore = await repository.findById(intake.id);
    const claim = await repository.claimAnalysis(due, 30_000);
    expect(claim?.intake.id).toBe(enabled.id);
    expect(await repository.findById(intake.id)).toEqual(disabledBefore);
    await new ServerRepository(prisma).updateSettings('enabled-guild', {
      report_intake_staged_enabled: false,
    });
    expect(await repository.reserveModelAttempt(claim!, due)).toBe(false);
    expect(await repository.completeAnalysis(claim!, outcome, due)).toBe(false);
    expect((await repository.findById(enabled.id))?.analysis_revision).toBe(0);
  });

  it('allows only one concurrent worker to dispatch and commit a due revision', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    const config = {
      getServerConfig: jest
        .fn()
        .mockResolvedValue({ settings: { report_intake_staged_enabled: true } }),
    };
    const agent: jest.Mocked<IReportIntakeAgentService> = {
      analyze: jest.fn(),
      scheduleAnalysisForThreadMessage: jest.fn(),
      runAnalysisForThreadMessage: jest.fn(),
    };
    agent.analyze.mockImplementation(async ({ reserveModelAttempt }) => {
      expect(await reserveModelAttempt()).toBe(true);
      return outcome;
    });
    const first = new ReportIntakeAnalysisWorker(
      repository,
      config as unknown as IConfigService,
      agent
    );
    const second = new ReportIntakeAnalysisWorker(
      new ReportIntakeRepository(getPrismaClient()),
      config as unknown as IConfigService,
      agent
    );
    const counts = await Promise.all([first.processPending(), second.processPending()]);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(agent.analyze).toHaveBeenCalledTimes(1);
    expect(await repository.findById(intake.id)).toMatchObject({
      analysis_attempts: 1,
      analysis_revision: 1,
    });
  });

  it.each(['true', 1, {}, null])(
    'does not coerce staged selector %p into enabled',
    async (value) => {
      const { prisma, repository, intake, batch } = await fixture();
      await repository.recordEvidenceBatch(batch);
      await prisma.servers.update({
        where: { guild_id: intake.server_id },
        data: { settings: { report_intake_staged_enabled: value } },
      });
      const before = await repository.findById(intake.id);
      expect(await repository.claimAnalysis(due, 30_000)).toBeNull();
      expect(await repository.findById(intake.id)).toEqual(before);
    }
  );

  it('does not schedule an old row with no due time', async () => {
    const { repository, intake } = await fixture();
    expect(await repository.findById(intake.id)).toMatchObject({
      evidence_revision: 0,
      analysis_revision: 0,
      analysis_due_at: null,
    });
    expect(await repository.claimAnalysis(due, 10_000)).toBeNull();
  });

  it('uses configured scheduling in the production and in-memory repositories', async () => {
    const { repository, prisma, intake, batch } = await fixture();
    const serverRepository = new ServerRepository(prisma);
    await prisma.servers.update({
      where: { guild_id: intake.server_id },
      data: {
        settings: { report_intake_staged_enabled: true, report_intake_agent_debounce_ms: 5000 },
      },
    });
    const fake = new InMemoryReportIntakeRepository(serverRepository);
    const fakeIntake = await fake.create({
      serverId: intake.server_id,
      reporterId: intake.reporter_id,
    });
    await repository.recordEvidenceBatch(batch);
    await fake.recordEvidenceBatch({ ...batch, intakeId: fakeIntake.id });
    const configuredDue = new Date('2026-11-03T00:00:05.000Z');
    expect(await repository.findById(intake.id)).toMatchObject({ analysis_due_at: configuredDue });
    expect(await fake.findById(fakeIntake.id)).toMatchObject({ analysis_due_at: configuredDue });
  });

  it('allows only one claim for a revision', async () => {
    const { repository, batch } = await fixture();
    expect(await repository.recordEvidenceBatch(batch)).toBe('recorded');
    const claims = await Promise.all([
      repository.claimAnalysis(due, 10_000),
      repository.claimAnalysis(due, 10_000),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('rejects completion from an old revision', async () => {
    const { repository, batch } = await fixture();
    expect(await repository.recordEvidenceBatch(batch)).toBe('recorded');
    const claim = await repository.claimAnalysis(due, 10_000);
    await repository.recordEvidenceBatch({
      ...batch,
      sourceVersion: 2,
      sourceFingerprint: 'v2',
      editedAt: due,
      observedAt: due,
    });
    const staleCompletion = await repository.completeAnalysis(claim!, outcome, due);
    expect(staleCompletion).toBe(false);
    const oldCompletion = staleCompletion;
    expect(oldCompletion).toBe(false);
  });

  it('persists the deadline and two-request allowance across lease recovery', async () => {
    const { repository, intake, batch } = await fixture();
    expect(await repository.recordEvidenceBatch(batch)).toBe('recorded');
    const first = await repository.claimAnalysis(due, 1_000);
    expect(await repository.reserveModelAttempt(first!, due)).toBe(true);
    const recoveredAt = new Date(due.getTime() + 1_001);
    const second = await repository.claimAnalysis(recoveredAt, 10_000);
    expect(second).toMatchObject({ attempts: 1, deadline: new Date('2026-11-03T00:01:00.000Z') });
    expect(await repository.reserveModelAttempt(first!, recoveredAt)).toBe(false);
    expect(await repository.renewAnalysisLease(first!, recoveredAt, 10_000)).toBe(false);
    expect(await repository.reserveModelAttempt(second!, recoveredAt)).toBe(true);
    expect(await repository.reserveModelAttempt(second!, recoveredAt)).toBe(false);
    expect(await repository.findById(intake.id)).toMatchObject({ analysis_attempts: 2 });
  });

  it('does not clear evidence or malformed metadata', async () => {
    const { repository, intake, batch } = await fixture({
      analysis: { schemaVersion: 1, sources: 'broken' },
    });
    await repository.addEvidence({
      intakeId: intake.id,
      kind: ReportIntakeEvidenceKind.REPORTER_TEXT,
      content: 'original',
    });
    expect(repository.recordEvidenceBatch).toEqual(expect.any(Function));
    await expect(repository.recordEvidenceBatch(batch)).rejects.toThrow();
    expect(await repository.listEvidence(intake.id)).toEqual([
      expect.objectContaining({ content: 'original' }),
    ]);
    expect(await repository.findById(intake.id)).toMatchObject({
      metadata: { analysis: { sources: 'broken' } },
    });
  });

  it('preserves old rows and leaves them idle when the actual migration is applied', async () => {
    const prisma = getPrismaClient();
    await prisma.$transaction(async (transaction) => {
      await transaction.$executeRawUnsafe(
        'CREATE TEMP TABLE report_intakes (id text, status text, metadata jsonb) ON COMMIT DROP'
      );
      await transaction.$executeRawUnsafe(
        `INSERT INTO report_intakes VALUES ('old', 'collecting_evidence', '{"kept":true}')`
      );
      const migration = readFileSync(
        join(
          process.cwd(),
          'prisma/migrations/20261103000000_report_intake_processing/migration.sql'
        ),
        'utf8'
      );
      for (const statement of migration.split(';').filter((part) => part.trim()))
        await transaction.$executeRawUnsafe(statement);
      const rows = await transaction.$queryRaw<
        Array<Record<string, unknown>>
      >`SELECT * FROM report_intakes`;
      expect(rows).toEqual([
        expect.objectContaining({
          id: 'old',
          metadata: { kept: true },
          evidence_revision: 0,
          analysis_revision: 0,
          analysis_due_at: null,
          analysis_attempts: 0,
        }),
      ]);
    });
  });

  it('keeps tombstones authoritative over delayed upserts without deleting saved evidence', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    expect(
      await repository.recordEvidenceBatch({
        ...batch,
        sourceVersion: 2,
        sourceFingerprint: 'deleted',
        operation: 'delete',
        evidence: [],
      })
    ).toBe('recorded');
    expect(
      await repository.recordEvidenceBatch({
        ...batch,
        sourceVersion: 3,
        sourceFingerprint: 'late',
      })
    ).toBe('stale');
    expect(await repository.listEvidence(intake.id)).toHaveLength(1);
    expect(await repository.findById(intake.id)).toMatchObject({ evidence_revision: 2 });
  });

  it('caps batching delay and preserves start throttling when new evidence supersedes work', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    for (const seconds of [14, 28])
      await repository.recordEvidenceBatch({
        ...batch,
        sourceVersion: seconds,
        sourceFingerprint: String(seconds),
        observedAt: new Date(now.getTime() + seconds * 1000),
      });
    expect(await repository.findById(intake.id)).toMatchObject({
      analysis_due_at: new Date('2026-11-03T00:00:30.000Z'),
    });
    const claim = await repository.claimAnalysis(new Date('2026-11-03T00:00:30.000Z'), 20_000);
    expect(claim).not.toBeNull();
    await repository.reserveModelAttempt(claim!, new Date('2026-11-03T00:00:30.000Z'));
    await repository.recordEvidenceBatch({
      ...batch,
      sourceVersion: 40,
      sourceFingerprint: 'v40',
      observedAt: new Date('2026-11-03T00:00:40.000Z'),
    });
    expect(await repository.findById(intake.id)).toMatchObject({
      analysis_attempts: 0,
      analysis_deadline_at: null,
      analysis_started_at: new Date('2026-11-03T00:00:30.000Z'),
      analysis_due_at: new Date('2026-11-03T00:01:30.000Z'),
    });
  });

  it('does not reserve requests after the persisted deadline or a confirmed target', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    const claim = await repository.claimAnalysis(due, 120_000);
    expect(await repository.reserveModelAttempt(claim!, new Date('2026-11-03T00:01:00.000Z'))).toBe(
      false
    );
    await repository.update(intake.id, { confirmedTargetUserId: 'target' });
    expect(await repository.reserveModelAttempt(claim!, due)).toBe(false);
    expect(await repository.completeAnalysis(claim!, outcome, due)).toBe(false);
  });

  it('preserves current delivery and acknowledgement fields when completing analysis', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    const claim = await repository.claimAnalysis(due, 10_000);
    const current = await repository.findById(intake.id);
    const metadata = current!.metadata as Record<string, unknown>;
    await repository.update(intake.id, {
      metadata: {
        ...metadata,
        concurrentlyAdded: 'kept',
        analysis: {
          ...(metadata.analysis as Record<string, unknown>),
          handoff: {
            state: 'acknowledged',
            reason: 'rejected',
            messageId: 'delivered-message',
            channelId: 'queue-channel',
            attempts: 1,
            nextDueAt: null,
            receipt: 'sent',
            acknowledgedBy: 'moderator',
            acknowledgedAt: due.toISOString(),
            presentationLease: 'owned-by-presentation',
          },
        },
      },
    });
    expect(await repository.completeAnalysis(claim!, outcome, due)).toBe(true);
    expect(await repository.findById(intake.id)).toMatchObject({
      status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
      metadata: {
        concurrentlyAdded: 'kept',
        analysis: {
          handoff: {
            state: 'acknowledged',
            reason: 'rejected',
            messageId: 'delivered-message',
            acknowledgedBy: 'moderator',
            presentationLease: 'owned-by-presentation',
          },
        },
      },
    });
  });

  it.each([-1, 0, 1])(
    'accepts confirmation only before the persisted deadline, offset %i ms',
    async (offset) => {
      const { repository, intake, batch } = await fixture();
      await repository.recordEvidenceBatch(batch);
      const claim = (await repository.claimAnalysis(due, 120_000))!;
      const candidate = userIdMatch(intake.server_id);
      const completedAt = new Date(claim.deadline.getTime() + offset);
      expect(
        await repository.completeAnalysis(
          claim,
          { ...outcome, kind: 'confirm', candidate },
          completedAt
        )
      ).toBe(offset < 0);
      if (offset >= 0) {
        expect((await repository.findById(intake.id))?.analysis_revision).toBe(0);
        expect(
          await repository.completeAnalysis(
            claim,
            { ...outcome, reason: 'provider_failure' },
            completedAt
          )
        ).toBe(true);
        expect((await repository.findById(intake.id))?.status).toBe('needs_admin_confirmation');
      }
    }
  );

  it('claims confirmation timeout without spending provider budget', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    const claim = await repository.claimAnalysis(due, 10_000);
    const candidate = matchedCandidate();
    expect(
      await repository.completeAnalysis(claim!, { ...outcome, kind: 'confirm', candidate }, due)
    ).toBe(true);
    const timeoutAt = new Date('2026-11-03T00:10:15.000Z');
    expect(await repository.claimAnalysis(new Date(timeoutAt.getTime() - 1), 10_000)).toBeNull();
    const timeout = await repository.claimAnalysis(timeoutAt, 10_000);
    expect(timeout?.kind).toBe('confirmation_timeout');
    expect(await repository.findById(intake.id)).toMatchObject({
      analysis_deadline_at: new Date('2026-11-03T00:01:00.000Z'),
    });
    expect(await repository.reserveModelAttempt(timeout!, timeoutAt)).toBe(false);
    expect(await repository.completeAnalysis(timeout!, outcome, timeoutAt)).toBe(true);
    expect(await repository.findById(intake.id)).toMatchObject({
      analysis_due_at: null,
      metadata: {
        analysis: { outcome: { reason: 'confirmation_timeout' }, handoff: { state: 'pending' } },
      },
    });
  });

  it('keeps the in-memory repository processing behavior aligned', async () => {
    const { intake, batch } = await fixture();
    const fake = new InMemoryReportIntakeRepository(new ServerRepository(getPrismaClient()));
    const fakeIntake = await fake.create({
      serverId: intake.server_id,
      reporterId: intake.reporter_id,
    });
    const fakeBatch = { ...batch, intakeId: fakeIntake.id };
    expect(await fake.recordEvidenceBatch(fakeBatch)).toBe('recorded');
    expect(await fake.recordEvidenceBatch(fakeBatch)).toBe('duplicate');
    const claims = await Promise.all([
      fake.claimAnalysis(due, 10_000),
      fake.claimAnalysis(due, 10_000),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await fake.reserveModelAttempt(claims.find(Boolean)!, due)).toBe(true);
    expect(await fake.completeAnalysis(claims.find(Boolean)!, outcome, due)).toBe(true);
    expect(await fake.findById(fakeIntake.id)).toMatchObject({
      analysis_revision: 1,
      analysis_attempts: 1,
      status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
    });
  });

  it.each([
    { analysis: { schemaVersion: 1, sources: 'broken' }, unrelated: 'preserved' },
    ['malformed-root'],
  ])('quarantines malformed earliest-due metadata and claims valid work: %j', async (metadata) => {
    const { prisma, repository, intake } = await fixture();
    await repository.addEvidence({
      intakeId: intake.id,
      kind: ReportIntakeEvidenceKind.REPORTER_TEXT,
      content: 'original evidence',
    });
    const evidence = await repository.listEvidence(intake.id);
    await prisma.report_intakes.update({
      where: { id: intake.id },
      data: {
        metadata,
        evidence_revision: 1,
        analysis_due_at: now,
        analysis_started_at: now,
        analysis_deadline_at: new Date('2026-11-03T00:00:45.000Z'),
        analysis_attempts: 1,
      },
    });
    const valid = await fixture();
    await repository.recordEvidenceBatch(valid.batch);

    await expect(repository.claimAnalysis(due, 10_000)).resolves.toMatchObject({
      intake: { id: valid.intake.id },
    });
    const quarantined = await repository.findById(intake.id);
    expect(quarantined).toMatchObject({
      status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
      analysis_failure_code: 'invalid_metadata',
      analysis_deadline_at: new Date('2026-11-03T00:00:45.000Z'),
      analysis_attempts: 1,
      analysis_due_at: null,
      analysis_lease_token: null,
      analysis_lease_until: null,
      updated_at: due,
    });
    expect(quarantined?.metadata).toEqual(metadata);
    expect(await repository.listEvidence(intake.id)).toEqual(evidence);
    expect(await repository.claimAnalysis(due, 10_000)).toBeNull();
    expect(await repository.findById(intake.id)).toEqual(quarantined);
  });

  it('keeps malformed-row quarantine parity in the fake', async () => {
    const fake = new InMemoryReportIntakeRepository(new ServerRepository(getPrismaClient()));
    const { batch } = await fixture();
    const bad = await fake.create({
      serverId: 'guild-processing',
      reporterId: 'reporter-processing',
    });
    await fake.recordEvidenceBatch({
      ...batch,
      intakeId: bad.id,
      observedAt: new Date(now.getTime() - 1000),
    });
    const evidence = await fake.listEvidence(bad.id);
    const metadata = { analysis: { schemaVersion: 1, sources: 'broken' }, unrelated: true };
    await fake.update(bad.id, { metadata });
    const valid = await fake.create({
      serverId: 'guild-processing',
      reporterId: 'reporter-processing',
    });
    await fake.recordEvidenceBatch({ ...batch, intakeId: valid.id });

    await expect(fake.claimAnalysis(due, 10_000)).resolves.toMatchObject({
      intake: { id: valid.id },
    });
    expect(await fake.findById(bad.id)).toMatchObject({
      analysis_failure_code: 'invalid_metadata',
      analysis_due_at: null,
      metadata,
    });
    expect(await fake.listEvidence(bad.id)).toEqual(evidence);
  });

  it('bounds quarantine scanning and continues progress on the next claim', async () => {
    const fake = new InMemoryReportIntakeRepository(new ServerRepository(getPrismaClient()));
    const { batch } = await fixture();
    const badIds: string[] = [];
    for (let index = 0; index < 11; index++) {
      const bad = await fake.create({
        serverId: 'guild-processing',
        reporterId: 'reporter-processing',
      });
      badIds.push(bad.id);
      await fake.recordEvidenceBatch({
        ...batch,
        intakeId: bad.id,
        observedAt: new Date(now.getTime() - 1000),
      });
      await fake.update(bad.id, { metadata: { analysis: 'broken' } });
    }
    const valid = await fake.create({
      serverId: 'guild-processing',
      reporterId: 'reporter-processing',
    });
    await fake.recordEvidenceBatch({ ...batch, intakeId: valid.id });
    expect(await fake.claimAnalysis(due, 10_000)).toBeNull();
    const firstPass = await Promise.all(badIds.map((id) => fake.findById(id)));
    expect(
      firstPass.filter((intake) => intake?.analysis_failure_code === 'invalid_metadata')
    ).toHaveLength(10);
    await expect(fake.claimAnalysis(due, 10_000)).resolves.toMatchObject({
      intake: { id: valid.id },
    });
  });
});
