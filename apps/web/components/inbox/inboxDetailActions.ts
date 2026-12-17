import type { ModerationInboxAction } from '@drasil/contracts';
import { recordLabel } from '@/components/cases/caseRecordLabel';
import type { ConfirmedActionDescriptor } from '@/components/workspace/actions/ConfirmedAction';
import { filterCaseKindActions } from '@/lib/caseActionEligibility';
import { closeCaseEffect, pendingTrapReview, verificationEffect } from '@/lib/caseActionEffects';
import type { WorkspaceItemDetail } from '@/lib/moderationWorkspaceTypes';
import type { WorkspaceActions, WorkspaceMutation } from '@/lib/workspaceActionTypes';

export const routineCaseActions: readonly ModerationInboxAction[] = [
  'verify_user',
  'close_no_action',
  'kick_user',
  'ban_user',
];
export function actionTone(action: ModerationInboxAction): ConfirmedActionDescriptor['tone'] {
  switch (action) {
    case 'verify_user':
      return 'positive';
    case 'kick_user':
      return 'warning';
    case 'ban_user':
    case 'ban_by_id':
      return 'danger';
    default:
      return 'neutral';
  }
}
// Specialized preview/generation-bound controls are composed by the later case-tool controller.
export function detailActions(detail: WorkspaceItemDetail): readonly ModerationInboxAction[] {
  switch (detail.kind) {
    case 'case':
      return filterCaseKindActions(detail.data.detail, [
        ...routineCaseActions,
        'ban_by_id',
        'sync_existing_ban',
        'refresh_notification',
        'repair_thread',
        'create_thread',
        'reopen_case',
      ]);
    case 'submitted_report':
      return ['open_case', 'mark_actioned', 'dismiss_no_action', 'mark_false_positive', 'ban_user'];
    case 'observed_alert':
      return [
        'acknowledge',
        'open_case',
        'dismiss_no_action',
        'mark_false_positive',
        'kick_user',
        'ban_user',
      ];
    case 'report_attention':
    case 'support_attention':
      return detail.item.queueItemId ? ['acknowledge'] : [];
    case 'pending_screening':
      return [];
  }
}
export const advancedTools: Partial<
  Record<ModerationInboxAction, { label: string; description: string }>
> = {
  refresh_notification: {
    label: 'Update Discord alert',
    description:
      'Refresh the status and buttons on the existing staff alert in Discord. The case stays as it is.',
  },
  repair_thread: {
    label: 'Repair case thread',
    description:
      'Restore access to the verification thread or create a replacement. Drasil may reapply the case role and send the member a verification prompt.',
  },
  create_thread: {
    label: 'Create case thread',
    description:
      'Set up the verification thread for this member. Drasil may reapply the case role and send a verification prompt.',
  },
};

interface ActionCopy {
  readonly label: string;
  readonly description: string;
}
const fixedCopy: Partial<Record<ModerationInboxAction, ActionCopy>> = {
  ...advancedTools,
  kick_user: {
    label: 'Kick member',
    description:
      'They’ll be removed from this server and their open cases here will close. They can rejoin with an invite.',
  },
  ban_user: {
    label: 'Ban member',
    description:
      'Once banned, they can’t rejoin this server. Drasil will close their open cases here. Deleting their messages is a separate action.',
  },
  ban_by_id: {
    label: 'Ban by ID',
    description:
      'The ban prevents them from rejoining, even if they’ve already left. Drasil will close their open cases here. Deleting their messages is a separate action.',
  },
  open_case: {
    label: 'Create case',
    description: 'Create a moderation case and apply the configured case role.',
  },
  close_no_action: { label: 'Close case', description: closeCaseEffect },
  mark_false_positive: {
    label: 'Mark false positive',
    description: 'Record this detection or report as a false positive.',
  },
  mark_actioned: {
    label: 'Mark handled',
    description: 'Close this report and record that a moderator already took action.',
  },
};
function verificationLabel(detail: WorkspaceItemDetail) {
  if (detail.kind === 'case') {
    if (detail.data.detail.caseKind === 'compromised_account') return 'Verify and release';
    if (pendingTrapReview(detail.data)?.restore) return 'Restore access';
  }
  return 'Verify member';
}
function acknowledgmentLabel(detail: WorkspaceItemDetail) {
  if (detail.kind === 'observed_alert') return 'Acknowledge response';
  return detail.item.sourceMetadata?.identityReview
    ? 'Acknowledge review'
    : detail.item.sourceMetadata?.attentionCleanupPending
      ? 'Retry acknowledgment cleanup'
      : 'Acknowledge reply';
}
function acknowledgmentEffect(detail: WorkspaceItemDetail) {
  if (detail.kind === 'observed_alert')
    return 'Record that staff has seen this response. This does not change the recorded action outcome.';
  if (detail.item.sourceMetadata?.identityReview)
    return 'Record that staff has seen this review. The review remains open until resolved.';
  return `Clear this reply from the attention queue. The conversation remains available in Discord.${detail.kind === 'support_attention' && detail.subtype !== 'support_reply' ? ' This does not establish account recovery or release quarantine.' : ''}`;
}
function dismissalLabel(detail: WorkspaceItemDetail) {
  return detail.kind === 'submitted_report'
    ? 'Dismiss report'
    : detail.kind === 'observed_alert' && detail.automaticResponse
      ? 'Close alert'
      : 'Dismiss alert';
}
function dismissalEffect(detail: WorkspaceItemDetail) {
  return detail.kind === 'observed_alert' && detail.automaticResponse
    ? 'Finish reviewing this alert. Its recorded outcome and failed steps stay in history.'
    : 'Close this record without taking moderation action.';
}
export function actionCopy(action: ModerationInboxAction, detail: WorkspaceItemDetail): ActionCopy {
  const fixed = fixedCopy[action];
  if (fixed) return fixed;
  switch (action) {
    case 'verify_user':
      return {
        label: verificationLabel(detail),
        description: verificationEffect(
          detail.kind === 'case' && detail.data.detail.caseKind === 'compromised_account'
        ),
      };
    case 'acknowledge':
      return { label: acknowledgmentLabel(detail), description: acknowledgmentEffect(detail) };
    case 'dismiss_no_action':
      return { label: dismissalLabel(detail), description: dismissalEffect(detail) };
    default: {
      const label = recordLabel(action);
      const description =
        action === 'sync_existing_ban'
          ? 'Update this case from the existing Discord ban.'
          : action === 'reopen_case'
            ? 'Reopen this moderation case.'
            : label;
      return { label: label.replace(/^./, (letter) => letter.toUpperCase()), description };
    }
  }
}

function isCaseAction(action: ModerationInboxAction) {
  return (
    action === 'verify_user' ||
    action === 'kick_user' ||
    action === 'ban_user' ||
    action === 'ban_by_id' ||
    action === 'sync_existing_ban' ||
    action === 'refresh_notification' ||
    action === 'repair_thread' ||
    action === 'create_thread' ||
    action === 'reopen_case' ||
    action === 'close_no_action'
  );
}
function isReportAction(action: ModerationInboxAction) {
  return (
    action === 'open_case' ||
    action === 'ban_user' ||
    action === 'mark_actioned' ||
    action === 'dismiss_no_action' ||
    action === 'mark_false_positive'
  );
}
function isAlertAction(action: ModerationInboxAction) {
  return (
    action === 'open_case' ||
    action === 'kick_user' ||
    action === 'ban_user' ||
    action === 'dismiss_no_action' ||
    action === 'mark_false_positive'
  );
}
export function bindAction(
  detail: WorkspaceItemDetail,
  action: ModerationInboxAction,
  actions: WorkspaceActions
): WorkspaceMutation | null {
  const guildId = detail.item.guildId;
  switch (detail.kind) {
    case 'case':
      if (isCaseAction(action))
        return (form) =>
          actions.caseAction({ guildId, caseId: detail.item.sourceId, action }, form);
      return null;
    case 'submitted_report':
      if (isReportAction(action))
        return (form) =>
          actions.reportAction({ guildId, reportId: detail.item.sourceId, action }, form);
      return null;
    case 'observed_alert':
      if (action === 'acknowledge' && detail.item.queueItemId) {
        const queueItemId = detail.item.queueItemId;
        return (form) => actions.attentionAction({ guildId, queueItemId }, form);
      }
      if (isAlertAction(action))
        return (form) =>
          actions.observedAction({ guildId, detectionId: detail.item.sourceId, action }, form);
      return null;
    case 'report_attention':
    case 'support_attention': {
      const queueItemId = detail.item.queueItemId;
      return action === 'acknowledge' && queueItemId
        ? (form) => actions.attentionAction({ guildId, queueItemId }, form)
        : null;
    }
    case 'pending_screening':
      return null;
  }
}

function attentionReviewAllowed(detail: WorkspaceItemDetail, action: ModerationInboxAction) {
  if (
    detail.kind === 'report_attention' &&
    action === 'acknowledge' &&
    detail.item.sourceMetadata?.identityReview
  ) {
    const phase = detail.intake.identityReview?.phase;
    return phase !== 'acknowledged' && phase !== 'resolved';
  }
  return true;
}
export function isAllowed(detail: WorkspaceItemDetail, action: ModerationInboxAction): boolean {
  if (
    !detail.policy.allowedActions.includes(action) ||
    !detail.item.allowedActions.includes(action)
  )
    return false;
  if (detail.kind === 'case')
    return (
      detail.policy.canQueueCaseActions &&
      detail.data.detail.allowedActions.some((value) => value === action)
    );
  if (detail.kind === 'submitted_report')
    return (
      (action !== 'open_case' || detail.policy.canOpenReportCases) &&
      detail.report.allowedActions.some((value) => value === action)
    );
  if (detail.kind === 'observed_alert')
    return action === 'acknowledge' || detail.policy.canQueueCaseActions;
  return attentionReviewAllowed(detail, action);
}
export function decisionRequirements(detail: WorkspaceItemDetail, action: ModerationInboxAction) {
  const proof =
    action === 'ban_user' || action === 'kick_user' || action === 'ban_by_id'
      ? detail.policy.decisionProofs?.[action]
      : undefined;
  return {
    fields: proof ? [{ name: 'decisionProof', value: proof }] : undefined,
    reasonRequired:
      action === 'kick_user'
        ? detail.policy.kickReasonRequired
        : action === 'ban_user' || action === 'ban_by_id'
          ? detail.policy.banReasonRequired
          : false,
  };
}
