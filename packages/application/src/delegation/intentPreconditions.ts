import type { HumanCommand, WorkflowDefinition } from './commands';
import type {
  DelegatedPrincipal,
  IntentInvocation,
  IntentPreconditions,
  IntentRecord,
  IntentResolution,
} from './types';

export class IntentError extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterSeconds?: number
  ) {
    super(code);
    this.name = 'IntentError';
  }
}
/** Admission budget for exact human-visible summaries shared by every approval surface. */
export const INTENT_SUMMARY_BYTES = 16_384;
export function assertIntentSummary(summary: string): void {
  if (!summary.trim()) throw new IntentError('summary_required');
  if (Buffer.byteLength(JSON.stringify(summary), 'utf8') > INTENT_SUMMARY_BYTES)
    throw new IntentError('summary_too_large');
}

export function assertIntentBinding(
  principal: DelegatedPrincipal,
  intent: Pick<IntentRecord, 'userId' | 'clientId' | 'connectionId' | 'grantVersion'>
): void {
  if (
    principal.userId !== intent.userId ||
    principal.clientId !== intent.clientId ||
    principal.connectionId !== intent.connectionId ||
    principal.grantVersion !== intent.grantVersion
  )
    throw new IntentError('binding_mismatch');
}

export function boundPreviewExpiry(
  command: HumanCommand,
  precondition: IntentPreconditions
): Date | null {
  switch (command.kind) {
    case 'execute_case_message_deletion':
    case 'ban_case_user_with_message_cleanup':
      if (
        precondition.kind !== 'cleanup_preview' ||
        precondition.jobId !== command.jobId ||
        precondition.jobId !== command.previewReference.jobId ||
        precondition.generation !== command.previewReference.generation
      )
        throw new IntentError('preview_required');
      return precondition.expiresAt;
    case 'quarantine_compromised_account':
      if (
        precondition.kind !== 'quarantine_preview' ||
        precondition.requestId !== command.previewReference.requestId ||
        !precondition.fingerprint
      )
        throw new IntentError('preview_required');
      return precondition.expiresAt;
    case 'review_uncertain_report_ban':
      if (
        precondition.kind !== 'report_ban_review' ||
        precondition.operationId !== command.operationId ||
        precondition.reviewReference !== command.reviewReference
      )
        throw new IntentError('preview_required');
      return precondition.expiresAt;
    default:
      return null;
  }
}

export function validateSetupBinding(
  workflow: WorkflowDefinition,
  command: HumanCommand,
  invocation: IntentInvocation,
  resolution: IntentResolution
): void {
  if (
    workflow.confirmationRule === 'exact_settings_diff' &&
    resolution.preconditions.kind !== 'setup' &&
    !(
      command.kind === 'apply_case_role_lockdown' &&
      resolution.preconditions.kind === 'restriction_plan'
    )
  )
    throw new IntentError('setup_state_required');
  if (
    resolution.preconditions.kind === 'setup' &&
    resolution.preconditions.approvedState.guild_id !== invocation.guildId
  )
    throw new IntentError('binding_mismatch');
}
