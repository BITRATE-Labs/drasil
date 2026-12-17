import {
  readAutomaticModerationResponse,
  type AutomaticModerationResponse,
} from '@drasil/application';
import { recordWorkflowOutcome } from '../../observability/langfuse';
import { GuildMember, User } from 'discord.js';
import { type DetectionEvent, VerificationEvent } from '../../repositories/types';
import {
  appendVerificationActionFailure,
  clearVerificationActionFailures,
  getVerificationActionFailures,
  getVerificationActionFailureCode,
  type VerificationActionFailureKind,
} from '../../utils/verificationActionFailures';
import type { SecurityActionDependencies } from './dependencies';

export async function recordVerificationActionFailure(
  deps: SecurityActionDependencies,
  verificationEvent: VerificationEvent,
  action: VerificationActionFailureKind,
  error?: unknown,
  operation: string = action
): Promise<VerificationEvent> {
  const code = getVerificationActionFailureCode(action, error);
  const diagnostics = {
    operation,
    code,
    case_id: verificationEvent.id,
    detection_event_id: verificationEvent.detection_event_id,
    error_kind: error instanceof Error ? 'error' : 'non_error',
  };
  console.error('Case action failed', diagnostics);
  recordWorkflowOutcome({
    level: action === 'persistence' || action === 'notification' ? 'ERROR' : 'WARNING',
    statusMessage: code,
    output: { failed_step: action, ...diagnostics },
  });
  const updatedMetadata = appendVerificationActionFailure(
    clearVerificationActionFailures(verificationEvent.metadata, [action]),
    {
      action,
      message: code,
      at: new Date().toISOString(),
    }
  );

  const fallbackEvent = {
    ...verificationEvent,
    metadata: updatedMetadata as VerificationEvent['metadata'],
  };

  try {
    const updatedEvent = await deps.verificationEventRepository.patchMetadata(
      verificationEvent.id,
      { action_failures: updatedMetadata.action_failures ?? [] }
    );

    return updatedEvent ?? fallbackEvent;
  } catch (recordError) {
    console.error('Case failure persistence failed', {
      operation: 'record_action_failure',
      code: 'persistence_failed',
      case_id: verificationEvent.id,
      error_kind: recordError instanceof Error ? 'error' : 'non_error',
    });
    return fallbackEvent;
  }
}

type ResponseStep = AutomaticModerationResponse['failures'][number]['step'];

function stepForAction(action: VerificationActionFailureKind): ResponseStep {
  return action === 'case_role' || action === 'restrict' || action === 'role_quarantine'
    ? 'role'
    : action === 'thread' || action === 'private_evidence_thread'
      ? 'thread'
      : action;
}

function repairedResponse(
  response: AutomaticModerationResponse,
  confirmedSteps: readonly ResponseStep[]
): AutomaticModerationResponse {
  const failures = response.failures.filter((failure) => !confirmedSteps.includes(failure.step));
  return {
    ...response,
    failures,
    attention:
      failures.length ||
      (response.action === 'kick' &&
        (response.outcome === 'pending' || response.outcome === 'unknown'))
        ? response.attention
        : 'resolved',
    updatedAt: new Date().toISOString(),
  };
}

async function repairSourceResponses(
  deps: SecurityActionDependencies,
  sources: DetectionEvent[],
  verificationEvent: VerificationEvent,
  confirmedSteps: readonly ResponseStep[]
): Promise<void> {
  for (const source of sources) {
    const sourceResponse = readAutomaticModerationResponse(source.metadata);
    if (sourceResponse?.caseId !== verificationEvent.id) continue;
    await deps.detectionEventsRepository.patchMetadata(
      source.id,
      {
        automatic_moderation_response: repairedResponse(sourceResponse, confirmedSteps),
      },
      sourceResponse
    );
  }
}

function hasRepairableFailure(
  verificationEvent: VerificationEvent,
  actions: readonly VerificationActionFailureKind[],
  response: ReturnType<typeof readAutomaticModerationResponse>,
  sources: DetectionEvent[]
): boolean {
  const repairedSteps = actions.map(stepForAction);
  return (
    getVerificationActionFailures(verificationEvent.metadata).some((failure) =>
      actions.includes(failure.action)
    ) ||
    response?.failures.some((failure) => repairedSteps.includes(failure.step)) ||
    sources.some((source) => {
      const saved = readAutomaticModerationResponse(source.metadata);
      return (
        saved?.caseId === verificationEvent.id &&
        saved.failures.some((failure) => repairedSteps.includes(failure.step))
      );
    })
  );
}

export async function clearResolvedVerificationActionFailures(
  deps: SecurityActionDependencies,
  verificationEvent: VerificationEvent,
  actions: readonly VerificationActionFailureKind[]
): Promise<VerificationEvent> {
  let fallbackEvent = verificationEvent;
  try {
    const updatedMetadata = clearVerificationActionFailures(verificationEvent.metadata, actions);
    const response = readAutomaticModerationResponse(verificationEvent.metadata);
    const sources = await deps.detectionEventsRepository.findByVerificationEventId(
      verificationEvent.id
    );
    if (
      verificationEvent.detection_event_id &&
      !sources.some((source) => source.id === verificationEvent.detection_event_id)
    ) {
      const source = await deps.detectionEventsRepository.findById(
        verificationEvent.detection_event_id
      );
      if (source) sources.push(source);
    }
    if (!hasRepairableFailure(verificationEvent, actions, response, sources))
      return verificationEvent;
    const remainingSteps = getVerificationActionFailures(updatedMetadata).map((failure) =>
      stepForAction(failure.action)
    );
    const confirmedSteps = actions
      .map(stepForAction)
      .filter((step) => !remainingSteps.includes(step));
    if (response) {
      Object.assign(updatedMetadata, {
        automatic_moderation_response: repairedResponse(response, confirmedSteps),
      });
    }
    fallbackEvent = {
      ...verificationEvent,
      metadata: updatedMetadata as VerificationEvent['metadata'],
    };

    const updatedEvent = await deps.verificationEventRepository.patchMetadata(
      verificationEvent.id,
      {
        action_failures: updatedMetadata.action_failures ?? [],
        ...(response
          ? { automatic_moderation_response: updatedMetadata.automatic_moderation_response }
          : {}),
      },
      { expectedRepairState: verificationEvent.metadata }
    );
    if (!updatedEvent)
      return (
        (await deps.verificationEventRepository.findById(verificationEvent.id)) ?? verificationEvent
      );

    await repairSourceResponses(deps, sources, verificationEvent, confirmedSteps);
    return updatedEvent;
  } catch (error) {
    console.error(
      `Failed to clear resolved action failures for verification event ${verificationEvent.id}; continuing repair flow:`,
      error
    );
    return fallbackEvent;
  }
}

export function hasVerificationActionFailure(
  verificationEvent: VerificationEvent,
  action: VerificationActionFailureKind
): boolean {
  return getVerificationActionFailures(verificationEvent.metadata).some(
    (failure) => failure.action === action
  );
}

export async function tryApplyCaseRole(
  deps: SecurityActionDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  moderator?: User
): Promise<VerificationEvent> {
  try {
    const applied = moderator
      ? await deps.userModerationService.applyCaseRole(member, moderator)
      : await deps.userModerationService.applyCaseRole(member);
    if (!applied) {
      throw new Error(`Failed to apply case role to ${member.user.tag}`);
    }
    const refreshed =
      (await deps.verificationEventRepository.findById(verificationEvent.id)) ?? verificationEvent;
    return clearResolvedVerificationActionFailures(deps, refreshed, ['case_role', 'restrict']);
  } catch (error) {
    return recordVerificationActionFailure(deps, verificationEvent, 'case_role', error);
  }
}

export function requireModerationSuccess(
  succeeded: boolean,
  action: string,
  member: GuildMember
): void {
  if (!succeeded) {
    throw new Error(`Failed to ${action} user ${member.user.tag}`);
  }
}
