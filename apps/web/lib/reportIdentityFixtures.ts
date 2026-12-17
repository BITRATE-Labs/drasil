export function acknowledgedReviewMetadata({
  discordUserId,
  serverId,
  acknowledgedBy,
  coverage,
  quarantinedMetadata,
}: {
  discordUserId: string;
  serverId: string;
  acknowledgedBy: string;
  coverage:
    | { kind: 'not_required'; reason: 'validated_anchor' }
    | { kind: 'unavailable'; reason: 'invalid_metadata' };
  quarantinedMetadata: Record<string, string>;
}) {
  const candidate = {
    candidateId: 'candidate',
    discordUserId,
    serverId,
    username: 'candidate-handle',
    globalName: 'Account display',
    nickname: 'Server nickname',
    displayName: 'Server nickname',
    avatarUrl: null,
    sourceRefs: [],
    matchedFields: ['nickname'],
    subjectMatches: [{ subjectId: 'subject', sourceRefs: [], matchedFields: ['nickname'] }],
  };

  return {
    analysis: {
      schemaVersion: 1,
      sources: {},
      requestReservations: [],
      coverage,
      outcome: {
        kind: 'admin_review',
        reason: 'ambiguous',
        candidates: [candidate],
        coverage,
        includedEvidenceIds: [],
        excludedEvidenceIds: [],
      },
      handoff: {
        state: 'acknowledged',
        reason: 'no_match',
        receipt: 'sent',
        attempts: 0,
        nextDueAt: null,
        acknowledgedBy,
        acknowledgedAt: '2026-11-03T00:00:00.000Z',
      },
    },
    quarantined_metadata: quarantinedMetadata,
  };
}

export function resolvedIdentityReviewAnalysis() {
  return {
    schemaVersion: 1,
    sources: {},
    requestReservations: [],
    outcome: null,
    coverage: null,
    handoff: {
      state: 'resolved',
      reason: 'no_match',
      receipt: 'sent',
      attempts: 1,
      nextDueAt: null,
      resolvedBy: 'staff',
      resolvedAt: '2026-11-03T00:00:00.000Z',
    },
  };
}
