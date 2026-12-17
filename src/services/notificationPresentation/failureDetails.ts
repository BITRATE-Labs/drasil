import {
  readAutomaticModerationResponse,
  formatAutomaticModerationResponse,
} from '@drasil/application';
import { CASE_STAFF_ROUTING_METADATA_KEY } from '../ThreadManager';
import { getVerificationActionFailures } from '../../utils/verificationActionFailures';
import { truncateEmbedFieldValue } from './fields';

type VerificationFailure = ReturnType<typeof getVerificationActionFailures>[number];

function failureLabel(failure: VerificationFailure): string {
  const action =
    failure.action === 'persistence'
      ? 'Case update failed'
      : failure.action === 'notification'
        ? 'Notification delivery failed'
        : failure.action === 'case_role' || failure.action === 'restrict'
          ? 'Case role assignment failed'
          : failure.action === 'private_evidence_thread'
            ? 'Admin evidence thread setup failed'
            : failure.action === 'role_quarantine'
              ? 'Role quarantine attempt failed'
              : 'Case thread setup failed';
  return action;
}

function threadFailureGuidance(message: string): string | null {
  // Retain text matching for shipped action-failure records; new failures use safe codes.
  if (
    message === 'membership_screening_pending' ||
    message.includes('pending discord membership screening/onboarding')
  ) {
    return 'Member must complete server screening, then run case repair. Moderator actions remain available.';
  } else if (
    message === 'parent_channel_access_denied' ||
    message.includes('cannot currently view parent channel')
  ) {
    return 'Member cannot view the case channel. Check case-role channel permissions, then run case repair.';
  } else if (
    message === 'parent_channel_access_pending' ||
    message.includes("not propagated the user's parent-channel access yet")
  ) {
    return 'Discord channel access may still be updating. Run case repair shortly.';
  } else if (
    message === 'parent_channel_access_unverified' ||
    message.includes('parent-channel access could not be verified')
  ) {
    return 'Check bot and member access to the case channel, then run case repair.';
  }
  return null;
}

function failureGuidance(failure: VerificationFailure): string {
  const message = failure.message.toLowerCase();
  const canRepairCase =
    failure.action === 'thread' || failure.action === 'case_role' || failure.action === 'restrict';
  if (failure.action === 'thread') {
    const guidance = threadFailureGuidance(message);
    if (guidance) return guidance;
  }
  if (
    message === 'missing_permissions' ||
    message === 'missing_access' ||
    message.includes('missing permissions') ||
    message.includes('missing access') ||
    message.includes('missing thread permissions')
  ) {
    return canRepairCase
      ? 'If unresolved, check bot permissions and role hierarchy, then run case repair.'
      : 'Check bot permissions and role hierarchy.';
  }
  return canRepairCase
    ? 'If unresolved, check bot logs, then run case repair.'
    : 'Check bot logs for details.';
}

export function formatVerificationActionFailureFieldValue(metadata: unknown): string | null {
  const failures = getVerificationActionFailures(metadata);
  const response = readAutomaticModerationResponse(metadata);
  const kickSummary =
    response?.action === 'kick' && response.failures.length
      ? formatAutomaticModerationResponse(response)
      : null;
  if (failures.length === 0 && !kickSummary) {
    return null;
  }

  const value = failures
    .slice(-3)
    .map((failure) => {
      const timestamp = Math.floor(new Date(failure.at).getTime() / 1000);
      const action = failureLabel(failure);
      const summary = failureGuidance(failure);
      const when = Number.isFinite(timestamp) ? ` <t:${timestamp}:R>` : '';
      return `**${action}**${when}\n${summary}`;
    })
    .join('\n\n');

  return [kickSummary, value, 'Case saved.'].filter(Boolean).join('\n\n');
}

function describeRestriction(record: Record<string, unknown>, restore: unknown): string {
  const status = formatUnknownValue(record.status);
  const mode = formatUnknownValue(record.mode);
  const removedCount = formatUnknownValue(record.removed_role_count);
  const plannedCount = formatUnknownValue(record.planned_role_count);
  const skippedCount = formatUnknownValue(record.skipped_role_count);
  const failedCount = formatUnknownValue(record.failed_removal_count);
  return !restore &&
    status === 'quarantined' &&
    mode === 'on' &&
    removedCount &&
    removedCount === plannedCount &&
    skippedCount === '0' &&
    failedCount === '0'
    ? `Active · ${removedCount} ${removedCount === '1' ? 'role' : 'roles'} removed`
    : `Case role: ${status}${mode ? ` (${mode})` : ''}; removed ${removedCount || '0'} of ${plannedCount || '0'} planned role(s), skipped ${skippedCount || '0'}, failed ${failedCount || '0'}.`;
}

function describeRestore(record: Record<string, unknown>): string {
  const status = formatUnknownValue(record.status);
  const restoredCount = formatUnknownValue(record.restored_role_count);
  const attemptedCount = formatUnknownValue(record.attempted_role_count);
  const skippedCount = formatUnknownValue(record.skipped_role_count);
  const failedCount = formatUnknownValue(record.failed_restore_count);
  return `Restore: ${status}; restored ${restoredCount || '0'} of ${attemptedCount || '0'} role(s), skipped ${skippedCount || '0'}, failed ${failedCount || '0'}.`;
}

export function formatRoleQuarantineFieldValue(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }

  const roleQuarantine = (metadata as Record<string, unknown>).role_quarantine;
  if (!roleQuarantine || typeof roleQuarantine !== 'object' || Array.isArray(roleQuarantine)) {
    return null;
  }

  const lines: string[] = [];
  const restriction = (roleQuarantine as Record<string, unknown>).restriction;
  if (restriction && typeof restriction === 'object' && !Array.isArray(restriction)) {
    const record = restriction as Record<string, unknown>;
    lines.push(describeRestriction(record, (roleQuarantine as Record<string, unknown>).restore));
  }

  const restore = (roleQuarantine as Record<string, unknown>).restore;
  if (restore && typeof restore === 'object' && !Array.isArray(restore)) {
    const record = restore as Record<string, unknown>;
    lines.push(describeRestore(record));
  }

  if (lines.length === 0) {
    return null;
  }

  return truncateEmbedFieldValue(lines.join('\n'));
}

function formatUnknownValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value.toString();
  }
  return '';
}

export function formatCaseStaffRoutingWarningFieldValue(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }

  const routing = (metadata as Record<string, unknown>)[CASE_STAFF_ROUTING_METADATA_KEY];
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) {
    return null;
  }

  const warnings = (routing as { warnings?: unknown }).warnings;
  if (!Array.isArray(warnings) || warnings.length === 0) {
    return null;
  }

  return truncateEmbedFieldValue(
    warnings
      .filter((warning): warning is string => typeof warning === 'string' && warning.length > 0)
      .slice(-3)
      .map((warning) => `Warning: ${warning}`)
      .join('\n')
  );
}
