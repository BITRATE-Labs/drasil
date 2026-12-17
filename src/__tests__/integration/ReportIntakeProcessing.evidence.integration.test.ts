import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import { ReportIntakeStatus } from '../../repositories/types';
import { fixture, due, outcome, matchedCandidate } from './reportIntakeProcessingTestHarness';

const describeIntegration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

async function unavailableAfterFirstObservation() {
  const { repository, intake, batch } = await fixture();
  await repository.recordEvidenceBatch(batch);
  await repository.recordEvidenceBatch({
    ...batch,
    availability: 'unavailable',
    evidence: [],
    observedAt: due,
  });
  return { repository, intake, batch };
}

describeIntegration('durable report intake processing', () => {
  it('records a batch atomically and deduplicates its revision', async () => {
    const { repository, intake, batch } = await fixture();
    expect(await repository.recordEvidenceBatch(batch)).toBe('recorded');
    const initial = await repository.findById(intake.id);
    const initialRevision = initial?.evidence_revision;
    expect(await repository.recordEvidenceBatch(batch)).toBe('duplicate');
    const duplicateRevision = (await repository.findById(intake.id))?.evidence_revision;
    expect(duplicateRevision).toBe(initialRevision);
    expect(initial).toMatchObject({
      evidence_revision: 1,
      analysis_due_at: due,
      metadata: { unrelated: 'kept' },
    });
    expect(await repository.listEvidence(intake.id)).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({ retained: true, sourceVersion: 1 }),
      }),
    ]);
  });

  it('atomically rejects cached recovery after a newer unavailable observation', async () => {
    const { repository, intake, batch } = await unavailableAfterFirstObservation();
    const unavailable = await repository.findById(intake.id);
    expect(await repository.recordEvidenceBatch(batch)).toBe('stale');
    expect(await repository.findById(intake.id)).toEqual(unavailable);
  });

  it('recovers source availability without changing semantic version or duplicating history', async () => {
    const { repository, intake, batch } = await unavailableAfterFirstObservation();
    expect(await repository.findById(intake.id)).toMatchObject({
      evidence_revision: 2,
      metadata: {
        analysis: { sources: { message: { availability: 'unavailable', sourceVersion: 1 } } },
      },
    });
    const unavailable = (await repository.findById(intake.id))!;
    const recoveryToken =
      processingMetadata(unavailable).analysis.sources.message.availabilityFailureToken!;
    await repository.recordEvidenceBatch({ ...batch, recoveryToken });
    expect(await repository.listEvidence(intake.id)).toHaveLength(1);
    expect(await repository.findById(intake.id)).toMatchObject({
      evidence_revision: 3,
      metadata: {
        analysis: { sources: { message: { availability: 'available', sourceVersion: 1 } } },
      },
    });
  });

  it('invalidates an older recovery token on repeated failures without resetting investigation state', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    const failed = {
      ...batch,
      availability: 'unavailable' as const,
      evidence: [],
      observedAt: due,
    };
    await repository.recordEvidenceBatch(failed);
    const first = (await repository.findById(intake.id))!;
    const oldToken = processingMetadata(first).analysis.sources.message.availabilityFailureToken!;
    const claimAt = first.analysis_due_at!;
    const claim = (await repository.claimAnalysis(claimAt, 10_000))!;
    await repository.reserveModelAttempt(claim, claimAt);
    const beforeRepeat = (await repository.findById(intake.id))!;
    expect(await repository.recordEvidenceBatch(failed)).toBe('duplicate');
    const afterRepeat = (await repository.findById(intake.id))!;
    const currentToken =
      processingMetadata(afterRepeat).analysis.sources.message.availabilityFailureToken!;
    expect(currentToken).not.toBe(oldToken);
    expect(afterRepeat).toMatchObject({
      evidence_revision: beforeRepeat.evidence_revision,
      analysis_attempts: 1,
      analysis_due_at: beforeRepeat.analysis_due_at,
      analysis_deadline_at: beforeRepeat.analysis_deadline_at,
      analysis_lease_token: beforeRepeat.analysis_lease_token,
    });
    expect(await repository.recordEvidenceBatch({ ...batch, recoveryToken: oldToken })).toBe(
      'stale'
    );
    expect(await repository.findById(intake.id)).toEqual(afterRepeat);
    expect(await repository.recordEvidenceBatch({ ...batch, recoveryToken: currentToken })).toBe(
      'recorded'
    );
    expect(await repository.listEvidence(intake.id)).toHaveLength(1);
  });

  it('keeps an unknown deletion out of investigation revisions, budgets and prompts', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    const claim = (await repository.claimAnalysis(due, 10_000))!;
    await repository.reserveModelAttempt(claim, due);
    const before = (await repository.findById(intake.id))!;
    await repository.recordEvidenceBatch({
      ...batch,
      sourceMessageId: 'unseen',
      sourceAuthorId: null,
      operation: 'delete',
      evidence: [],
      observedAt: due,
    });
    expect(await repository.findById(intake.id)).toMatchObject({
      evidence_revision: before.evidence_revision,
      analysis_attempts: 1,
      analysis_lease_token: before.analysis_lease_token,
      analysis_deadline_at: before.analysis_deadline_at,
      analysis_due_at: before.analysis_due_at,
      metadata: {
        analysis: { sources: { unseen: { operation: 'delete', sourceAuthorId: null } } },
      },
    });
    expect(await repository.recordEvidenceBatch({ ...batch, sourceMessageId: 'unseen' })).toBe(
      'stale'
    );
    expect(await repository.listEvidence(intake.id)).toHaveLength(1);
  });

  it('retains the persisted author when a delete was observed before the first commit', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    await repository.recordEvidenceBatch({
      ...batch,
      sourceAuthorId: null,
      sourceVersion: 0,
      operation: 'delete',
      evidence: [],
    });
    expect(await repository.findById(intake.id)).toMatchObject({
      metadata: {
        analysis: {
          sources: {
            message: {
              sourceAuthorId: 'reporter-processing',
              sourceVersion: 1,
              operation: 'delete',
            },
          },
        },
      },
    });
  });

  it('retains post-submission evidence without rescheduling or retargeting', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.update(intake.id, {
      status: ReportIntakeStatus.SUBMITTED,
      confirmedTargetUserId: 'target',
    });
    expect(await repository.recordEvidenceBatch(batch)).toBe('recorded');
    expect(await repository.findById(intake.id)).toMatchObject({
      status: ReportIntakeStatus.SUBMITTED,
      confirmed_target_user_id: 'target',
      evidence_revision: 1,
      analysis_due_at: null,
    });
    await repository.update(intake.id, {
      closedAt: due,
      status: ReportIntakeStatus.CLOSED_BY_REPORTER,
    });
    expect(
      await repository.recordEvidenceBatch({ ...batch, sourceVersion: 2, sourceFingerprint: 'v2' })
    ).toBe('closed');
  });

  it('rejects confirmation after handoff and preserves the original handoff reason through edits', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch(batch);
    let claim = await repository.claimAnalysis(due, 10_000);
    expect(await repository.completeAnalysis(claim!, { ...outcome, reason: 'rejected' }, due)).toBe(
      true
    );
    const current = await repository.findById(intake.id);
    const metadata = current!.metadata as Record<string, unknown>;
    await repository.update(intake.id, {
      metadata: {
        ...metadata,
        analysis: {
          ...(metadata.analysis as Record<string, unknown>),
          handoff: {
            state: 'acknowledged',
            reason: 'rejected',
            messageId: 'message',
            channelId: 'queue',
            attempts: 1,
            nextDueAt: null,
            receipt: 'sent',
            acknowledgedBy: 'moderator',
            acknowledgedAt: due.toISOString(),
          },
        },
      },
    });
    const editedAt = new Date('2026-11-03T00:00:20.000Z');
    await repository.recordEvidenceBatch({
      ...batch,
      sourceVersion: 2,
      sourceFingerprint: 'edited',
      observedAt: editedAt,
    });
    const secondDue = new Date('2026-11-03T00:01:15.000Z');
    claim = await repository.claimAnalysis(secondDue, 10_000);
    const candidate = matchedCandidate();
    expect(
      await repository.completeAnalysis(
        claim!,
        { ...outcome, kind: 'confirm', candidate },
        secondDue
      )
    ).toBe(false);
    expect(await repository.findById(intake.id)).toMatchObject({
      status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
      metadata: {
        analysis: {
          handoff: {
            state: 'acknowledged',
            reason: 'rejected',
            acknowledgedBy: 'moderator',
            messageId: 'message',
          },
        },
      },
    });
  });

  it('tombstones an authorized deletion despite clock ordering and ignores repeated deletes', async () => {
    const { repository, intake, batch } = await fixture();
    await repository.recordEvidenceBatch({ ...batch, sourceVersion: 10 });
    expect(
      await repository.recordEvidenceBatch({
        ...batch,
        operation: 'delete',
        sourceVersion: 2,
        sourceFingerprint: 'deleted',
        evidence: [],
      })
    ).toBe('recorded');
    expect(
      await repository.recordEvidenceBatch({
        ...batch,
        operation: 'delete',
        sourceVersion: 20,
        sourceFingerprint: 'delete-replay',
        evidence: [],
      })
    ).toBe('duplicate');
    expect(
      await repository.recordEvidenceBatch({
        ...batch,
        sourceVersion: 30,
        sourceFingerprint: 'late-upsert',
      })
    ).toBe('stale');
    expect(await repository.findById(intake.id)).toMatchObject({
      evidence_revision: 2,
      metadata: { analysis: { sources: { message: { operation: 'delete', sourceVersion: 10 } } } },
    });
  });
});
