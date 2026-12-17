import { z } from 'zod';
import { reportAnalysisMetadataSchema, type ReportAnalysisMetadata } from './analysis';
import type { ReportIntakeState } from './ports';

export const reportSubmissionProgressSchema = z
  .object({
    token: z.string().min(1),
    targetUserId: z.string().min(1),
    state: z.enum(['not_dispatched', 'dispatching', 'unknown', 'accepted']),
    claimedAt: z.iso.datetime(),
    dispatchedAt: z.iso.datetime().optional(),
    settledAt: z.iso.datetime().optional(),
  })
  .refine((value) => value.state === 'not_dispatched' || Boolean(value.dispatchedAt))
  .refine(
    (value) => (value.state !== 'unknown' && value.state !== 'accepted') || Boolean(value.settledAt)
  );
export type ReportSubmissionProgress = z.infer<typeof reportSubmissionProgressSchema>;

export interface ReportIntakeSnapshot {
  id: string;
  server_id: string;
  reporter_id: string;
  thread_id: string | null;
  status: string;
  confirmed_target_user_id: string | null;
  evidence_revision: number;
  metadata: unknown;
}

export function projectReportIntakeState(intake: ReportIntakeSnapshot): ReportIntakeState {
  const root = z.record(z.string(), z.unknown()).safeParse(intake.metadata);
  const metadata = root.success ? root.data : {};
  const parsed = reportAnalysisMetadataSchema.safeParse(metadata.analysis);
  const analysis = parsed.success ? parsed.data : null;
  const submission = reportSubmissionProgressSchema.safeParse(metadata.submission);
  const confirmation = confirmationState(metadata, analysis, intake.status);
  return {
    id: intake.id,
    guildId: intake.server_id,
    reporterId: intake.reporter_id,
    threadId: intake.thread_id,
    status: intake.status,
    confirmedTargetUserId: intake.confirmed_target_user_id,
    submission:
      submission.success && submission.data.targetUserId === intake.confirmed_target_user_id
        ? submission.data
        : null,
    promptMessageId: confirmation.promptMessageId,
    promptToken: confirmation.promptToken,
    candidateIds: confirmation.candidateIds,
    claimed:
      typeof metadata.report_ban_operation_id === 'string' &&
      metadata.report_ban_operation_id.length > 0,
    evidenceRevision: intake.evidence_revision,
    presentationRevision: confirmation.presentationRevision,
    staged:
      metadata.workflow === 'staged' ||
      metadata.analysis !== undefined ||
      intake.evidence_revision > 0 ||
      metadata.last_confirmation_prompt_revision !== undefined,
  };
}

type ConfirmationState = Pick<
  ReportIntakeState,
  'promptMessageId' | 'promptToken' | 'candidateIds' | 'presentationRevision'
>;

interface PromptFields {
  prompt: unknown;
  token: unknown;
  candidates: unknown;
  revision: unknown;
}

function adminConfirmation(
  metadata: Record<string, unknown>,
  analysis: ReportAnalysisMetadata | null
): PromptFields {
  const handoff = analysis?.handoff;
  const adminPrompt =
    handoff &&
    handoff.state !== 'none' &&
    handoff.state !== 'pending' &&
    handoff.state !== 'resolved' &&
    typeof handoff.messageId === 'string' &&
    handoff.messageId === metadata.admin_review_prompt_message_id;
  const prompt = adminPrompt ? handoff.messageId : null;
  const outcome = analysis?.outcome;
  return {
    prompt,
    token: prompt,
    candidates:
      outcome?.kind === 'admin_review'
        ? outcome.candidates.map((candidate) => candidate.discordUserId)
        : [],
    revision: adminPrompt ? metadata.admin_review_prompt_revision : null,
  };
}
function reporterConfirmation(metadata: Record<string, unknown>): PromptFields {
  return {
    prompt: metadata.last_confirmation_prompt_message_id,
    token: metadata.last_confirmation_prompt_token,
    candidates: metadata.last_confirmation_prompt_candidate_ids,
    revision: metadata.last_confirmation_prompt_revision,
  };
}

function confirmationState(
  metadata: Record<string, unknown>,
  analysis: ReportAnalysisMetadata | null,
  status: string
): ConfirmationState {
  const admin = status === 'needs_admin_confirmation' && !usesReporterRetryPrompt(metadata);

  const { prompt, token, candidates, revision } = admin
    ? adminConfirmation(metadata, analysis)
    : reporterConfirmation(metadata);
  return {
    promptMessageId: typeof prompt === 'string' ? prompt : null,
    promptToken: typeof token === 'string' ? token : null,
    candidateIds: Array.isArray(candidates)
      ? candidates.filter((id): id is string => typeof id === 'string')
      : [],
    presentationRevision:
      typeof revision === 'number' &&
      Number.isSafeInteger(revision) &&
      revision >= 0 &&
      (metadata.analysis === undefined || analysis !== null)
        ? revision
        : null,
  };
}

export function isRetryableReportSubmission(state: ReportIntakeState): boolean {
  return (
    state.status === 'needs_admin_confirmation' &&
    state.submission?.state === 'not_dispatched' &&
    Boolean(state.submission.settledAt) &&
    state.confirmedTargetUserId === state.submission.targetUserId
  );
}

function usesReporterRetryPrompt(metadata: Record<string, unknown>): boolean {
  const progress = reportSubmissionProgressSchema.safeParse(metadata.submission);
  return Boolean(
    metadata.reporter_presentation &&
    progress.success &&
    progress.data.state === 'not_dispatched' &&
    progress.data.settledAt
  );
}
