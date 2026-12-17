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
