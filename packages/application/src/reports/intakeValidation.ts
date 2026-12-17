import type { ActionContext } from '../context';
import type { ActionResult } from '../results';
import type { ReportCommand } from './commands';
import { isRetryableReportSubmission } from './intakeState';
import type { ReportIntakeState } from './ports';

export type IntakeCommand = Extract<ReportCommand, { intakeId: string }>;
export type CloseCommand = Extract<IntakeCommand, { kind: 'close_report_intake' }>;
export type CandidateCommand = Exclude<IntakeCommand, CloseCommand>;
type ReportDenial = Extract<ActionResult<never>, { kind: 'denied' }>;

function validateReview(
  command: CloseCommand,
  intake: ReportIntakeState,
  isStaff: boolean
): ReportDenial | undefined {
  if (!isStaff) return { kind: 'denied', code: 'permission_denied' };
  if (
    intake.status !== 'needs_admin_confirmation' ||
    intake.confirmedTargetUserId ||
    command.expectedEvidenceRevision !== intake.evidenceRevision ||
    intake.presentationRevision !== intake.evidenceRevision ||
    !command.promptMessageId ||
    command.promptMessageId !== intake.promptMessageId
  )
    return { kind: 'denied', code: 'stale_state' };
  return undefined;
}

export function validateClosure(
  context: ActionContext,
  command: CloseCommand,
  intake: ReportIntakeState,
  isStaff: boolean
): ReportDenial | undefined {
  if (command.closeMode?.kind === 'resolve_submission') {
    if (!isStaff || context.source !== 'discord_interaction')
      return { kind: 'denied', code: 'permission_denied' };
    if (
      !intake.submission ||
      intake.submission.token !== command.closeMode.token ||
      !intake.confirmedTargetUserId ||
      command.expectedEvidenceRevision !== intake.evidenceRevision
    )
      return { kind: 'denied', code: 'stale_state' };
  }
  if (command.closeMode?.kind === 'resolve_review') return validateReview(command, intake, isStaff);
  return undefined;
}

export function validatePrompt(
  command: CandidateCommand,
  intake: ReportIntakeState,
  isStaff: boolean
): ReportDenial | undefined {
  if (
    command.kind === 'confirm_intake_candidate' &&
    command.promptToken !== undefined &&
    command.promptToken !== intake.promptToken
  )
    return { kind: 'denied', code: 'stale_state' };
  const retry =
    command.kind === 'confirm_intake_candidate' &&
    isRetryableReportSubmission(intake) &&
    command.targetUserId === intake.confirmedTargetUserId;
  if (intake.threadId !== command.threadId) return { kind: 'denied', code: 'binding_mismatch' };
  if (
    (intake.status !== 'needs_reporter_confirmation' &&
      !(isStaff && intake.status === 'needs_admin_confirmation') &&
      !retry) ||
    (intake.confirmedTargetUserId && !retry) ||
    intake.promptMessageId !== command.promptMessageId
  )
    return { kind: 'denied', code: 'confirmation_required' };
  return undefined;
}

export function validateCandidate(
  actorId: string,
  command: CandidateCommand,
  intake: ReportIntakeState,
  isStaff: boolean
): ReportDenial | undefined {
  if (command.kind === 'confirm_intake_candidate') {
    if (command.targetUserId === intake.reporterId || command.targetUserId === actorId)
      return { kind: 'denied', code: 'permission_denied' };
    if (
      !(isStaff && intake.status === 'needs_admin_confirmation') &&
      !intake.candidateIds.includes(command.targetUserId)
    )
      return { kind: 'denied', code: 'confirmation_required' };
  } else if (
    intake.status !== 'needs_reporter_confirmation' ||
    intake.promptToken !== command.promptToken
  )
    return { kind: 'denied', code: 'confirmation_required' };
  return undefined;
}

export function needsStaffCheck(
  command: IntakeCommand,
  intake: ReportIntakeState,
  isReporter: boolean
): boolean {
  if (!isReporter) return true;
  if (command.kind !== 'close_report_intake') return intake.status === 'needs_admin_confirmation';
  return (
    command.closeMode?.kind === 'resolve_review' || command.closeMode?.kind === 'resolve_submission'
  );
}
