import { metadataToRecord } from './postgresValues';
import {
  getEffectiveCaptchaMethod,
  type CaseAction,
  type CasePresenceState,
} from '@drasil/contracts';
import { filterCaseKindActions } from './caseActionEligibility';
import { type CaseSummaryRow } from './activeCaseRows';

const ACTIONS_BY_PRESENCE_STATE: Partial<Record<CasePresenceState, CaseAction[]>> = {
  banned: ['view_history', 'sync_existing_ban'],
  kicked: ['view_history'],
  left_or_removed: ['view_history', 'ban_by_id', 'close_no_action'],
  unknown: ['view_history', 'ban_by_id', 'close_no_action'],
};

const PENDING_IN_SERVER_ACTIONS = [
  ['view_history', 'verify_user', 'kick_user', 'ban_user', 'close_no_action'],
  ['view_history', 'verify_user', 'kick_user', 'ban_user'],
] as const satisfies readonly (readonly CaseAction[])[];

const ACCOUNT_QUARANTINE_ACTIONS_BY_STATE = [
  [[], ['quarantine_compromised_account']],
  [[], []],
] as const satisfies readonly (readonly (readonly CaseAction[])[])[];

const THREAD_REPAIR_ACTIONS_BY_STATE = [
  [['create_thread'], ['repair_thread']],
  [[], []],
] as const satisfies readonly (readonly (readonly CaseAction[])[])[];

export function resolvePresenceState(row: CaseSummaryRow): CasePresenceState {
  const metadata = metadataToRecord(row.metadata);
  if (row.latest_outcome_type === 'banned') {
    return 'banned';
  }
  if (row.latest_outcome_type === 'kicked') {
    return 'kicked';
  }
  if (
    row.latest_outcome_type === 'member_left' ||
    metadata.membership_state === 'left_or_removed'
  ) {
    return 'left_or_removed';
  }
  if (!row.member_user_id) {
    return 'unknown';
  }
  return 'in_server';
}

export function resolveAllowedActions(
  row: CaseSummaryRow,
  presenceState: CasePresenceState
): CaseAction[] {
  if (row.status !== 'pending') {
    const actions: CaseAction[] =
      presenceState === 'in_server' ? ['view_history', 'reopen_case'] : ['view_history'];
    return appendCaptchaActions(row, appendRefreshNotificationAction(row, actions), presenceState);
  }

  if (row.attention_state === 'parked') {
    const actions: CaseAction[] =
      presenceState === 'in_server'
        ? ['view_history', 'verify_user', 'kick_user', 'ban_user']
        : ['view_history', 'ban_by_id'];
    return appendRefreshNotificationAction(row, actions);
  }

  const presenceActions = ACTIONS_BY_PRESENCE_STATE[presenceState];
  if (presenceActions) {
    return appendCaptchaActions(
      row,
      appendRefreshNotificationAction(row, resolveCaseKindActions(row, presenceActions)),
      presenceState
    );
  }

  const parkedIndex = 0;
  const quarantineEnabledIndex = Number(
    metadataToRecord(row.server_settings).account_quarantine_enabled === true
  ) as 0 | 1;
  const actions = resolveCaseKindActions(row, [
    ...PENDING_IN_SERVER_ACTIONS[parkedIndex],
    ...ACCOUNT_QUARANTINE_ACTIONS_BY_STATE[parkedIndex][quarantineEnabledIndex],
  ]);
  const actionsWithNotification = appendRefreshNotificationAction(row, actions);
  const threadPresentIndex = Number(Boolean(row.thread_id)) as 0 | 1;
  actionsWithNotification.push(...THREAD_REPAIR_ACTIONS_BY_STATE[parkedIndex][threadPresentIndex]);
  return appendCaptchaActions(row, actionsWithNotification, presenceState);
}

function resolveCaseKindActions(row: CaseSummaryRow, actions: readonly CaseAction[]): CaseAction[] {
  return filterCaseKindActions({ caseKind: row.case_kind }, actions);
}

function appendRefreshNotificationAction(
  row: CaseSummaryRow,
  actions: readonly CaseAction[]
): CaseAction[] {
  const actionList = [...actions];
  if (row.notification_message_id && !actionList.includes('refresh_notification')) {
    actionList.push('refresh_notification');
  }
  return actionList;
}

function appendCaptchaBypassAction(row: CaseSummaryRow, actions: CaseAction[]): CaseAction[] {
  if (
    row.captcha_status === 'pending' ||
    row.captcha_status === 'failed' ||
    row.captcha_status === 'expired'
  ) {
    actions.push('bypass_captcha');
  }
  return actions;
}

function appendCaptchaActions(
  row: CaseSummaryRow,
  actions: CaseAction[],
  presenceState: CasePresenceState
): CaseAction[] {
  if (row.case_kind === 'compromised_account' || row.status !== 'pending') {
    return actions;
  }
  const settings = metadataToRecord(row.server_settings);
  const mode = getEffectiveCaptchaMethod(settings) === 'none' ? 'off' : settings.captcha_mode;
  if (mode !== 'manual' && mode !== 'suspicious_join') {
    return appendCaptchaBypassAction(row, actions);
  }
  if (presenceState !== 'in_server') {
    return appendCaptchaBypassAction(row, actions);
  }
  if (!row.captcha_status) {
    actions.push('challenge_user');
    return actions;
  }
  if (row.captcha_status === 'pending') {
    if (row.captcha_delivery_error_code) {
      actions.push('retry_captcha');
    }
    actions.push('bypass_captcha');
    return actions;
  }
  if (row.captcha_status === 'failed' || row.captcha_status === 'expired') {
    actions.push('retry_captcha', 'bypass_captcha');
    return actions;
  }
  if (row.captcha_status === 'bypassed') {
    actions.push('retry_captcha');
  } else if (row.captcha_status === 'cancelled') {
    actions.push('retry_captcha');
  }
  return actions;
}
