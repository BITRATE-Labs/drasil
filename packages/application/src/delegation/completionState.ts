import type { HumanCommand } from './commands';
import type { ActionCompletion } from './types';

function hasIncompleteContainment(command: HumanCommand, raw: Record<string, unknown>): boolean {
  return (
    (command.kind === 'quarantine_compromised_account' && raw.parked === false) ||
    (command.kind === 'ban_case_user_with_message_cleanup' &&
      raw.banned === true &&
      raw.case_finalized === false)
  );
}

export function hasPartialEffects(
  command: HumanCommand,
  raw: Record<string, unknown>,
  family: string | undefined
): boolean {
  return (
    (family === 'reports' && raw.status === 'submitted' && raw.statusRecorded === false) ||
    [
      'delete_failed_count',
      'evidence_failed_count',
      'permission_denied_count',
      'failed_role_removals',
      'failed_threads',
      'failed_writes',
      'failed',
    ].some((key) => typeof raw[key] === 'number' && raw[key] > 0) ||
    (family === 'captcha' && raw.delivered === false) ||
    (family === 'setup' && typeof raw.report_instructions_error === 'string') ||
    hasIncompleteContainment(command, raw)
  );
}

export function completionState(
  status: string | undefined,
  queueCleanupStatus: string | undefined,
  partial: boolean
): ActionCompletion['state'] {
  if (status === 'ban_outcome_unknown' || status === 'uncertain') return 'uncertain';
  if (
    status === 'banned_updates_pending' ||
    status === 'incomplete' ||
    status === 'partial' ||
    queueCleanupStatus === 'failed' ||
    partial
  )
    return 'partial';
  if (status === 'failed' || status === 'create_failed' || status === 'activation_failed')
    return 'failed';
  return status === 'denied' ? 'denied' : 'completed';
}
