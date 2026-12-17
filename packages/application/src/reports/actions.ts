import { isRetryableReportSubmission } from './intakeState';
import {
  hasAuthority,
  hasStaffAuthority,
  MODERATION_PERMISSIONS,
  type AuthorityFacts,
} from '../authorization';
import type { ActionContext } from '../context';
import type { ActionResult } from '../results';
import { reportCommandSchema, type ReportCommand } from './commands';
import type {
  ReportCloseResult,
  ReportDependencies,
  ReportIntakeState,
  ReportSubmissionResult,
} from './ports';
export type ReportOutcome =
  | {
      kind: 'submit_user_report';
      status: Exclude<ReportSubmissionResult['status'], 'failed'>;
      result: Exclude<ReportSubmissionResult, { status: 'failed' }>;
    }
  | {
      kind: 'submit_message_report';
      status: 'submitted';
      result: { status: 'submitted' };
    }
  | {
      kind: 'start_report_intake';
      status: 'opened' | 'existing' | 'create_failed' | 'activation_failed';
      intake: ReportIntakeState | null;
      threadUrl?: string;
    }
  | {
      kind: 'close_report_intake';
      status: 'closed' | 'busy' | 'not_closed';
      result: ReportCloseResult;
      intake: ReportIntakeState;
      archived?: boolean;
    }
  | {
      kind: 'confirm_intake_candidate';
      status: 'submitted' | 'not_confirmed';
      message: string;
      targetUserId?: string;
      statusRecorded?: boolean;
    }
  | {
      kind: 'reject_intake_candidates';
      status: 'rejected' | 'not_rejected';
      result: { rejected: boolean; message: string };
    };
export interface ReportActions {
  execute(context: ActionContext, command: ReportCommand): Promise<ActionResult<ReportOutcome>>;
}

type IntakeCommand = Extract<ReportCommand, { intakeId: string }>;
type CloseCommand = Extract<IntakeCommand, { kind: 'close_report_intake' }>;
type CandidateCommand = Exclude<IntakeCommand, CloseCommand>;
type ReportDenial = Extract<ActionResult<ReportOutcome>, { kind: 'denied' }>;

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

function validateClosure(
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

function validatePrompt(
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

function validateCandidate(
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

function needsStaffCheck(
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

export function createReportActions(deps: ReportDependencies): ReportActions {
  async function staff(context: ActionContext, currentFacts?: AuthorityFacts): Promise<boolean> {
    if (context.actor.kind !== 'user') return false;
    const facts =
      currentFacts ?? (await deps.authority.loadFresh(context.guildId, context.actor.userId));
    if (
      !facts?.present ||
      facts.guildId !== context.guildId ||
      facts.userId !== context.actor.userId
    )
      return false;
    if (hasAuthority(facts, MODERATION_PERMISSIONS)) return true;
    const settings = await deps.settings.loadFresh(context.guildId);
    return hasStaffAuthority(facts, settings.staffRoleIds);
  }
  async function start(context: ActionContext, channelId: string): Promise<ReportOutcome> {
    const existing = await deps.intakes.findOpen(context);
    if (existing) {
      // A repair failure must not hide the already-created private thread.
      const activated = existing.threadId
        ? await deps.threads
            .activate(
              context,
              existing.threadId,
              existing.id,
              existing.staged ? 'resume_staged' : 'resume'
            )
            .catch(() => false)
        : false;
      return {
        kind: 'start_report_intake',
        status: activated ? 'existing' : 'activation_failed',
        intake: existing,
      };
    }
    const thread = await deps.threads.create(context, channelId);
    if (!thread) return { kind: 'start_report_intake', status: 'create_failed', intake: null };
    let activationAttempted = false;
    try {
      const intake = await deps.intakes.open(context, channelId, thread.id);
      // Admission may succeed even if Discord's response is lost; never delete after this point.
      activationAttempted = true;
      const activated = await deps.threads.activate(context, thread.id, intake.id);
      if (!activated) {
        return { kind: 'start_report_intake', status: 'activation_failed', intake };
      }
      await deps.threads.notifyOpened(context, thread.id, intake.id);
      return { kind: 'start_report_intake', status: 'opened', intake, threadUrl: thread.url };
    } finally {
      if (!activationAttempted) await deps.threads.deleteFailed(thread.id);
    }
  }
  async function confirm(
    context: ActionContext,
    command: Extract<ReportCommand, { kind: 'confirm_intake_candidate' }>,
    isStaff: boolean
  ): Promise<ActionResult<ReportOutcome>> {
    const confirmation = await deps.intakes.confirm(context, command, isStaff);
    if (!confirmation.confirmed || !confirmation.reason)
      return {
        kind: 'outcome',
        outcome: { kind: command.kind, status: 'not_confirmed', message: confirmation.message },
      };
    const current = await deps.intakes.load(command.intakeId);
    if (
      !current ||
      current.guildId !== context.guildId ||
      current.confirmedTargetUserId !== command.targetUserId ||
      current.claimed
    )
      return { kind: 'denied', code: 'stale_state' };
    const submission = await deps.submissions.confirmed(context, current, confirmation);
    if (submission.status === 'failed') throw submission.error;
    if (submission.status !== 'submitted') return { kind: 'denied', code: 'stale_state' };
    const statusRecorded = await deps.intakes.markSubmitted(context, current).catch(() => false);
    await deps.threads.notifySubmitted(context, current, {
      promptMessageId: command.promptMessageId,
      statusRecorded,
      targetUsername: submission.targetUsername,
    });
    return {
      kind: 'outcome',
      outcome: {
        kind: command.kind,
        status: 'submitted',
        targetUserId: current.confirmedTargetUserId,
        statusRecorded,
        message: statusRecorded
          ? 'Report submitted.'
          : "Report submitted. Drasil couldn't record its final status. Please ask a moderator to review this thread.",
      },
    };
  }

  async function closeIntake(
    context: ActionContext,
    command: CloseCommand,
    intake: ReportIntakeState,
    isStaff: boolean
  ): Promise<ActionResult<ReportOutcome>> {
    const denied = validateClosure(context, command, intake, isStaff);
    if (denied) return denied;
    if (intake.claimed)
      return {
        kind: 'outcome',
        outcome: {
          kind: command.kind,
          status: 'busy',
          intake,
          result: {
            closed: false,
            message: 'A report action is already in progress. Please try again later.',
          },
        },
      };
    const thread = await deps.threads.prepareClose(context, intake);
    const result = await deps.intakes.close(context, intake, isStaff, command);
    const claimed = !result.closed && (await deps.intakes.load(intake.id))?.claimed === true;
    const closed = result.closed ? await thread.finish(result) : null;
    return {
      kind: 'outcome',
      outcome: {
        kind: command.kind,
        status: result.closed ? 'closed' : claimed ? 'busy' : 'not_closed',
        result: {
          ...result,
          ...(closed ? { message: closed.message } : {}),
        },
        intake,
        ...(closed ? { archived: closed.archived } : {}),
      },
    };
  }

  async function confirmFreshTarget(
    context: ActionContext,
    command: Extract<ReportCommand, { kind: 'confirm_intake_candidate' }>,
    isStaff: boolean
  ): Promise<ActionResult<ReportOutcome>> {
    const target = await deps.authority.loadFresh(context.guildId, command.targetUserId);
    if (
      !target?.present ||
      target.guildId !== context.guildId ||
      target.userId !== command.targetUserId
    )
      return { kind: 'denied', code: 'stale_state' };
    return confirm(context, command, isStaff);
  }

  async function decideCandidate(
    context: ActionContext,
    command: CandidateCommand,
    intake: ReportIntakeState,
    isStaff: boolean
  ): Promise<ActionResult<ReportOutcome>> {
    const invalid = validatePrompt(command, intake, isStaff);
    if (invalid) return invalid;
    if (
      intake.staged &&
      (command.expectedEvidenceRevision !== intake.evidenceRevision ||
        intake.presentationRevision !== intake.evidenceRevision)
    )
      return { kind: 'denied', code: 'stale_state' };
    if (context.actor.kind !== 'user') return { kind: 'denied', code: 'permission_denied' };
    const denied = validateCandidate(context.actor.userId, command, intake, isStaff);
    if (denied) return denied;
    const actor = await deps.authority.loadFresh(context.guildId, context.actor.userId);
    if (
      !actor?.present ||
      actor.guildId !== context.guildId ||
      actor.userId !== context.actor.userId
    )
      return { kind: 'denied', code: 'actor_unavailable' };
    if (isStaff && !(await staff(context, actor)))
      return { kind: 'denied', code: 'permission_denied' };
    if (command.kind === 'confirm_intake_candidate')
      return confirmFreshTarget(context, command, isStaff);
    const result = await deps.intakes.reject(context, command, isStaff);
    return {
      kind: 'outcome',
      outcome: {
        kind: command.kind,
        status: result.rejected ? 'rejected' : 'not_rejected',
        result,
      },
    };
  }

  async function intakeAction(
    context: ActionContext,
    command: IntakeCommand
  ): Promise<ActionResult<ReportOutcome>> {
    const intake = await deps.intakes.load(command.intakeId);
    if (!intake || intake.guildId !== context.guildId)
      return { kind: 'denied', code: 'binding_mismatch' };
    const isReporter = context.actor.kind === 'user' && intake.reporterId === context.actor.userId;
    const isStaff = needsStaffCheck(command, intake, isReporter) && (await staff(context));
    if (!isReporter && !isStaff) return { kind: 'denied', code: 'permission_denied' };

    if (command.kind === 'close_report_intake')
      return closeIntake(context, command, intake, isStaff);
    return decideCandidate(context, command, intake, isStaff);
  }

  async function submit(
    context: ActionContext,
    command: Extract<ReportCommand, { kind: 'submit_user_report' | 'submit_message_report' }>,
    actorId: string
  ): Promise<ActionResult<ReportOutcome>> {
    if (command.targetUserId === actorId) return { kind: 'denied', code: 'permission_denied' };
    if (
      context.guildId !== '0' &&
      (await deps.settings.loadFresh(context.guildId)).reasonRequired &&
      !command.reason?.trim()
    )
      return { kind: 'denied', code: 'reason_required' };
    if (command.kind === 'submit_user_report') {
      const result = await deps.submissions.user(context, command);
      if (result.status === 'failed') throw result.error;
      return { kind: 'outcome', outcome: { kind: command.kind, status: result.status, result } };
    }
    const result = await deps.submissions.message(context, command);
    if (result.status === 'failed') throw result.error;
    return { kind: 'outcome', outcome: { kind: command.kind, status: result.status, result } };
  }

  return {
    async execute(context, input): Promise<ActionResult<ReportOutcome>> {
      const parsed = reportCommandSchema.safeParse(input);
      if (!parsed.success || context.actor.kind !== 'user')
        return { kind: 'denied', code: 'permission_denied' };
      const command = parsed.data;
      if ('intakeId' in command) return intakeAction(context, command);
      if (command.kind !== 'submit_message_report') {
        const facts = await deps.authority.loadFresh(context.guildId, context.actor.userId);
        if (!facts?.present) return { kind: 'denied', code: 'actor_unavailable' };
        if (facts.guildId !== context.guildId || facts.userId !== context.actor.userId)
          return { kind: 'denied', code: 'binding_mismatch' };
      }
      if (command.kind === 'start_report_intake')
        return { kind: 'outcome', outcome: await start(context, command.channelId) };
      return submit(context, command, context.actor.userId);
    },
  };
}
