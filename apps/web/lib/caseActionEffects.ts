import type { CaseWorkspaceData } from './moderationWorkspaceTypes';

export const caseMaintenanceActions = [
  'refresh_notification',
  'repair_thread',
  'create_thread',
  'reopen_case',
  'sync_existing_ban',
] as const;

// A pass is evidence about a check, never proof of restored access or an absence of reports.
export function pendingTrapReview({
  detail,
  protocolSource,
  membership,
  report,
}: CaseWorkspaceData) {
  const check = detail.captchaChallenge;
  if (
    detail.status !== 'pending' ||
    detail.caseKind !== 'standard' ||
    check?.requestSource !== 'automatic_trap_role' ||
    check.status !== 'passed'
  )
    return null;
  if (protocolSource === 'report' || report) {
    return {
      restore: false,
      summary: 'Review the report before deciding whether to restore access.',
    };
  }
  if (protocolSource !== 'trap') return null;
  if (check.passEffect === 'verify_trap_only') {
    return {
      restore: false,
      summary: 'The case is still open. Check the latest activity before taking action.',
    };
  }
  if (check.passEffect !== 'evidence_only') return null;
  const restricted = detail.presenceState === 'in_server' && membership?.caseRoleActive === true;
  return {
    restore: restricted,
    summary: restricted
      ? 'This member is still restricted after receiving a trap role. Check for other reports before restoring access.'
      : 'Staff review this check before closing the case.',
  };
}

/** Effects are member-wide in UserModerationService, even from one selected case. */
const roleEffect = 'Drasil will lift case restrictions and try to restore eligible roles.';

export function verificationEffect(compromisedAccount: boolean): string {
  const decision = compromisedAccount
    ? 'Confirm account recovery, release quarantine and verify'
    : 'Verify';
  return `${decision} all open cases for this member on this server. ${roleEffect}`;
}

export const closeCaseEffect = `Close all open cases for this member on this server without verifying them. ${roleEffect} Account recovery restrictions stay in place.`;
