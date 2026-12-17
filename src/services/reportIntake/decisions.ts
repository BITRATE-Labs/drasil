import { metadataToRecord } from '../../utils/metadataRecord';
import { projectReportIntakeState, isRetryableReportSubmission } from '@drasil/application';
import { randomBytes } from 'node:crypto';
import { activeReportEvidence } from '../../utils/reportIntakeEvidence';
import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import {
  type ReportIntake,
  ReportIntakeEvidenceKind,
  ReportIntakeStatus,
} from '../../repositories/types';
import { reportCandidateStillMatches } from '../ReportCandidateService';
import type {
  ConfirmCandidateInput,
  ConfirmationResult,
  RejectCandidatesInput,
  RejectionResult,
} from './contracts';
import type { ReportIntakeDependencies } from './dependencies';
import { readStringArray } from './values';
import {
  stagedSubmissionEnabled,
  buildSubmissionReason,
  buildSubmissionAttachments,
} from './submission';
import {
  retireConfirmationPrompts,
  confirmationUnavailableMessage,
  hasSuggestedCandidate,
  getCandidateSuggestions,
} from './prompts';
import { getReportConfirmationMessageIds } from './presentation';

type SubmissionState = ReturnType<typeof projectReportIntakeState>;

function isStalePresentation(
  state: SubmissionState,
  input: ConfirmCandidateInput | RejectCandidatesInput
): boolean {
  return (
    state.staged &&
    (input.expectedEvidenceRevision !== state.evidenceRevision ||
      state.presentationRevision !== state.evidenceRevision ||
      input.promptMessageId !== state.promptMessageId)
  );
}

function confirmationDenied(
  intake: ReportIntake,
  input: ConfirmCandidateInput
): ConfirmationResult | null {
  if (
    metadataToRecord(intake.metadata).reporter_presentation &&
    input.promptMessageId ===
      metadataToRecord(intake.metadata).last_confirmation_prompt_message_id &&
    input.promptToken !== metadataToRecord(intake.metadata).last_confirmation_prompt_token
  )
    return { confirmed: false, message: 'Use the latest confirmation message in this thread.' };
  const confirmedByReporter = intake.reporter_id === input.confirmedById;
  if (!confirmedByReporter && input.confirmedByStaff !== true) {
    return {
      confirmed: false,
      message: 'Only the reporter or a moderator can confirm the person.',
    };
  }
  return null;
}

async function validateSelection(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  input: ConfirmCandidateInput,
  adminSelection: boolean
): Promise<ConfirmationResult | null> {
  if (
    (intake.status !== ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION && !adminSelection) ||
    intake.confirmed_target_user_id
  ) {
    await retireConfirmationPrompts(
      deps,
      intake,
      input.promptMessageId ? [input.promptMessageId] : []
    );
    return {
      confirmed: false,
      message: confirmationUnavailableMessage(intake),
    };
  }
  if (input.targetUserId === intake.reporter_id || input.targetUserId === input.confirmedById) {
    return { confirmed: false, message: 'You cannot report yourself.' };
  }
  const metadata = metadataToRecord(intake.metadata);
  if (
    !adminSelection &&
    typeof metadata.last_confirmation_prompt_message_id === 'string' &&
    metadata.last_confirmation_prompt_message_id !== input.promptMessageId
  ) {
    if (input.promptMessageId)
      await retireConfirmationPrompts(deps, intake, [input.promptMessageId]);
    return { confirmed: false, message: 'Use the latest confirmation message in this thread.' };
  }
  if (!adminSelection && !hasSuggestedCandidate(metadata, input.targetUserId)) {
    return {
      confirmed: false,
      message: 'Use the latest confirmation message in this thread.',
    };
  }
  return null;
}

function stagedIdentityChanged(intake: ReportIntake, input: ConfirmCandidateInput): boolean {
  const outcome = processingMetadata(intake).analysis.outcome;
  return (
    outcome?.kind !== 'confirm' ||
    !input.currentMember ||
    !reportCandidateStillMatches(outcome.candidate, input.currentMember)
  );
}

async function saveCandidate(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  input: ConfirmCandidateInput,
  state: SubmissionState,
  adminSelection: boolean
): Promise<ConfirmationResult> {
  const metadata = metadataToRecord(intake.metadata);
  const confirmedAt = new Date().toISOString();
  const confirmedIntake = await deps.reportIntakeRepository.confirmTargetIfUnset(intake.id, {
    targetUserId: input.targetUserId,
    expectedMetadata: intake.metadata,
    expectedEvidenceRevision: intake.evidence_revision,
    expectedStatus: intake.status,
    metadata: {
      ...metadata,
      confirmed_target_user_id: input.targetUserId,
      confirmed_by: input.confirmedById,
      confirmed_at: confirmedAt,
      ...(state.staged
        ? {
            submission: {
              token: randomBytes(12).toString('base64url'),
              targetUserId: input.targetUserId,
              state: 'not_dispatched',
              claimedAt: confirmedAt,
            },
          }
        : {}),
    },
  });
  if (!confirmedIntake) {
    const current = await deps.reportIntakeRepository.findById(intake.id);
    return {
      confirmed: false,
      message: current
        ? confirmationUnavailableMessage(current)
        : 'This report could not be found.',
    };
  }

  await retireConfirmationPrompts(
    deps,
    intake,
    getReportConfirmationMessageIds(intake, adminSelection ? undefined : input.promptMessageId)
  );

  await deps.reportIntakeRepository.addEvidence({
    intakeId: intake.id,
    kind: ReportIntakeEvidenceKind.CANDIDATE_CONFIRMATION,
    content: input.targetUserId,
    metadata: {
      confirmed_by: input.confirmedById,
      target_user_id: input.targetUserId,
      confirmed_at: confirmedAt,
    },
  });

  const evidence = activeReportEvidence(
    confirmedIntake,
    await deps.reportIntakeRepository.listEvidence(intake.id)
  );
  return {
    confirmed: true,
    message: `Confirmed <@${input.targetUserId}> as the report target.`,
    reporterId: confirmedIntake.reporter_id,
    reason: buildSubmissionReason(confirmedIntake, evidence),
    attachments: buildSubmissionAttachments(evidence),
  };
}

export async function confirmCandidate(
  deps: ReportIntakeDependencies,
  input: ConfirmCandidateInput
): Promise<ConfirmationResult> {
  const intake = await deps.reportIntakeRepository.findById(input.intakeId);
  if (!intake) {
    return { confirmed: false, message: 'This report could not be found.' };
  }
  const denied = confirmationDenied(intake, input);
  if (denied) return denied;
  const state = projectReportIntakeState(intake);
  if (state.staged && !(await stagedSubmissionEnabled(deps, intake.server_id)))
    return { confirmed: false, message: 'Report submission is temporarily unavailable.' };
  if (isStalePresentation(state, input))
    return { confirmed: false, message: 'Use the latest report review message.' };
  if (isRetryableReportSubmission(state) && input.targetUserId === state.confirmedTargetUserId) {
    const evidence = activeReportEvidence(
      intake,
      await deps.reportIntakeRepository.listEvidence(intake.id)
    );
    return {
      confirmed: true,
      message: 'Retrying report submission.',
      reporterId: intake.reporter_id,
      reason: buildSubmissionReason(intake, evidence),
      attachments: buildSubmissionAttachments(evidence),
    };
  }
  const adminSelection =
    input.confirmedByStaff === true &&
    intake.status === ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION;
  const invalid = await validateSelection(deps, intake, input, adminSelection);
  if (invalid) return invalid;
  if (state.staged && !adminSelection && stagedIdentityChanged(intake, input))
    return {
      confirmed: false,
      message: 'The suggested identity changed. Please ask a moderator to review this report.',
    };
  return saveCandidate(deps, intake, input, state, adminSelection);
}

async function validateRejection(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  input: RejectCandidatesInput,
  state: SubmissionState
): Promise<RejectionResult | null> {
  if (isStalePresentation(state, input))
    return { rejected: false, message: 'Use the latest confirmation message in this thread.' };
  const metadata = metadataToRecord(intake.metadata);
  if (
    typeof metadata.last_confirmation_prompt_message_id === 'string' &&
    metadata.last_confirmation_prompt_message_id !== input.promptMessageId
  ) {
    if (input.promptMessageId)
      await retireConfirmationPrompts(deps, intake, [input.promptMessageId]);
    return { rejected: false, message: 'Use the latest confirmation message in this thread.' };
  }
  if (metadata.last_confirmation_prompt_token !== input.promptToken) {
    return {
      rejected: false,
      message: 'Use the latest confirmation message in this thread.',
    };
  }
  return null;
}

async function saveRejection(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  input: RejectCandidatesInput,
  state: SubmissionState
): Promise<RejectionResult> {
  const metadata = metadataToRecord(intake.metadata);
  const promptCandidateIdsByToken = metadataToRecord(
    metadata.confirmation_prompt_candidate_ids_by_token
  );
  const rejectedCandidateIds = readStringArray(promptCandidateIdsByToken[input.promptToken]);
  if (rejectedCandidateIds.length === 0) {
    return {
      rejected: false,
      message: 'Use the latest confirmation message in this thread.',
    };
  }

  const remainingCandidates = getCandidateSuggestions(metadata).filter(
    (candidate) => !rejectedCandidateIds.includes(candidate.discordUserId)
  );
  const allRejectedCandidateIds = Array.from(
    new Set([...readStringArray(metadata.rejected_candidate_ids), ...rejectedCandidateIds])
  );
  const now = new Date().toISOString();

  const staged = state.staged ? processingMetadata(intake).analysis : null;
  if (staged) {
    if (staged.outcome?.kind !== 'confirm')
      return { rejected: false, message: 'Use the latest confirmation message in this thread.' };
    const previous = staged.outcome;
    staged.outcome = {
      kind: 'admin_review',
      reason: 'rejected',
      candidates: [],
      coverage: previous.coverage,
      includedEvidenceIds: previous.includedEvidenceIds,
      excludedEvidenceIds: previous.excludedEvidenceIds,
    };
    if (staged.handoff.state === 'none')
      staged.handoff = {
        state: 'pending',
        reason: 'rejected',
        attempts: 0,
        nextDueAt: now,
        receipt: 'pending',
      };
    staged.presentation = {
      revision: intake.evidence_revision,
      attempts: 0,
      nextDueAt: now,
      lease: null,
    };
  }
  const updated = await deps.reportIntakeRepository.updateIfCurrent(intake, {
    status: staged
      ? ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION
      : ReportIntakeStatus.COLLECTING_EVIDENCE,
    ...(staged ? { analysisDueAt: null, analysisLeaseToken: null, analysisLeaseUntil: null } : {}),
    metadata: {
      ...metadata,
      ...(staged
        ? {
            analysis: staged,
            last_confirmation_prompt_message_id: null,
            last_confirmation_prompt_token: null,
          }
        : {}),
      candidate_suggestions: remainingCandidates,
      rejected_candidate_ids: allRejectedCandidateIds,
      last_rejected_candidate_ids: rejectedCandidateIds,
      last_rejected_at: now,
      last_rejected_by: input.rejectedById,
      last_confirmation_prompt_candidate_ids: [],
    },
  });

  if (!updated) {
    const current = await deps.reportIntakeRepository.findById(intake.id);
    return {
      rejected: false,
      message: current
        ? confirmationUnavailableMessage(current)
        : 'This report could not be found.',
    };
  }

  await retireConfirmationPrompts(
    deps,
    intake,
    getReportConfirmationMessageIds(intake, input.promptMessageId)
  );

  await deps.reportIntakeRepository
    .addEvidence({
      intakeId: intake.id,
      kind: ReportIntakeEvidenceKind.CANDIDATE_CONFIRMATION,
      content: 'rejected',
      metadata: {
        rejected_by: input.rejectedById,
        rejected_candidate_ids: rejectedCandidateIds,
        rejected_at: now,
      },
    })
    .catch((error: unknown) => {
      console.warn(`Failed to append evidence for saved report rejection ${intake.id}:`, error);
    });

  return {
    rejected: true,
    message: staged
      ? "Your evidence is saved for moderator review. You don't need to do anything else."
      : 'Selection cleared.',
  };
}

export async function rejectCandidates(
  deps: ReportIntakeDependencies,
  input: RejectCandidatesInput
): Promise<RejectionResult> {
  const intake = await deps.reportIntakeRepository.findById(input.intakeId);
  if (!intake) {
    return { rejected: false, message: 'This report could not be found.' };
  }
  const rejectedByReporter = intake.reporter_id === input.rejectedById;
  if (!rejectedByReporter && input.rejectedByStaff !== true) {
    return {
      rejected: false,
      message: 'Only the reporter or a moderator can change this selection.',
    };
  }
  if (
    intake.status !== ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION ||
    intake.confirmed_target_user_id
  ) {
    await retireConfirmationPrompts(
      deps,
      intake,
      input.promptMessageId ? [input.promptMessageId] : []
    );
    return {
      rejected: false,
      message: confirmationUnavailableMessage(intake),
    };
  }

  const state = projectReportIntakeState(intake);
  const invalid = await validateRejection(deps, intake, input, state);
  if (invalid) return invalid;
  return saveRejection(deps, intake, input, state);
}
