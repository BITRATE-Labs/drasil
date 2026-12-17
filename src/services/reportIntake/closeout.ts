import { metadataToRecord } from '../../utils/metadataRecord';
import { projectReportIntakeState } from '@drasil/application';
import { ReportIntake, ReportIntakeStatus } from '../../repositories/types';
import type { ReportIntakeDependencies } from './dependencies';
import type { ReportIntakeCloseResult, CloseIntakeInput } from './contracts';

import {
  resolveReportHandoff,
  getReportConfirmationMessageIds,
  reportCloseVersion,
} from './presentation';
import { retireConfirmationPrompts } from './prompts';

export const REPORT_INTAKE_STATE_WRITE_ATTEMPTS = 2;

const REPORT_INTAKE_CANCELLED_MESSAGE = 'Report cancelled. No report was submitted.';

export const REPORT_INTAKE_SUBMITTED_CLOSEOUT_MESSAGE = 'Report submitted.';

const REPORT_INTAKE_REVIEWED_CLOSEOUT_MESSAGE = 'Moderators have reviewed this report.';

const REPORT_INTAKE_ALREADY_CLOSED_MESSAGE = 'This report is closed.';

type CloseMode = NonNullable<CloseIntakeInput['closeMode']>;
type Submission = NonNullable<ReturnType<typeof projectReportIntakeState>['submission']>;
type ResolveSubmission = Extract<CloseMode, { kind: 'resolve_submission' }>;
type ResolveReview = Extract<CloseMode, { kind: 'resolve_review' }>;

// A lost compare-and-set must reload the report and recheck the actor, submission, and evidence revision.

export async function closeIntakeForThread(
  deps: ReportIntakeDependencies,
  input: CloseIntakeInput
): Promise<ReportIntakeCloseResult> {
  for (let attempt = 0; attempt < REPORT_INTAKE_STATE_WRITE_ATTEMPTS; attempt++) {
    const intake = await deps.reportIntakeRepository.findByThreadId(input.threadId);
    if (!intake) return { closed: false, message: 'This thread does not have a report.' };
    const closedByReporter = intake.reporter_id === input.closedById;
    if (!closedByReporter && input.closedByStaff !== true)
      return {
        closed: false,
        message: 'Only the reporter or a moderator can close this report.',
      };
    const result = await closeCurrentIntake(deps, input, intake, closedByReporter);
    if (result) return result;
  }
  return { closed: false, message: 'The report changed. Please try closing it again.' };
}

async function closeCurrentIntake(
  deps: ReportIntakeDependencies,
  input: CloseIntakeInput,
  intake: ReportIntake,
  closedByReporter: boolean
): Promise<ReportIntakeCloseResult | null> {
  const submission = projectReportIntakeState(intake).submission;
  if (
    metadataToRecord(intake.metadata).reporter_presentation &&
    !input.closeMode &&
    submission &&
    (submission.state === 'dispatching' ||
      submission.state === 'unknown' ||
      (submission.state === 'not_dispatched' && !submission.settledAt))
  )
    return {
      closed: false,
      message: 'Wait until the submission outcome is known before closing this thread.',
    };
  if (input.closeMode?.kind === 'resolve_submission')
    return resolveSubmission(deps, input, intake, input.closeMode);
  if (input.closeMode?.kind === 'resolve_review')
    return resolveReview(deps, input, intake, input.closeMode);
  return closeReportThread(deps, input, intake, closedByReporter);
}

async function resolveSubmission(
  deps: ReportIntakeDependencies,
  input: CloseIntakeInput,
  intake: ReportIntake,
  mode: ResolveSubmission
): Promise<ReportIntakeCloseResult | null> {
  const submission = projectReportIntakeState(intake).submission;
  if (
    !input.closedByStaff ||
    !submission ||
    submission.token !== mode.token ||
    input.expectedEvidenceRevision !== intake.evidence_revision ||
    intake.closed_at ||
    !isOpenIntakeStatus(intake.status) ||
    !mode.reason.trim()
  )
    return { closed: false, message: 'The submission changed. Open Admin Actions again.' };
  const accepted =
    submission.state === 'accepted' || input.acceptedSubmissionToken === submission.token;
  if (!accepted && submission.state === 'dispatching')
    return {
      closed: false,
      message:
        'Submission may still be in progress. No completed outcome is recorded. Reconcile it before resolving this review.',
    };
  return recordSubmissionResolution(deps, input, intake, mode, submission, accepted);
}

async function recordSubmissionResolution(
  deps: ReportIntakeDependencies,
  input: CloseIntakeInput,
  intake: ReportIntake,
  mode: ResolveSubmission,
  submission: Submission,
  accepted: boolean
): Promise<ReportIntakeCloseResult | null> {
  const now = new Date();
  const updated = await deps.reportIntakeRepository.updateIfCurrent(intake, {
    status: accepted ? ReportIntakeStatus.SUBMITTED : ReportIntakeStatus.CLOSED_BY_REPORTER,
    closedAt: now,
    analysisDueAt: null,
    analysisLeaseToken: null,
    analysisLeaseUntil: null,
    metadata: {
      ...resolveReportHandoff(intake, input.closedById, now),
      thread_closed_at: now.toISOString(),
      thread_closed_by: input.closedById,
      ...(accepted
        ? {
            submitted_by: input.closedById,
            submitted_at: now.toISOString(),
            closed_reason: 'submitted',
          }
        : {
            closed_by: input.closedById,
            closed_by_staff: true,
            closed_reason: mode.reason.trim(),
          }),
      submission_resolution: {
        token: submission.token,
        actorId: input.closedById,
        at: now.toISOString(),
        reason: mode.reason.trim(),
        outcome: accepted ? 'accepted_receipt' : mode.verifiedOutcome,
        authority: accepted
          ? 'recorded_completion'
          : submission.state === 'not_dispatched'
            ? 'not_dispatched'
            : 'staff_verified_settled_unknown',
      },
    },
  });
  if (!updated) return null;
  await retireConfirmationPrompts(deps, updated, getReportConfirmationMessageIds(updated));
  await clearReportThreadAttention(deps, intake.id);
  return {
    closed: true,
    shouldArchiveThread: true,
    message: accepted
      ? 'Completed submission reconciled. No second report was submitted.'
      : 'Review resolved with your verified outcome. The selected target and saved evidence remain recorded; submission success is not asserted.',
  };
}

async function resolveReview(
  deps: ReportIntakeDependencies,
  input: CloseIntakeInput,
  intake: ReportIntake,
  mode: ResolveReview
): Promise<ReportIntakeCloseResult | null> {
  const state = projectReportIntakeState(intake);
  if (
    input.closedByStaff !== true ||
    !mode.reason.trim() ||
    intake.status !== ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION ||
    intake.confirmed_target_user_id ||
    input.expectedEvidenceRevision !== intake.evidence_revision ||
    state.presentationRevision !== intake.evidence_revision ||
    !input.promptMessageId ||
    input.promptMessageId !== state.promptMessageId
  )
    return {
      closed: false,
      message: 'Use the latest moderator review message and include a reason.',
    };
  const now = new Date();
  const updated = await deps.reportIntakeRepository.updateIfCurrent(intake, {
    status: ReportIntakeStatus.CLOSED_BY_REPORTER,
    closedAt: now,
    analysisDueAt: null,
    analysisLeaseToken: null,
    analysisLeaseUntil: null,
    metadata: {
      ...resolveReportHandoff(intake, input.closedById, now),
      closed_by: input.closedById,
      closed_by_staff: true,
      closed_reason: mode.reason.trim(),
      review_resolved_at: now.toISOString(),
    },
  });
  if (!updated) return null;
  await retireConfirmationPrompts(deps, updated, getReportConfirmationMessageIds(updated));
  await clearReportThreadAttention(deps, intake.id);
  return {
    closed: true,
    message: 'Moderator review resolved. Saved evidence remains recorded.',
    shouldArchiveThread: true,
  };
}

function closedThread(
  intake: ReportIntake,
  updated: ReportIntake | null,
  message: string
): ReportIntakeCloseResult | null {
  if (!updated) return null;
  return {
    closed: true,
    ...(metadataToRecord(updated.metadata).reporter_presentation
      ? { closeVersion: reportCloseVersion(intake, updated) }
      : {}),
    message,
    shouldArchiveThread: true,
  };
}

async function closeReportThread(
  deps: ReportIntakeDependencies,
  input: CloseIntakeInput,
  intake: ReportIntake,
  closedByReporter: boolean
): Promise<ReportIntakeCloseResult | null> {
  if (intake.status === ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION) {
    const updated = await deps.reportIntakeRepository.updateIfCurrent(intake, {
      metadata: {
        ...metadataToRecord(intake.metadata),
        thread_closed_by: input.closedById,
        thread_closed_at: new Date().toISOString(),
        thread_closed_reason: 'thread_only',
      },
    });
    return closedThread(intake, updated, 'The thread is closed. Moderator review remains open.');
  }

  const actor = {
    closedById: input.closedById,
    closedByStaff: !closedByReporter && input.closedByStaff === true,
  };
  if (isOpenIntakeStatus(intake.status) && !intake.confirmed_target_user_id) {
    const updated = await closeIntake(deps, intake, actor);
    return closedThread(intake, updated, REPORT_INTAKE_CANCELLED_MESSAGE);
  }
  if (
    isOpenIntakeStatus(intake.status) ||
    intake.status === ReportIntakeStatus.SUBMITTED ||
    isReviewedIntakeStatus(intake.status)
  ) {
    const reason =
      intake.status === ReportIntakeStatus.SUBMITTED
        ? 'submitted_thread_close'
        : isReviewedIntakeStatus(intake.status)
          ? 'reviewed_thread_close'
          : 'selected_thread_close';
    const updated = await recordThreadClose(deps, intake, { ...actor, reason });
    const message =
      intake.status === ReportIntakeStatus.SUBMITTED
        ? REPORT_INTAKE_SUBMITTED_CLOSEOUT_MESSAGE
        : isReviewedIntakeStatus(intake.status)
          ? REPORT_INTAKE_REVIEWED_CLOSEOUT_MESSAGE
          : 'The selected person remains recorded for moderator review.';
    return closedThread(intake, updated, message);
  }
  return {
    closed: true,
    message: REPORT_INTAKE_ALREADY_CLOSED_MESSAGE,
    shouldArchiveThread: true,
  };
}

export function isOpenIntakeStatus(status: ReportIntakeStatus): boolean {
  return [
    ReportIntakeStatus.COLLECTING_EVIDENCE,
    ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
    ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
  ].includes(status);
}

function isReviewedIntakeStatus(status: ReportIntakeStatus): boolean {
  return [
    ReportIntakeStatus.ACTIONED,
    ReportIntakeStatus.DISMISSED,
    ReportIntakeStatus.FALSE_POSITIVE,
  ].includes(status);
}

async function closeIntake(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  input: {
    closedById: string;
    closedByStaff?: boolean;
    metadata?: Record<string, unknown>;
  }
): Promise<ReportIntake | null> {
  const updated = await deps.reportIntakeRepository.updateIfCurrent(intake, {
    status: ReportIntakeStatus.CLOSED_BY_REPORTER,
    closedAt: new Date(),
    metadata: {
      ...metadataToRecord(intake.metadata),
      ...input.metadata,
      closed_by: input.closedById,
      closed_reason: input.closedByStaff ? 'staff_request' : 'reporter_request',
      ...(input.closedByStaff ? { closed_by_staff: true } : {}),
    },
  });
  if (!updated) return null;
  await retireConfirmationPrompts(deps, updated, getReportConfirmationMessageIds(updated));
  await clearReportThreadAttention(deps, intake.id);
  return updated;
}

async function recordThreadClose(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  input: {
    closedById: string;
    closedByStaff?: boolean;
    reason: string;
  }
): Promise<ReportIntake | null> {
  const now = new Date();
  const updated = await deps.reportIntakeRepository.updateIfCurrent(intake, {
    closedAt: intake.closed_at ?? now,
    metadata: {
      ...metadataToRecord(intake.metadata),
      thread_closed_by: input.closedById,
      thread_closed_at: now.toISOString(),
      thread_closed_reason: input.reason,
      ...(input.closedByStaff ? { thread_closed_by_staff: true } : {}),
    },
  });
  if (!updated) return null;
  await retireConfirmationPrompts(deps, updated, getReportConfirmationMessageIds(updated));
  await clearReportThreadAttention(deps, intake.id);
  return updated;
}

export async function clearReportThreadAttention(
  deps: ReportIntakeDependencies,
  intakeId: string
): Promise<void> {
  await deps.moderationQueueService?.deleteReportThreadAttention(intakeId).catch((error) => {
    console.warn(
      `[ReportIntake] Failed to clear report-thread attention for intake ${intakeId}`,
      error
    );
  });
}
