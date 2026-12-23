import {
  hasAuthority,
  MANAGE_GUILD,
  MODERATE_MEMBERS,
  BAN_MEMBERS,
  KICK_MEMBERS,
} from '../authorization';
import { evaluateCasePolicy } from './policy';
import type { RoleGateResolutionResult } from './roleGate';
import { STALE_CASE_ACTOR_ID, type ActionContext } from '../context';
import type { ActionResult, ActionDenialCode } from '../results';
import type { BoundCaseCommand, CaseCommand } from './commands';
import type {
  CaseDependencies,
  CaseState,
  ExpectedCaseRevision,
  CaseWorkflowInput,
  CaseWorkflows,
  CaseOpenResult,
  CaseRepairResult,
  CaseRefreshResult,
} from './ports';

type BooleanCaseKind = Exclude<
  CaseCommand['kind'],
  | 'open_admin_case'
  | 'repair_active_case'
  | 'refresh_case_notification'
  | 'close_case_no_action'
  | 'sync_existing_ban'
  | 'verify_case_user'
>;
type BooleanCaseOutcome = {
  [K in BooleanCaseKind]: { readonly kind: K; readonly succeeded: boolean };
}[BooleanCaseKind];

export type CaseOutcome =
  | {
      readonly kind: 'verify_case_user';
      readonly succeeded: boolean;
      readonly roleGateResult?: RoleGateResolutionResult;
    }
  | {
      readonly kind: 'open_admin_case';
      readonly result: CaseOpenResult & { readonly sourceMessageFetched?: boolean };
    }
  | { readonly kind: 'repair_active_case'; readonly result: CaseRepairResult }
  | { readonly kind: 'refresh_case_notification'; readonly result: CaseRefreshResult }
  | {
      readonly kind: 'close_case_no_action';
      readonly count: number;
      readonly roleGateResult?: RoleGateResolutionResult;
      /** The case closed but the role gate could not be previewed, so it was not applied. */
      readonly roleGateUnconfirmed?: true;
    }
  | { readonly kind: 'sync_existing_ban'; readonly count: number }
  | BooleanCaseOutcome;
export interface CaseActions {
  execute(
    context: ActionContext,
    command: CaseCommand,
    expectedCase?: ExpectedCaseRevision
  ): Promise<ActionResult<CaseOutcome>>;
}
export function caseRequiredPermissions(
  command: Pick<CaseCommand, 'kind'> & { readonly intent?: string }
): bigint {
  return (command.kind === 'repair_active_case' && command.intent === 'administrator_repair') ||
    command.kind === 'refresh_case_notification' ||
    command.kind === 'manual_flag_user'
    ? 0n
    : command.kind === 'open_admin_case'
      ? command.intent === 'native_case_open'
        ? MODERATE_MEMBERS
        : MANAGE_GUILD
      : command.kind === 'kick_case_user' || command.kind === 'kick_user'
        ? KICK_MEMBERS
        : command.kind === 'ban_user' ||
            command.kind === 'ban_case_user' ||
            command.kind === 'ban_case_user_by_id' ||
            command.kind === 'sync_existing_ban'
          ? BAN_MEMBERS
          : MANAGE_GUILD | MODERATE_MEMBERS;
}

async function authorizeCase(
  deps: CaseDependencies,
  context: ActionContext,
  command: CaseCommand
): Promise<ActionDenialCode | null> {
  if (context.actor.kind !== 'user') return authorizeSystemCase(context, command);
  if (command.kind === 'close_case_no_action' && command.automation) return 'binding_mismatch';
  const actor = await deps.authority.loadFresh(context.guildId, context.actor.userId);
  if (!actor || !actor.present) return 'actor_unavailable';
  if (actor.guildId !== context.guildId || actor.userId !== context.actor.userId)
    return 'binding_mismatch';
  if (!hasAuthority(actor, caseRequiredPermissions(command))) return 'permission_denied';
  if (
    (command.kind === 'ban_user' || command.kind === 'kick_user') &&
    command.targetUserId === context.actor.userId
  )
    return 'permission_denied';

  return null;
}

// The inactivity policy may only close a case, and only with its automation record.
function authorizeSystemCase(
  context: ActionContext,
  command: CaseCommand
): ActionDenialCode | null {
  const allowed =
    context.actor.kind === 'system' &&
    context.actor.purpose === 'stale_case_dismissal' &&
    command.kind === 'close_case_no_action' &&
    command.automation !== undefined;
  if (allowed) return null;
  return 'permission_denied';
}

function matchesExpectedCase(state: CaseState, expected?: ExpectedCaseRevision): boolean {
  return !expected || (state.id === expected.caseId && state.case_revision === expected.revision);
}

async function validateActiveCase(
  deps: CaseDependencies,
  context: ActionContext,
  command: BoundCaseCommand,
  state: CaseState,
  expectedCase?: ExpectedCaseRevision
): Promise<ActionDenialCode | null> {
  if (command.kind !== 'refresh_case_notification' && command.kind !== 'reopen_case') {
    if (state.status !== 'pending') return 'stale_state';
    const active = await deps.repository.findActive(context.guildId, command.targetUserId);
    if (active?.id !== command.caseId || !matchesExpectedCase(active, expectedCase))
      return 'stale_state';
  }
  if (command.kind === 'reopen_case') {
    const active = await deps.repository.findActive(context.guildId, command.targetUserId);
    if (state.status === 'pending' || active?.status === 'pending') return 'stale_state';
  }
  if (
    (command.kind === 'close_case_no_action' && state.case_kind === 'compromised_account') ||
    (command.kind === 'repair_active_case' && state.attention_state === 'parked')
  )
    return 'stale_state';
  return null;
}

async function validateCaseState(
  deps: CaseDependencies,
  context: ActionContext,
  command: CaseCommand,
  expectedCase?: ExpectedCaseRevision
): Promise<ActionDenialCode | null> {
  if (expectedCase && (!('caseId' in command) || command.caseId !== expectedCase.caseId))
    return 'binding_mismatch';
  if ('caseId' in command) {
    const state = await deps.repository.findById(command.caseId);
    if (!state || state.server_id !== context.guildId || state.user_id !== command.targetUserId)
      return 'binding_mismatch';
    if (!matchesExpectedCase(state, expectedCase)) return 'stale_state';

    return validateActiveCase(deps, context, command, state, expectedCase);
  }

  return null;
}

async function validateCaseReferences(
  deps: CaseDependencies,
  context: ActionContext,
  command: CaseCommand
): Promise<ActionDenialCode | null> {
  if ('detectionEventId' in command && command.detectionEventId) {
    const detection = await deps.repository.findDetection(command.detectionEventId);
    if (
      !detection ||
      detection.server_id !== context.guildId ||
      detection.user_id !== command.targetUserId ||
      (command.kind === 'open_case_from_observed_detection' &&
        command.reportId !== null &&
        command.reportId !== detection.reportId)
    )
      return 'binding_mismatch';
  }
  if ('selectedMessage' in command && command.selectedMessage) {
    const source = await deps.repository.findSourceMessage(
      command.selectedMessage.channelId,
      command.selectedMessage.messageId
    );
    if (source && (source.guildId !== context.guildId || source.userId !== command.targetUserId))
      return 'binding_mismatch';
  }

  return null;
}

function caseEnforcementReason(
  source: string,
  action: 'ban' | 'kick',
  reason: string | undefined
): string {
  if (reason) return reason;
  if (source === 'web') return `No reason provided for web ${action} action.`;
  return action === 'ban'
    ? 'Banned by moderator during verification'
    : 'Kicked by moderator during verification';
}

async function executeMemberWorkflow(
  deps: CaseDependencies,
  input: CaseWorkflowInput,
  command: Exclude<CaseCommand, BoundCaseCommand>,
  reason: string | undefined
): Promise<CaseOutcome> {
  switch (command.kind) {
    case 'ban_user':
      return {
        kind: command.kind,
        succeeded: await deps.workflows.ban({
          ...input,
          reason:
            reason ||
            (command.intent === 'slash_command'
              ? 'No reason provided'
              : 'Banned by moderator action'),
          detectionEventId: undefined,
        }),
      };
    case 'kick_user':
      return {
        kind: command.kind,
        succeeded: await deps.workflows.kick({
          ...input,
          reason: reason || 'Kicked by moderator action',
          detectionEventId: undefined,
        }),
      };
    case 'open_admin_case':
      return {
        kind: command.kind,
        result: await deps.workflows.openAdmin({
          ...input,
          reason,
          source: command.selectedMessage
            ? {
                source: 'message_context_case',
                source_channel_id: command.selectedMessage.channelId,
                source_message_id: command.selectedMessage.messageId,
              }
            : undefined,
        }),
      };
    case 'open_case_from_observed_detection':
      return {
        kind: command.kind,
        succeeded: await deps.workflows.openObserved({
          ...input,
          detectionEventId: command.detectionEventId,
        }),
      };
    case 'manual_flag_user':
      return {
        kind: command.kind,
        succeeded: await deps.workflows.manualFlag({ ...input, reason }),
      };
  }
}

function closeInput(
  input: CaseWorkflowInput,
  command: Extract<CaseCommand, { kind: 'close_case_no_action' }>
): Parameters<CaseWorkflows['closeNoAction']>[0] {
  const bound = { ...input, caseId: command.caseId };
  return command.automation ? { ...bound, automation: command.automation } : bound;
}

// System actors carry no per-attempt confirmation; their authority is the purpose itself.
async function confirmationVerified(
  deps: CaseDependencies,
  context: ActionContext,
  command: CaseCommand
): Promise<boolean> {
  if (context.actor.kind === 'system' || !caseNeedsConfirmation(command)) return true;
  return deps.confirmations.verify(context, command);
}

function workflowActorId(context: ActionContext): string {
  return context.actor.kind === 'user' ? context.actor.userId : STALE_CASE_ACTOR_ID;
}

async function executeCaseWorkflow(
  deps: CaseDependencies,
  input: CaseWorkflowInput,
  command: CaseCommand,
  reason: string | undefined,
  expectedCase?: ExpectedCaseRevision
): Promise<CaseOutcome> {
  if (!('caseId' in command)) return executeMemberWorkflow(deps, input, command, reason);

  switch (command.kind) {
    case 'verify_case_user':
      return {
        kind: command.kind,
        succeeded: await deps.workflows.verify({ ...input, caseId: command.caseId }),
      };
    case 'close_case_no_action':
      return {
        kind: command.kind,
        count: await deps.workflows.closeNoAction(closeInput(input, command)),
      };
    case 'sync_existing_ban':
      return {
        kind: command.kind,
        count: await deps.workflows.syncExistingBan({ ...input, caseId: command.caseId }),
      };
    case 'repair_active_case':
      return {
        kind: command.kind,
        result: await deps.workflows.repair({ ...input, caseId: command.caseId }),
      };
    case 'reopen_case':
      return {
        kind: command.kind,
        succeeded: await deps.workflows.reopen({ ...input, caseId: command.caseId }),
      };
    case 'refresh_case_notification':
      return {
        kind: command.kind,
        result: await deps.workflows.refresh({ ...input, caseId: command.caseId }),
      };
    case 'kick_case_user':
    case 'ban_case_user':
    case 'ban_case_user_by_id': {
      const action = command.kind === 'kick_case_user' ? 'kick' : 'ban';
      const request = {
        ...input,
        caseId: command.caseId,
        expectedCase,
        reason: caseEnforcementReason(input.sourceSurface, action, reason),
        detectionEventId: command.detectionEventId ?? undefined,
      };
      if (command.kind === 'kick_case_user')
        return { kind: command.kind, succeeded: await deps.workflows.kick(request) };
      if (command.kind === 'ban_case_user')
        return { kind: command.kind, succeeded: await deps.workflows.ban(request) };
      return { kind: command.kind, succeeded: await deps.workflows.banById(request) };
    }

    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
}

export function caseNeedsConfirmation(command: Pick<CaseCommand, 'kind'>): boolean {
  return command.kind !== 'repair_active_case' && command.kind !== 'refresh_case_notification';
}

function roleGateAction(
  outcome: CaseOutcome
):
  | { outcome: Extract<CaseOutcome, { kind: 'verify_case_user' }>; action: 'verify' }
  | { outcome: Extract<CaseOutcome, { kind: 'close_case_no_action' }>; action: 'close_no_action' }
  | null {
  if (outcome.kind === 'verify_case_user' && outcome.succeeded)
    return { outcome, action: 'verify' } as const;
  if (outcome.kind === 'close_case_no_action' && outcome.count > 0)
    return { outcome, action: 'close_no_action' } as const;
  return null;
}

function trimmedReason(command: CaseCommand): string | undefined {
  return 'reason' in command ? command.reason?.trim() || undefined : undefined;
}

// Reached only when the role gate was not applied after a workflow.
function markUnconfirmedRoleGate(outcome: CaseOutcome, roleGateConfigured: boolean): CaseOutcome {
  return roleGateConfigured && outcome.kind === 'close_case_no_action' && outcome.count > 0
    ? { ...outcome, roleGateUnconfirmed: true }
    : outcome;
}

export function createCaseActions(deps: CaseDependencies): CaseActions {
  return {
    async execute(context, command, expectedCase): Promise<ActionResult<CaseOutcome>> {
      // Consume per-attempt evidence even when fresh policy or authority later denies execution.
      const confirmed = await confirmationVerified(deps, context, command);
      const authorityDenial = await authorizeCase(deps, context, command);
      if (authorityDenial) return { kind: 'denied', code: authorityDenial };
      const stateDenial = await validateCaseState(deps, context, command, expectedCase);
      if (stateDenial) return { kind: 'denied', code: stateDenial };
      const referenceDenial = await validateCaseReferences(deps, context, command);
      if (referenceDenial) return { kind: 'denied', code: referenceDenial };
      const policy = await deps.settings.loadFresh(context.guildId);

      const reason = trimmedReason(command);

      const policyDenial = evaluateCasePolicy(command, policy);
      if (policyDenial) return { kind: 'denied', code: policyDenial };
      if (!confirmed) return { kind: 'denied', code: 'confirmation_required' };
      const input = {
        guildId: context.guildId,
        actorId: workflowActorId(context),
        targetUserId: command.targetUserId,
        sourceSurface: context.source,
      };
      const bound = 'caseId' in command ? { ...input, caseId: command.caseId } : input;
      const roleGatePreview =
        (command.kind === 'verify_case_user' || command.kind === 'close_case_no_action') &&
        deps.roleGate
          ? await deps.roleGate.preview(bound).catch(() => null)
          : null;
      const outcome = await executeCaseWorkflow(deps, input, command, reason, expectedCase);

      const resolution = roleGateAction(outcome);
      if (deps.roleGate && roleGatePreview && resolution) {
        const roleGateResult = await deps.roleGate.apply(bound, resolution.action, roleGatePreview);

        return { kind: 'outcome', outcome: { ...resolution.outcome, roleGateResult } };
      }
      return { kind: 'outcome', outcome: markUnconfirmedRoleGate(outcome, Boolean(deps.roleGate)) };
    },
  };
}
