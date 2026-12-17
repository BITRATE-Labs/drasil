import type {
  ReportAnalysisMetadata,
  ReportAnalysisOutcome,
  ReportHandoffReason,
} from '@drasil/application';
import { ReportIntakeStatus, type ReportIntake } from '../repositories/types';

export function reviewCandidate(
  outcome: Extract<ReportAnalysisOutcome, { kind: 'confirm' }>,
  reason: ReportHandoffReason
): ReportAnalysisOutcome {
  return {
    kind: 'admin_review',
    reason,
    candidates: [outcome.candidate],
    coverage: outcome.coverage,
    includedEvidenceIds: outcome.includedEvidenceIds,
    excludedEvidenceIds: outcome.excludedEvidenceIds,
  };
}

// A later analysis cannot turn an existing moderator handoff back into reporter confirmation.
export function retainModeratorReview(
  intake: ReportIntake,
  analysis: ReportAnalysisMetadata,
  outcome: ReportAnalysisOutcome
): ReportAnalysisOutcome {
  if (outcome.kind !== 'confirm') return outcome;
  if (analysis.handoff.state !== 'none') return reviewCandidate(outcome, analysis.handoff.reason);
  if (intake.status === ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION)
    return reviewCandidate(outcome, 'ambiguous');
  return outcome;
}
