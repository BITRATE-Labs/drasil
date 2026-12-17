import { reportSummary } from './summary';
import { reportCloseModeSchema } from './commands';
import { IntentError } from '../delegation/intentPreconditions';
import { ActionDeniedError } from '../results';
import { workflowDefinitions, type HumanCommand, type WorkflowId } from '../delegation/commands';
import type { DelegatedAccess } from '../delegation/access';
import type {
  DelegatedPrincipal,
  IntentResolver,
  IntentResolution,
  ResolvedIntent,
} from '../delegation/types';
import { queuedCommandSchema } from '../requests/commands';
import { validateReportCaseTerminal } from './terminal';
import type { ReportCasePreparation } from './review';
import type { ResolvedIntakeChoice } from './delegation';
import type { PortableReportReview } from './reviewReference';
export interface ReportMessagePrecondition {
  readonly kind: 'report_message';
  readonly guildId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly targetUserId: string;
  readonly fingerprint: string;
}
export interface ReportResolutionResources {
  prepareSubmittedReportCaseOpen(reportId: string): Promise<ReportCasePreparation>;
  resolveIntakeChoice(reference: string): Promise<ResolvedIntakeChoice>;
  loadReview(reference: string): Promise<PortableReportReview | null>;
  message(input: {
    channelId: string;
    messageId: string;
    targetUserId: string;
  }): Promise<ReportMessagePrecondition | null>;
  detection(
    id: string
  ): Promise<{ guildId: string | null; targetUserId: string; reportId: string | null } | null>;
}

/** Quote user-controlled values as display data; never serialize runtime bindings. */

function requiresIntake(workflowId: WorkflowId, input: Record<string, unknown>): boolean {
  return (
    workflowId === 'confirm_intake_candidate' ||
    workflowId === 'reject_intake_candidates' ||
    (workflowId === 'close_report_intake' &&
      reportCloseModeSchema.safeParse(input.closeMode).data?.kind === 'resolve_review')
  );
}
function verifyChoice(
  workflowId: WorkflowId,
  input: Record<string, unknown>,
  guildId: string,
  principal: DelegatedPrincipal,
  choice: ResolvedIntakeChoice
): NonNullable<IntentResolution['bindings']> {
  if (choice.guildId !== guildId || choice.intakeId !== input.intakeId)
    throw new ActionDeniedError('binding_mismatch');
  if (
    workflowId === 'confirm_intake_candidate' &&
    (input.targetUserId === principal.userId ||
      input.targetUserId === choice.reporterId ||
      (!choice.adminReview && !choice.candidateIds.includes(String(input.targetUserId))))
  )
    throw new ActionDeniedError('confirmation_required');
  if (workflowId === 'reject_intake_candidates' && choice.adminReview)
    throw new ActionDeniedError('confirmation_required');
  if (workflowId === 'close_report_intake' && !choice.adminReview)
    throw new ActionDeniedError('stale_state');
  return {
    intakePrompt: {
      threadId: choice.threadId,
      promptMessageId: choice.promptMessageId,
      promptToken: choice.promptToken,
      expectedEvidenceRevision: choice.expectedEvidenceRevision,
    },
  };
}
async function submittedCase(
  workflowId: WorkflowId,
  command: Extract<HumanCommand, { kind: 'open_submitted_report_case' }>,
  principal: DelegatedPrincipal,
  resources: ReportResolutionResources,
  preconditions: IntentResolution['preconditions']
): Promise<Pick<IntentResolution, 'delivery' | 'preconditions'>> {
  let delivery: IntentResolution['delivery'];
  const prepared = await resources.prepareSubmittedReportCaseOpen(command.reportId);
  if (prepared.kind === 'denied') throw new ActionDeniedError(prepared.code);
  if (prepared.kind === 'ready') {
    delivery = { kind: 'queued', command: prepared.command };
    preconditions = prepared.precondition;
  } else
    delivery = {
      kind: 'report_case_terminal',
      outcome: validateReportCaseTerminal(
        { workflowId: workflowId, command, userId: principal.userId },
        prepared.outcome
      ),
    };
  return { delivery, preconditions };
}
async function messagePrecondition(
  command: Extract<HumanCommand, { kind: 'submit_message_report' }>,
  guildId: string,
  resources: ReportResolutionResources
): Promise<ReportMessagePrecondition> {
  const message = await resources.message(command);
  if (
    !message ||
    message.guildId !== guildId ||
    message.channelId !== command.channelId ||
    message.messageId !== command.messageId ||
    message.targetUserId !== command.targetUserId
  )
    throw new ActionDeniedError('binding_mismatch');
  return message;
}
async function reviewPrecondition(
  command: Extract<HumanCommand, { kind: 'review_uncertain_report_ban' }>,
  resources: ReportResolutionResources
): Promise<Extract<IntentResolution['preconditions'], { kind: 'report_ban_review' }>> {
  const review = await resources.loadReview(command.reviewReference);
  if (
    !review ||
    review.operationId !== command.operationId ||
    review.targetUserId !== command.targetUserId
  )
    throw new ActionDeniedError('stale_state');
  return {
    kind: 'report_ban_review' as const,
    operationId: command.operationId,
    reviewReference: command.reviewReference,
    expiresAt: review.expiresAt,
  };
}
async function boundDetection(
  eventId: string,
  command: Extract<HumanCommand, { detectionEventId: unknown }>,
  guildId: string,
  resources: ReportResolutionResources
): Promise<{ guildId: string | null; targetUserId: string; reportId: string | null }> {
  const detection = await resources.detection(eventId);
  if (
    !detection ||
    detection.guildId !== guildId ||
    detection.targetUserId !== command.targetUserId ||
    (command.kind === 'ban_observed_detection' &&
      command.subject.kind === 'report' &&
      detection.reportId !== command.subject.reportId)
  )
    throw new ActionDeniedError('binding_mismatch');
  return detection;
}

export function createReportIntentResolver(deps: {
  readonly access: DelegatedAccess;
  readonly resources: (
    principal: DelegatedPrincipal,
    guildId: string,
    previous?: ResolvedIntent
  ) => ReportResolutionResources;
}): IntentResolver {
  return {
    async resolve(principal, invocation, context): Promise<IntentResolution> {
      try {
        const workflow = workflowDefinitions.find(
          (w) =>
            w.id === invocation.workflowId &&
            ['reports', 'detections', 'reportReview'].includes(w.family)
        );
        if (!workflow) throw new ActionDeniedError('unsupported_report_workflow');
        const permission = await deps.access.authorizeWorkflowId(
          principal,
          invocation.guildId,
          workflow.id
        );
        if (permission.kind === 'denied') throw new ActionDeniedError(permission.reason);
        const resources = deps.resources(principal, invocation.guildId, context?.previous);
        const input = workflow.inputSchema.parse(invocation.input);
        let bindings: IntentResolution['bindings'];
        let candidateIds: readonly string[] = [];
        let preconditions: IntentResolution['preconditions'] = { kind: 'none' };
        let previewExpiresAt: Date | null = null;

        if (requiresIntake(workflow.id, input)) {
          const choice = await resources.resolveIntakeChoice(String(input.intakePromptReference));

          bindings = verifyChoice(workflow.id, input, invocation.guildId, principal, choice);

          candidateIds = choice.candidateIds;
          preconditions = choice.precondition;
        }
        const command = workflow.parseCommand(input, bindings);
        let delivery: IntentResolution['delivery'];
        if (command.kind === 'open_submitted_report_case') {
          ({ delivery, preconditions } = await submittedCase(
            workflow.id,
            command,
            principal,
            resources,
            preconditions
          ));
        } else
          delivery =
            workflow.delivery === 'direct'
              ? { kind: 'direct' }
              : { kind: 'queued', command: queuedCommandSchema.parse(command) };
        if (command.kind === 'submit_message_report') {
          preconditions = await messagePrecondition(command, invocation.guildId, resources);
        }
        if (command.kind === 'review_uncertain_report_ban') {
          preconditions = await reviewPrecondition(command, resources);
          previewExpiresAt = preconditions.expiresAt;
        }
        let relevantState: unknown = preconditions;
        if (
          workflow.family === 'detections' &&
          'detectionEventId' in command &&
          command.detectionEventId
        ) {
          relevantState = await boundDetection(
            command.detectionEventId,
            command,
            invocation.guildId,
            resources
          );
        }
        return {
          bindings,
          delivery,
          preconditions,
          relevantState,
          summary: reportSummary(command, delivery, candidateIds),
          previewExpiresAt,
        };
      } catch (error) {
        if (error instanceof ActionDeniedError) throw new IntentError(error.code);
        throw error;
      }
    },
  };
}
