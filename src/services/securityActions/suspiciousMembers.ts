import { type AutomaticModerationResponse } from '@drasil/application';

import { recordWorkflowOutcome } from '../../observability/langfuse';
import { GuildMember, Message } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import { DetectionType } from '../../repositories/types';
import { KickExecutionError } from '../UserModerationService';
import { withDetectionTestingMetadata } from '../../utils/detectionEventAccounting';
import type { SecurityActionDependencies } from './dependencies';
import { shouldAutoKickDetection, autoKickSuspiciousMember } from './automaticResponses';
import { handleSuspiciousMember } from './caseRouting';
import type { HoneypotRoleAssignmentContext } from './contracts';
import { ensureEntitiesExist, runModerationQueueTask } from './detectionRecords';

async function reportAutomaticFailure(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  error: unknown,
  ...source: [] | [Message | undefined]
): Promise<never> {
  const response: AutomaticModerationResponse =
    error instanceof KickExecutionError
      ? {
          action: 'kick',
          outcome: error.outcome,
          updatedAt: new Date().toISOString(),
          attention: 'required',
          caseId: null,
          failures: [{ step: error.step, code: error.code }],
        }
      : {
          action: 'restrict',
          outcome: 'failed',
          updatedAt: new Date().toISOString(),
          attention: 'required',
          caseId: null,
          failures: [{ step: 'persistence', code: 'persistence_failed' }],
        };
  console.error('Automatic moderation response failed', {
    requested_action: response.action,
    actual_outcome: response.outcome,
    failed_steps: response.failures.map((failure) => failure.step),
    failure_codes: response.failures.map((failure) => failure.code),
    detection_event_id: detectionResult.detectionEventId,
  });
  recordWorkflowOutcome({
    level: 'ERROR',
    statusMessage: 'response_incomplete',
    output: {
      verdict: detectionResult.label,
      actual_outcome: response.outcome,
    },
  });
  try {
    await deps.actions.recordAutomaticResponseFailure(member, detectionResult, response, ...source);
  } catch {
    const diagnostics = {
      code: 'persistence_failed',
      requested_action: response.action,
      actual_outcome: response.outcome,
      detection_event_id: detectionResult.detectionEventId,
    };
    console.error('Automatic response failure recording failed', diagnostics);
    recordWorkflowOutcome({
      level: 'ERROR',
      statusMessage: 'persistence_failed',
      output: diagnostics,
    });
  }
  throw error;
}

/**
 * Handle the response to a suspicious message
 *
 * @param member The guild member who sent the message
 * @param detectionResult The detection result from the orchestrator
 * @param sourceMessage The original message that triggered the detection
 * @returns Whether the action was successfully executed
 */
export async function handleSuspiciousMessage(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): Promise<boolean> {
  try {
    console.log(`Suspicious message detected for: ${member.user.tag} (${member.id})`);
    console.log(`Confidence: ${(detectionResult.confidence * 100).toFixed(2)}%`);
    if (await shouldAutoKickDetection(deps, member, detectionResult, 'message')) {
      return await autoKickSuspiciousMember(
        deps,
        member,
        detectionResult,
        sourceMessage,
        'message'
      );
    }
    return await handleSuspiciousMember(deps, member, detectionResult, { sourceMessage });
  } catch (error) {
    return reportAutomaticFailure(deps, member, detectionResult, error, sourceMessage);
  }
}

/**
 * Handle the response to a suspicious new join
 *
 * @param member The guild member who joined
 * @param detectionResult The detection result from the orchestrator
 * @returns Whether the action was successfully executed
 */
export async function handleSuspiciousJoin(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult
): Promise<boolean> {
  try {
    console.log(`Suspicious join detected for: ${member.user.tag} (${member.id})`);
    console.log(`Confidence: ${(detectionResult.confidence * 100).toFixed(2)}%`);
    if (await shouldAutoKickDetection(deps, member, detectionResult, 'join')) {
      return await autoKickSuspiciousMember(deps, member, detectionResult, undefined, 'join');
    }
    return await handleSuspiciousMember(deps, member, detectionResult, {
      automaticCaptchaForNewCase: true,
    });
  } catch (error) {
    return reportAutomaticFailure(deps, member, detectionResult, error);
  }
}

export async function openCaseForSuspiciousMessage(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): Promise<boolean> {
  try {
    console.log(`Opening case for: ${member.user.tag} (${member.id})`);
    console.log(`Confidence: ${(detectionResult.confidence * 100).toFixed(2)}%`);
    return await handleSuspiciousMember(deps, member, detectionResult, { sourceMessage });
  } catch (error) {
    console.error(`Failed to open case for ${member.user.tag}:`, error);
    throw error;
  }
}

export async function openCaseForSuspiciousJoin(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult
): Promise<boolean> {
  try {
    console.log(`Opening join case for: ${member.user.tag} (${member.id})`);
    console.log(`Confidence: ${(detectionResult.confidence * 100).toFixed(2)}%`);
    return await handleSuspiciousMember(deps, member, detectionResult, {
      automaticCaptchaForNewCase: true,
    });
  } catch (error) {
    console.error(`Failed to open join case for ${member.user.tag}:`, error);
    throw error;
  }
}

export async function handleHoneypotRoleAssignment(
  deps: SecurityActionDependencies,
  member: GuildMember,
  context: HoneypotRoleAssignmentContext
): Promise<boolean> {
  if (context.responseMode === 'off') {
    return false;
  }

  await ensureEntitiesExist(
    deps,
    member.guild.id,
    member.id,
    member.user.username,
    member.joinedAt?.toISOString()
  );

  // Capture before case creation. A later publication cannot opt an existing case into checks.
  const trapProtocolRevision =
    context.responseMode === 'restrict' && deps.captchaChallengeService
      ? await deps.captchaChallengeService.trapProtocolRevision(member.guild.id).catch(() => {
          console.warn('Trap-role rule unavailable. Leaving this case for staff.');
          return null;
        })
      : null;
  const roleLabel = context.roleName ? `${context.roleName} (${context.roleId})` : context.roleId;
  const detectionEvent = await deps.detectionEventsRepository.create({
    server_id: member.guild.id,
    user_id: member.id,
    detection_type: DetectionType.HONEYPOT_ROLE,
    confidence: 1.0,
    reasons: [`Configured honeypot role ${roleLabel} was assigned.`],
    detected_at: new Date(),
    metadata: withDetectionTestingMetadata(
      {
        type: 'honeypot_role',
        roleId: context.roleId,
        roleName: context.roleName,
        responseMode: context.responseMode,
      },
      'server'
    ),
  });
  const detectionResult: DetectionResult = {
    label: 'SUSPICIOUS',
    confidence: 1.0,
    reasons: [`Configured honeypot role ${roleLabel} was assigned.`],
    triggerSource: DetectionType.HONEYPOT_ROLE,
    triggerContent: `Honeypot role <@&${context.roleId}> assigned`,
    detectionEventId: detectionEvent.id,
  };

  if (context.responseMode === 'record_only') {
    return true;
  }

  if (context.responseMode === 'notify_only') {
    const notification = await deps.notificationManager.upsertObservedDetectionNotification(
      member,
      detectionResult
    );
    if (notification) {
      await runModerationQueueTask(
        deps,
        `mirror honeypot observed alert ${detectionEvent.id} to the live moderation queue`,
        (moderationQueueService) =>
          moderationQueueService.upsertObservedAlertMirrorById(detectionEvent.id)
      );
    }
    return true;
  }

  return await handleSuspiciousMember(deps, member, detectionResult, {
    entitiesAlreadyEnsured: true,
    trapProtocolRevision,
  });
}
