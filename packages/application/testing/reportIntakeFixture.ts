import type { ReportAnalysisMetadata } from '../src/reports/analysis';
import type { ReportIntakeState } from '../src/reports/ports';

export function reporterConfirmationIntake(
  reporterId: string,
  promptMessageId = 'prompt',
  promptToken = 'token'
): ReportIntakeState {
  return {
    id: 'intake',
    guildId: 'guild',
    reporterId,
    threadId: 'thread',
    status: 'needs_reporter_confirmation',
    confirmedTargetUserId: null,
    promptMessageId,
    promptToken,
    candidateIds: ['target'],
    claimed: false,
    evidenceRevision: 0,
    presentationRevision: null,
    staged: false,
  };
}

export function deliveredNoMatchAnalysis(delivery: {
  messageId: string;
  channelId: string;
  revision: number;
}) {
  const { messageId, channelId, revision } = delivery;
  return {
    schemaVersion: 1,
    sources: {},
    requestReservations: [],
    coverage: null,
    outcome: {
      kind: 'admin_review',
      reason: 'no_match',
      candidates: [],
      coverage: { kind: 'unavailable', reason: 'transport' },
      includedEvidenceIds: [],
      excludedEvidenceIds: [],
    },
    handoff: {
      state: 'delivered',
      reason: 'no_match',
      attempts: 1,
      nextDueAt: null,
      receipt: 'sent',
      messageId,
      channelId,
    },
    presentation: { revision, attempts: 1, nextDueAt: null, lease: null },
  } satisfies ReportAnalysisMetadata;
}
