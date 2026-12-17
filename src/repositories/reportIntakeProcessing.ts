import {
  type ReporterPresentation,
  readReporterPresentation,
  reportRoot,
  reporterViewKey,
} from '../utils/reportIntakePresentationMetadata';
import {
  reportAnalysisMetadataSchema,
  projectReportIntakeState,
  reportAnalysisOutcomeSchema,
  reportSourceVersionSchema,
  reportHandoffSchema,
  type ReportAnalysisMetadata,
  type ReportAnalysisOutcome,
} from '@drasil/application';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import {
  ReportIntakeStatus,
  type ReportAnalysisClaim,
  type ReportPresentationClaim,
  type ReportPresentationResult,
  type ReportEvidenceBatch,
  type ReportIntake,
} from './types';
import { getReportIntakeSettings, type ReportIntakeSettings } from '../utils/reportIntakeSettings';

export const ANALYSIS_CLAIM_SCAN_LIMIT = 10;
export const ANALYSIS_DEADLINE_MS = 45_000;
export const CONFIRMATION_TIMEOUT_MS = 10 * 60_000;
const MAX_BATCH_DELAY_MS = 30_000;
const MAX_MODEL_ATTEMPTS = 2;
export const OPEN_ANALYSIS_STATUSES = [
  ReportIntakeStatus.COLLECTING_EVIDENCE,
  ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
  ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
];

export function processingMetadata(intake: ReportIntake): {
  metadata: Record<string, unknown>;
  analysis: ReportAnalysisMetadata;
} {
  const metadata = z.record(z.string(), z.unknown()).parse(intake.metadata ?? {});
  const analysis =
    metadata.analysis === undefined
      ? reportAnalysisMetadataSchema.parse({
          schemaVersion: 1,
          sources: {},
          outcome: null,
          coverage: null,
          requestReservations: [],
          handoff: { state: 'none' },
        })
      : reportAnalysisMetadataSchema.parse(metadata.analysis);
  return { metadata, analysis };
}

type ProcessingState = ReturnType<typeof processingMetadata>;
type EvidenceVersion = ReportAnalysisMetadata['sources'][string];
type EvidenceChange = {
  result: 'recorded' | 'duplicate' | 'stale' | 'closed';
  change?: Partial<ReportIntake>;
  appendEvidence?: boolean;
};

function sameEvidence(previous: EvidenceVersion, source: EvidenceVersion): boolean {
  return (
    previous.sourceVersion === source.sourceVersion &&
    previous.sourceFingerprint === source.sourceFingerprint &&
    previous.operation === source.operation &&
    previous.availability === source.availability
  );
}

function repeatedEvidence(
  input: ReportEvidenceBatch,
  source: EvidenceVersion,
  { metadata, analysis }: ProcessingState
): EvidenceChange {
  if (source.availability === 'unavailable') {
    analysis.sources = { ...analysis.sources, [input.sourceMessageId]: source };
    return {
      result: 'duplicate',
      change: {
        metadata: { ...metadata, analysis } as ReportIntake['metadata'],
        updated_at: input.observedAt,
      },
      appendEvidence: false,
    };
  }
  return { result: 'duplicate' };
}

function previousEvidenceChange(
  input: ReportEvidenceBatch,
  previous: EvidenceVersion,
  source: EvidenceVersion,
  state: ProcessingState
): EvidenceChange | null {
  if (previous.operation === 'delete')
    return { result: source.operation === 'delete' ? 'duplicate' : 'stale' };
  // Only a fetch begun from the latest failure observation may recover unavailable evidence.
  if (
    source.operation === 'upsert' &&
    source.availability === 'available' &&
    previous.availability === 'unavailable' &&
    (!input.recoveryToken || input.recoveryToken !== previous.availabilityFailureToken)
  )
    return { result: 'stale' };
  if (sameEvidence(previous, source)) return repeatedEvidence(input, source, state);
  if (
    source.operation === 'upsert' &&
    (previous.sourceVersion > source.sourceVersion ||
      (previous.sourceVersion === source.sourceVersion &&
        previous.sourceFingerprint !== source.sourceFingerprint))
  )
    return { result: 'stale' };
  // Discord message IDs cannot be recreated; an observed deletion outranks clock ordering.
  if (source.operation === 'delete') {
    source.sourceVersion = Math.max(previous.sourceVersion, source.sourceVersion);
    source.sourceAuthorId = previous.sourceAuthorId;
  }
  return null;
}

function scheduleAnalysis(
  intake: ReportIntake,
  input: ReportEvidenceBatch,
  settings: ReportIntakeSettings,
  { metadata, analysis }: ProcessingState,
  change: Partial<ReportIntake>
): void {
  const batchingStartedAt =
    typeof analysis.batchingStartedAt === 'string'
      ? new Date(analysis.batchingStartedAt).getTime()
      : input.observedAt.getTime();
  if (!Number.isFinite(batchingStartedAt)) throw new Error('Invalid batching start timestamp');
  const due = Math.max(
    Math.min(
      input.observedAt.getTime() + settings.debounceMs,
      batchingStartedAt + MAX_BATCH_DELAY_MS
    ),
    intake.analysis_started_at
      ? intake.analysis_started_at.getTime() + settings.minAnalysisIntervalMs
      : 0
  );
  analysis.batchingStartedAt = new Date(batchingStartedAt).toISOString();
  analysis.outcome = null;
  analysis.coverage = null;
  analysis.requestReservations = [];
  // Retire authorization immediately; Discord presentation is reconciled by the worker.
  delete metadata.last_confirmation_prompt_token;
  delete metadata.last_confirmation_prompt_message_id;
  delete metadata.confirmation_prompt_candidate_ids_by_token;
  change.metadata = { ...metadata, analysis } as ReportIntake['metadata'];
  Object.assign(change, {
    analysis_due_at: new Date(due),
    analysis_deadline_at: null,
    analysis_attempts: 0,
    analysis_lease_until: null,
    analysis_lease_token: null,
    status:
      intake.status === ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION
        ? ReportIntakeStatus.COLLECTING_EVIDENCE
        : intake.status,
  });
}

function evidenceClosed(intake: ReportIntake): boolean {
  return Boolean(
    (intake.closed_at && intake.status !== ReportIntakeStatus.SUBMITTED) ||
    intake.status === ReportIntakeStatus.CLOSED_BY_REPORTER ||
    intake.status === ReportIntakeStatus.EXPIRED
  );
}

export function evidenceBatchChange(
  intake: ReportIntake,
  input: ReportEvidenceBatch,
  settings: ReportIntakeSettings = getReportIntakeSettings()
): EvidenceChange {
  if (evidenceClosed(intake)) return { result: 'closed' };
  const state = processingMetadata(intake);
  const { metadata, analysis } = state;
  const source = reportSourceVersionSchema.parse({
    ...input,
    availabilityFailureToken: input.availability === 'unavailable' ? randomUUID() : null,
    observedAt: input.observedAt.toISOString(),
    editedAt: input.editedAt?.toISOString() ?? null,
  });
  const previous = Object.prototype.hasOwnProperty.call(analysis.sources, input.sourceMessageId)
    ? analysis.sources[input.sourceMessageId]
    : undefined;
  if (previous) {
    const existing = previousEvidenceChange(input, previous, source, state);
    if (existing) return existing;
  }
  analysis.sources = { ...analysis.sources, [input.sourceMessageId]: source };
  // An unseen deletion establishes ordering only, not eligible evidence or a new investigation.
  if (!previous && source.operation === 'delete')
    return {
      result: 'recorded',
      change: {
        metadata: { ...metadata, analysis } as ReportIntake['metadata'],
        updated_at: input.observedAt,
      },
      appendEvidence: false,
    };
  const change: Partial<ReportIntake> = {
    evidence_revision: intake.evidence_revision + 1,
    metadata: { ...metadata, analysis } as ReportIntake['metadata'],
    updated_at: input.observedAt,
  };
  if (canAnalyze(intake)) scheduleAnalysis(intake, input, settings, state, change);
  return {
    result: 'recorded',
    change,
    appendEvidence:
      source.availability === 'available' &&
      (!previous ||
        previous.sourceVersion !== source.sourceVersion ||
        previous.sourceFingerprint !== source.sourceFingerprint),
  };
}

export function canAnalyze(intake: ReportIntake): boolean {
  return (
    OPEN_ANALYSIS_STATUSES.includes(intake.status) &&
    intake.analysis_failure_code === null &&
    intake.closed_at === null &&
    intake.confirmed_target_user_id === null
  );
}

function analysisDue(
  intake: ReportIntake,
  now: Date
): intake is ReportIntake & { analysis_due_at: Date } {
  return !(
    !canAnalyze(intake) ||
    !intake.analysis_due_at ||
    intake.analysis_due_at > now ||
    (intake.analysis_lease_until && intake.analysis_lease_until > now)
  );
}

function analysisJobKind(
  intake: ReportIntake,
  analysis: ReportAnalysisMetadata
): ReportAnalysisClaim['kind'] {
  return intake.status === ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION &&
    intake.analysis_revision === intake.evidence_revision &&
    analysis.outcome?.kind === 'confirm'
    ? 'confirmation_timeout'
    : 'analyze';
}

export function analysisClaimChange(
  intake: ReportIntake,
  now: Date,
  leaseMs: number
): { claim: ReportAnalysisClaim | null; change: Partial<ReportIntake> } | null {
  if (!analysisDue(intake, now)) return null;
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error('Analysis lease must be positive');
  let parsed: ReturnType<typeof processingMetadata>;
  try {
    parsed = processingMetadata(intake);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    // Keep malformed metadata verbatim so operators can diagnose and explicitly repair it.
    return {
      claim: null,
      change: {
        analysis_failure_code: 'invalid_metadata',
        status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
        analysis_due_at: null,
        analysis_lease_token: null,
        analysis_lease_until: null,
        updated_at: now,
      },
    };
  }
  const { metadata, analysis } = parsed;
  const kind = analysisJobKind(intake, analysis);
  if (kind === 'analyze' && intake.evidence_revision <= intake.analysis_revision) return null;
  const leaseToken = randomUUID();
  const deadline =
    kind === 'confirmation_timeout'
      ? intake.analysis_due_at
      : (intake.analysis_deadline_at ?? new Date(now.getTime() + ANALYSIS_DEADLINE_MS));
  delete analysis.batchingStartedAt;
  const change: Partial<ReportIntake> = {
    analysis_lease_token: leaseToken,
    analysis_lease_until: new Date(now.getTime() + leaseMs),
    analysis_deadline_at: kind === 'analyze' ? deadline : intake.analysis_deadline_at,
    analysis_started_at:
      kind === 'analyze' && !intake.analysis_deadline_at ? now : intake.analysis_started_at,
    metadata: { ...metadata, analysis } as ReportIntake['metadata'],
    updated_at: now,
  };
  return {
    change,
    claim: {
      kind,
      intake: { ...intake, ...change },
      revision: intake.evidence_revision,
      leaseToken,
      deadline,
      attempts: intake.analysis_attempts,
    },
  };
}

export function ownsAnalysis(intake: ReportIntake, claim: ReportAnalysisClaim, now: Date): boolean {
  return (
    canAnalyze(intake) &&
    intake.evidence_revision === claim.revision &&
    intake.analysis_lease_token === claim.leaseToken &&
    !!intake.analysis_lease_until &&
    intake.analysis_lease_until > now
  );
}

export function reserveAnalysisChange(
  intake: ReportIntake,
  claim: ReportAnalysisClaim,
  now: Date
): Partial<ReportIntake> | null {
  if (
    !ownsAnalysis(intake, claim, now) ||
    claim.kind !== 'analyze' ||
    intake.analysis_attempts >= MAX_MODEL_ATTEMPTS ||
    !intake.analysis_deadline_at ||
    now >= intake.analysis_deadline_at
  )
    return null;
  const { metadata, analysis } = processingMetadata(intake);
  analysis.requestReservations.push({
    revision: claim.revision,
    leaseToken: claim.leaseToken,
    reservedAt: now.toISOString(),
  });
  return {
    analysis_attempts: intake.analysis_attempts + 1,
    metadata: { ...metadata, analysis } as ReportIntake['metadata'],
    updated_at: now,
  };
}

function confirmationExpired(
  outcome: ReportAnalysisOutcome,
  claim: ReportAnalysisClaim,
  intake: ReportIntake,
  now: Date
): boolean {
  return (
    outcome.kind === 'confirm' &&
    claim.kind === 'analyze' &&
    (!intake.analysis_deadline_at || now >= intake.analysis_deadline_at)
  );
}

export function completeAnalysisChange(
  intake: ReportIntake,
  claim: ReportAnalysisClaim,
  input: ReportAnalysisOutcome,
  now: Date
): Partial<ReportIntake> | null {
  if (!ownsAnalysis(intake, claim, now)) return null;
  let outcome = reportAnalysisOutcomeSchema.parse(input);
  if (confirmationExpired(outcome, claim, intake, now)) return null;

  const { metadata, analysis } = processingMetadata(intake);
  const alreadyHandedOff =
    intake.status === ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION ||
    analysis.handoff.state !== 'none';
  if (outcome.kind === 'confirm' && alreadyHandedOff) return null;
  if (claim.kind === 'confirmation_timeout')
    outcome = {
      kind: 'admin_review',
      reason: 'confirmation_timeout',
      candidates: analysis.outcome?.kind === 'confirm' ? [analysis.outcome.candidate] : [],
      coverage: outcome.coverage,
      includedEvidenceIds: outcome.includedEvidenceIds,
      excludedEvidenceIds: outcome.excludedEvidenceIds,
    };
  analysis.presentation = {
    revision: claim.revision,
    attempts: 0,
    nextDueAt: now.toISOString(),
    lease: null,
  };
  analysis.outcome = outcome;
  analysis.coverage = outcome.coverage;
  if (outcome.kind === 'admin_review' && analysis.handoff.state === 'none')
    analysis.handoff = {
      state: 'pending',
      reason: outcome.reason,
      attempts: 0,
      nextDueAt: now.toISOString(),
      receipt: 'pending',
    };
  return {
    analysis_revision: claim.revision,
    analysis_due_at:
      outcome.kind === 'confirm' ? new Date(now.getTime() + CONFIRMATION_TIMEOUT_MS) : null,
    analysis_lease_token: null,
    analysis_lease_until: null,
    status:
      outcome.kind === 'confirm'
        ? ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION
        : ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
    metadata: { ...metadata, analysis } as ReportIntake['metadata'],
    updated_at: now,
  };
}

export const PRESENTATION_LEASE_MS = 60_000;
export const PRESENTATION_RECONCILE_MS = 24 * 60 * 60_000;
const PRESENTATION_RETRY_MS = [30_000, 120_000, 600_000];

export function presentationMetadata(intake: ReportIntake): ReturnType<typeof processingMetadata> {
  try {
    return processingMetadata(intake);
  } catch (error) {
    if (!(error instanceof z.ZodError) || intake.analysis_failure_code !== 'invalid_metadata')
      throw error;
    const root = z.record(z.string(), z.unknown()).safeParse(intake.metadata);
    const original = root.success ? root.data : {};
    const priorAnalysis = z.record(z.string(), z.unknown()).safeParse(original.analysis);
    const priorHandoff = reportHandoffSchema.safeParse(
      priorAnalysis.success ? priorAnalysis.data.handoff : undefined
    );
    const analysis = reportAnalysisMetadataSchema.parse({
      schemaVersion: 1,
      sources: {},
      requestReservations: [],
      outcome: {
        kind: 'admin_review',
        reason: 'evidence_unavailable',
        candidates: [],
        coverage: { kind: 'unavailable', reason: 'invalid_metadata' },
        includedEvidenceIds: [],
        excludedEvidenceIds: [],
      },
      coverage: { kind: 'unavailable', reason: 'invalid_metadata' },
      handoff:
        priorHandoff.success && priorHandoff.data.state !== 'none'
          ? priorHandoff.data
          : {
              state: 'pending',
              reason: 'evidence_unavailable',
              attempts: 0,
              nextDueAt: (intake.updated_at ?? intake.created_at ?? new Date()).toISOString(),
              receipt: 'pending',
            },
    });
    return { metadata: { ...original, quarantined_metadata: intake.metadata, analysis }, analysis };
  }
}

export function canPresent(intake: ReportIntake): boolean {
  if (readReporterPresentation(intake)) return intake.status !== ReportIntakeStatus.EXPIRED;
  return (
    OPEN_ANALYSIS_STATUSES.includes(intake.status) &&
    !intake.closed_at &&
    (!intake.confirmed_target_user_id ||
      (intake.status === ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION &&
        Boolean(projectReportIntakeState(intake).submission)))
  );
}

function waitingForReporter(
  intake: ReportIntake,
  state: ReturnType<typeof projectReportIntakeState>,
  now: Date
): boolean {
  const { analysis } = presentationMetadata(intake);
  return (
    state.status === 'needs_reporter_confirmation' &&
    intake.analysis_revision === intake.evidence_revision &&
    analysis.outcome?.kind === 'confirm' &&
    Boolean(intake.analysis_due_at && intake.analysis_due_at > now)
  );
}

export function reporterActionRequiresRollout(intake: ReportIntake, now: Date): boolean {
  const state = projectReportIntakeState(intake);
  const metadata = reportRoot(intake);
  if (
    metadata.thread_closed_at ||
    metadata.observed_action_closed_at ||
    state.status === 'closed_by_reporter' ||
    (intake.closed_at && !['submitted', 'actioned'].includes(state.status)) ||
    state.status === 'submitted' ||
    state.submission?.state === 'accepted'
  )
    return false;
  if (state.submission)
    return state.submission.state === 'not_dispatched' && Boolean(state.submission.settledAt);
  return waitingForReporter(intake, state, now);
}

type PresentationChange = { claim: ReportPresentationClaim; change: Partial<ReportIntake> };

function claimReporter(
  intake: ReportIntake,
  now: Date,
  reporter: ReporterPresentation,
  { metadata, analysis }: ProcessingState,
  nextDueAt: string
): PresentationChange | null {
  if (
    new Date(nextDueAt) > now ||
    (analysis.presentation?.lease && new Date(analysis.presentation.lease.until) > now)
  )
    return null;
  const leaseToken = randomUUID();
  analysis.presentation = {
    revision: intake.evidence_revision,
    attempts:
      (reporter.attemptViewKey === reporterViewKey(intake)
        ? (analysis.presentation?.attempts ?? 0)
        : 0) + 1,
    nextDueAt: nextDueAt,
    lease: {
      token: leaseToken,
      until: new Date(now.getTime() + PRESENTATION_LEASE_MS).toISOString(),
    },
  };
  const change = {
    metadata: {
      ...metadata,
      analysis,
      reporter_presentation: { ...reporter, attemptViewKey: reporterViewKey(intake) },
    } as ReportIntake['metadata'],
    updated_at: now,
  };
  return {
    claim: { intake: { ...intake, ...change }, revision: intake.evidence_revision, leaseToken },
    change,
  };
}

function canClaimReview(
  intake: ReportIntake,
  analysis: ReportAnalysisMetadata,
  allowReporter: boolean
): boolean {
  if (
    !allowReporter &&
    (intake.status !== ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION ||
      intake.closed_at ||
      analysis.outcome?.kind !== 'admin_review' ||
      analysis.handoff.state === 'none')
  )
    return false;
  if (
    !analysis.outcome ||
    analysis.handoff.state === 'resolved' ||
    (intake.analysis_revision !== intake.evidence_revision &&
      intake.analysis_failure_code !== 'invalid_metadata' &&
      !projectReportIntakeState(intake).submission)
  )
    return false;
  return true;
}

function reviewReady(intake: ReportIntake, analysis: ReportAnalysisMetadata, now: Date): boolean {
  const previous = analysis.presentation;
  return !(
    previous?.revision === intake.evidence_revision &&
    (!previous.nextDueAt ||
      new Date(previous.nextDueAt) > now ||
      (previous.lease && new Date(previous.lease.until) > now))
  );
}

export function presentationClaimChange(
  intake: ReportIntake,
  now: Date,
  allowReporter = true
): PresentationChange | null {
  if (!canPresent(intake)) return null;
  const reporter = readReporterPresentation(intake);
  const state = presentationMetadata(intake);
  const { metadata, analysis } = state;
  if (allowReporter && reporter && !reporter.threadMissing && reporter.nextDueAt) {
    return claimReporter(intake, now, reporter, state, reporter.nextDueAt);
  }
  if (!canClaimReview(intake, analysis, allowReporter) || !reviewReady(intake, analysis, now))
    return null;
  const previous = analysis.presentation;
  const leaseToken = randomUUID();
  analysis.presentation = {
    revision: intake.evidence_revision,
    attempts: (previous?.revision === intake.evidence_revision ? previous.attempts : 0) + 1,
    nextDueAt: now.toISOString(),
    lease: {
      token: leaseToken,
      until: new Date(now.getTime() + PRESENTATION_LEASE_MS).toISOString(),
    },
  };
  const change = {
    metadata: { ...metadata, analysis } as ReportIntake['metadata'],
    updated_at: now,
  };
  return {
    claim: {
      intake: { ...intake, ...change },
      revision: intake.evidence_revision,
      leaseToken,
      ...(!allowReporter ? { reporterPaused: true as const } : {}),
    },
    change,
  };
}

export function ownsPresentation(
  intake: ReportIntake,
  claim: ReportPresentationClaim,
  now: Date
): boolean {
  if (!canPresent(intake) || intake.evidence_revision !== claim.revision) return false;
  const { analysis } = presentationMetadata(intake);
  return (
    (readReporterPresentation(intake)
      ? reporterViewKey(intake) === reporterViewKey(claim.intake)
      : analysis.handoff.state !== 'resolved') &&
    analysis.presentation?.lease?.token === claim.leaseToken &&
    new Date(analysis.presentation.lease.until) > now
  );
}

function presented(
  result: ReportPresentationResult,
  claim: ReportPresentationClaim,
  analysis: ReportAnalysisMetadata,
  reporter: ReporterPresentation | null
): boolean {
  return (
    result.kind === 'published' ||
    (result.kind === 'delivered' &&
      (claim.reporterPaused ||
        result.receipt === 'sent' ||
        (analysis.handoff.state !== 'none' && analysis.handoff.receipt === 'sent') ||
        reporter?.threadMissing === true))
  );
}

function nextPresentation(
  intake: ReportIntake,
  result: ReportPresentationResult,
  success: boolean,
  analysis: ReportAnalysisMetadata,
  attempts: number,
  now: Date
): string | null {
  if (result.kind === 'published') {
    if (
      intake.status === ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION &&
      analysis.outcome?.kind === 'admin_review' &&
      analysis.handoff.state === 'pending'
    )
      return now.toISOString();
    if (
      intake.status !== ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION ||
      !['delivered', 'acknowledged'].includes(analysis.handoff.state)
    )
      return null;
  }
  return new Date(
    now.getTime() +
      (success
        ? PRESENTATION_RECONCILE_MS
        : (PRESENTATION_RETRY_MS[attempts - 1] ?? PRESENTATION_RECONCILE_MS))
  ).toISOString();
}

function finishHandoff(
  { metadata, analysis }: ProcessingState,
  claim: ReportPresentationClaim,
  result: ReportPresentationResult,
  reporter: ReporterPresentation | null,
  attempts: number,
  nextDueAt: string | null,
  now: Date
): void {
  if (analysis.handoff.state !== 'none') {
    const handoff = analysis.handoff;
    if (result.kind === 'delivered') {
      metadata.admin_review_prompt_revision = claim.revision;
      metadata.admin_review_prompt_message_id = result.messageId;
      analysis.handoff = reportHandoffSchema.parse({
        ...handoff,
        state: handoff.state === 'pending' ? 'delivered' : handoff.state,
        channelId: result.channelId,
        messageId: result.messageId,
        receipt: handoff.receipt === 'sent' ? 'sent' : result.receipt,
        attempts,
        nextDueAt,
      });
    } else
      analysis.handoff = {
        ...handoff,
        ...(reporter && result.kind === 'published' && handoff.state !== 'pending'
          ? { receipt: 'sent' as const }
          : {}),
        attempts,
        nextDueAt: nextDueAt ?? now.toISOString(),
      };
  }
}

export function completePresentationChange(
  intake: ReportIntake,
  claim: ReportPresentationClaim,
  result: ReportPresentationResult,
  now: Date
): Partial<ReportIntake> | null {
  if (!ownsPresentation(intake, claim, now)) return null;
  const state = presentationMetadata(intake);
  const { metadata, analysis } = state;
  const attempts = analysis.presentation?.attempts ?? 1;
  const reporter = readReporterPresentation(intake);
  const success = presented(result, claim, analysis, reporter);
  const nextDueAt = nextPresentation(intake, result, success, analysis, attempts, now);
  if (reporter)
    metadata.reporter_presentation = {
      ...reporter,
      nextDueAt: claim.reporterPaused
        ? reporter.nextDueAt
        : reporter.threadMissing || result.kind === 'published' || reporter.nextDueAt === null
          ? null
          : nextDueAt,
    };
  analysis.presentation = {
    revision: claim.revision,
    attempts: success && reporter ? 0 : attempts,
    nextDueAt,
    lease: null,
    lastFailure: success ? null : 'delivery_unavailable',
  };
  finishHandoff(state, claim, result, reporter, attempts, nextDueAt, now);
  return { metadata: { ...metadata, analysis } as ReportIntake['metadata'], updated_at: now };
}
