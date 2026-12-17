import { metadataToRecord } from '../../utils/metadataRecord';
import { type ReportSubmissionProgress } from '@drasil/application';
import { withObservation, recordWorkflowOutcome } from '../../observability/langfuse';
import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import { ReportIntake, ReportIntakeStatus } from '../../repositories/types';
import { ReportCandidate } from '../ReportCandidateService';
import type { ReportIntakeDependencies } from './dependencies';
import { REPORT_INTAKE_STATE_WRITE_ATTEMPTS, isOpenIntakeStatus } from './closeout';
import { hasMessageSend } from './values';
import {
  mergeCandidateSuggestions,
  sendCandidateConfirmationPrompt,
  finishConfirmationPrompt,
} from './prompts';
import { resolveNextStatus, reportUnavailableConfirmation } from './messages';
import type { ConfirmationPrompt, AgentAnalysis } from './contracts';

async function publishAnalysisPrompt(
  snapshot: ReportIntake,
  input: AgentAnalysis,
  candidateSuggestions: ReportCandidate[]
): Promise<ConfirmationPrompt | null> {
  const prompt =
    candidateSuggestions.length > 0
      ? await sendCandidateConfirmationPrompt(snapshot, input.message, candidateSuggestions)
      : null;

  recordWorkflowOutcome({
    output: {
      actual_outcome: prompt?.metadata.last_confirmation_prompt_token
        ? 'confirmation_sent'
        : candidateSuggestions.length
          ? 'confirmation_suppressed'
          : 'no_candidates',
      confirmation_sent: Boolean(prompt?.metadata.last_confirmation_prompt_token),
      persistence_completed: false,
    },
  });
  return prompt;
}

async function persistAnalysis(
  deps: ReportIntakeDependencies,
  snapshot: ReportIntake,
  input: AgentAnalysis,
  attempt: number
): Promise<{
  ready: boolean;
  persisted: ReportIntake | null;
  preserveAnalysis: boolean;
  candidateCount: number;
}> {
  const metadata = metadataToRecord(snapshot.metadata);
  const candidateSuggestions = mergeCandidateSuggestions(metadata, input.candidates);
  const storedEvidenceCount = metadataToRecord(metadata.report_intake_agent).evidence_count;
  const preserveAnalysis =
    typeof storedEvidenceCount === 'number' && storedEvidenceCount > input.evidenceCount;
  const aiSummary = input.extraction?.abuseSignals.length
    ? input.extraction.abuseSignals.join('; ')
    : null;
  const prompt = await publishAnalysisPrompt(snapshot, input, candidateSuggestions);
  const persisted = await withObservation('persist-result', 'span', () =>
    deps.reportIntakeRepository.updateIfCurrent(snapshot, {
      status: resolveNextStatus(snapshot.status, candidateSuggestions.length),
      summary: preserveAnalysis ? snapshot.summary : (aiSummary ?? snapshot.summary),
      metadata: {
        ...metadata,
        candidate_suggestions: candidateSuggestions,
        ...(preserveAnalysis
          ? {}
          : {
              ...(aiSummary ? { summary_source: 'ai_report_intake_extraction' } : {}),
              report_intake_agent: {
                extraction: input.extraction,
                evidence_count: input.evidenceCount,
                image_count: input.imageCount,
                candidate_count: candidateSuggestions.length,
                analyzed_at: new Date().toISOString(),
              },
            }),
        ...prompt?.metadata,
      },
    })
  ).catch(async (error: unknown) => {
    await finishConfirmationPrompt(deps, snapshot, prompt, null);
    throw error;
  });
  recordWorkflowOutcome({
    output: {
      actual_outcome: persisted
        ? candidateSuggestions.length
          ? 'candidates_suggested'
          : 'no_candidates'
        : 'persistence_failed',
      confirmation_sent: Boolean(prompt?.metadata.last_confirmation_prompt_token),
      persistence_completed: Boolean(persisted),
      candidate_count: candidateSuggestions.length,
    },
    ...(persisted || attempt + 1 < REPORT_INTAKE_STATE_WRITE_ATTEMPTS
      ? {}
      : { level: 'ERROR' as const, statusMessage: 'persistence_failed' }),
  });

  const ready = await finishConfirmationPrompt(deps, snapshot, prompt, persisted);
  return { ready, persisted, preserveAnalysis, candidateCount: candidateSuggestions.length };
}

async function notifyUnmatchedReporter(
  input: AgentAnalysis,
  preserveAnalysis: boolean,
  candidateCount: number
): Promise<void> {
  if (
    !preserveAnalysis &&
    input.candidates.length === 0 &&
    candidateCount === 0 &&
    hasMessageSend(input.message.channel)
  ) {
    const explanation = input.extraction?.isFallback
      ? "I couldn't analyze this evidence."
      : "I couldn't match this evidence to a current member of this server.";
    await input.message.channel
      .send({
        content: `${explanation} Please add an @mention, Discord user ID, or message link so I can identify the person you want to report.`,
        components: [],
        allowedMentions: { parse: [] },
      })
      .catch((error: unknown) => {
        console.warn('Failed to deliver report intake analysis notice:', error);
      });
  }
}

export async function recordAgentAnalysis(
  deps: ReportIntakeDependencies,
  input: AgentAnalysis
): Promise<boolean> {
  const intake = await deps.reportIntakeRepository.findById(input.intakeId);
  if (
    !intake ||
    intake.status !== ReportIntakeStatus.COLLECTING_EVIDENCE ||
    intake.confirmed_target_user_id
  ) {
    recordWorkflowOutcome({
      output: { actual_outcome: 'intake_unavailable', persistence_completed: false },
    });
    return false;
  }

  let current: ReportIntake | null = intake;
  for (let attempt = 0; attempt < REPORT_INTAKE_STATE_WRITE_ATTEMPTS; attempt++) {
    if (!current || current.confirmed_target_user_id || !isOpenIntakeStatus(current.status))
      return false;
    const snapshot = current;
    const { ready, persisted, preserveAnalysis, candidateCount } = await persistAnalysis(
      deps,
      snapshot,
      input,
      attempt
    );
    if (persisted) {
      await notifyUnmatchedReporter(input, preserveAnalysis, candidateCount);
      return Boolean(ready && candidateCount > 0);
    }
    if (attempt + 1 < REPORT_INTAKE_STATE_WRITE_ATTEMPTS)
      current = await deps.reportIntakeRepository.findById(intake.id);
  }
  if (input.candidates.length)
    await reportUnavailableConfirmation(deps, intake, input.message, input.candidates);
  return false;
}

export function submissionRecoveryMetadata(
  intake: ReportIntake,
  submission: ReportSubmissionProgress
): Record<string, unknown> {
  const { metadata, analysis } = processingMetadata(intake);
  const prior = analysis.outcome;
  analysis.outcome = {
    kind: 'admin_review',
    reason: 'submission_recovery',
    candidates: prior?.kind === 'confirm' ? [prior.candidate] : (prior?.candidates ?? []),
    coverage: prior?.coverage ?? { kind: 'unavailable', reason: 'transport' },
    includedEvidenceIds: prior?.includedEvidenceIds ?? [],
    excludedEvidenceIds: prior?.excludedEvidenceIds ?? [],
  };
  if (analysis.handoff.state === 'none')
    analysis.handoff = {
      state: 'pending',
      reason: 'submission_recovery',
      attempts: 0,
      nextDueAt: new Date().toISOString(),
      receipt: 'pending',
    };
  analysis.presentation = {
    revision: intake.evidence_revision,
    attempts: analysis.presentation?.attempts ?? 0,
    nextDueAt: new Date().toISOString(),
    lease: null,
  };
  return { ...metadata, analysis, submission };
}
