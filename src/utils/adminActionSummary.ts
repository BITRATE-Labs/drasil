import { systemActorLabel } from '@drasil/application';
import { AdminActionType, type AdminAction } from '../repositories/types';

const CAPTCHA_SYSTEM_ACTOR_ID = 'drasil:captcha';
const CAPTCHA_SYSTEM_ACTOR_LABEL = 'Drasil browser check';

const actionLabels = new Map<AdminActionType, string>([
  [AdminActionType.VERIFY, '✅ Verified'],
  [AdminActionType.REJECT, '❌ Rejected'],
  [AdminActionType.BAN, '🔨 Banned'],
  [AdminActionType.KICK, '👢 Kicked'],
  [AdminActionType.CLOSE_NO_ACTION, 'Closed with no action'],
  [AdminActionType.REOPEN, '🔄 Verification reopened'],
  [AdminActionType.CREATE_THREAD, '📝 Verification thread created'],
  [AdminActionType.OPEN_CASE, '📝 Verification case opened'],
  [AdminActionType.RESTRICT, '🔒 Case role applied'],
  [AdminActionType.LIFT_RESTRICTION, '🔓 Case role removed'],
  [AdminActionType.DISMISS, 'Dismissed'],
  [AdminActionType.FALSE_POSITIVE, 'Marked false positive'],
  [AdminActionType.UNDO_OBSERVED_ACTION, 'Observed alert action undone'],
  [AdminActionType.ROLE_GATE_CLEANUP, 'Role gate cleanup'],
  [AdminActionType.QUARANTINE_COMPROMISED_ACCOUNT, 'Compromised account quarantined'],
]);
type ActionDisplay = 'summary' | 'history';

function actionLabel(type: AdminActionType, display: ActionDisplay): string {
  if (display === 'history') {
    if (type === AdminActionType.KICK) return 'Kicked';
    if (type === AdminActionType.QUARANTINE_COMPROMISED_ACCOUNT)
      return '🔒 Compromised account quarantined';
    if (type === AdminActionType.UNDO_OBSERVED_ACTION || type === AdminActionType.ROLE_GATE_CLEANUP)
      return 'Action taken';
  }
  return actionLabels.get(type) ?? 'Action taken';
}

export function formatAdminActionSummary(
  action: AdminAction,
  display: ActionDisplay,
  includeMarkdown = true
): string {
  const timestamp = new Date(action.action_at).toLocaleString();
  const systemLabel =
    action.admin_id === CAPTCHA_SYSTEM_ACTOR_ID
      ? CAPTCHA_SYSTEM_ACTOR_LABEL
      : systemActorLabel(action.admin_id);
  const adminMention =
    systemLabel ?? (includeMarkdown ? `<@${action.admin_id}>` : `@${action.admin_id}`);
  const indent = display === 'history' ? '  ' : '';
  let summary = `${actionLabel(action.action_type, display)} by ${adminMention} at ${timestamp}`;
  if (action.previous_status && action.new_status && action.previous_status !== action.new_status) {
    summary += `\n${indent}Status changed from ${action.previous_status} to ${action.new_status}`;
  }

  if (action.notes) {
    summary += `\n${indent}Notes: ${action.notes}`;
  }

  return summary;
}
