import type { ReportAnalysisOutcome } from '@drasil/application';

type Review = Extract<ReportAnalysisOutcome, { kind: 'admin_review' }>;
type Confirmation = Extract<ReportAnalysisOutcome, { kind: 'confirm' }>;
type Candidate = Confirmation['candidate'];

export function userIdMatch(serverId: string) {
  return {
    candidateId: 'target',
    discordUserId: 'target',
    serverId,
    username: 'target',
    globalName: null,
    nickname: null,
    displayName: 'Target',
    avatarUrl: null,
    sourceRefs: [],
    matchedFields: ['userId' as const],
    subjectMatches: [{ subjectId: 'target', sourceRefs: [], matchedFields: ['userId' as const] }],
  };
}

export function adminReview(reason: Review['reason']): Review {
  return {
    kind: 'admin_review',
    reason,
    candidates: [],
    coverage: { kind: 'unavailable', reason: 'transport' },
    includedEvidenceIds: [],
    excludedEvidenceIds: [],
  };
}

export function confirmedAnalysis(
  candidate: Omit<Candidate, 'matchedFields' | 'sourceRefs' | 'subjectMatches'>,
  field: Candidate['matchedFields'][number] = 'username'
): Confirmation {
  return {
    kind: 'confirm',
    candidate: {
      ...candidate,
      matchedFields: [field],
      sourceRefs: [],
      subjectMatches: [{ subjectId: 'target', sourceRefs: [], matchedFields: [field] }],
    },
    coverage: { kind: 'not_required', reason: 'validated_anchor' },
    includedEvidenceIds: [],
    excludedEvidenceIds: [],
  };
}
