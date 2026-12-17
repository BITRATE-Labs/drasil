import { metadataToRecord } from '../../utils/metadataRecord';
import {
  readAutomaticModerationResponse,
  type AutomaticModerationResponse,
} from '@drasil/application';
import { withObservation, recordWorkflowOutcome } from '../../observability/langfuse';
import { GuildMember, Message } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import {
  AdminActionType,
  CaseAttentionState,
  DetectionType,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { KickExecutionError } from '../UserModerationService';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import {
  appendVerificationActionFailure,
  getVerificationActionFailures,
} from '../../utils/verificationActionFailures';
import { getConfidenceBucket } from '../../utils/analyticsHelpers';
import type { SecurityActionDependencies } from './dependencies';
import {
  ensureEntitiesExist,
  ensureDetectionEventId,
  captureMemberAnalytics,
  runModerationQueueTask,
} from './detectionRecords';
import { requireModerationSuccess } from './actionFailures';

const AUTO_KICK_DEFAULT_REASON =
  'Suspected compromised account: high-confidence scam activity detected by Drasil.';

export async function shouldAutoKickDetection(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  source: 'message' | 'join'
): Promise<boolean> {
  if (detectionResult.triggerSource === DetectionType.REJOIN_AFTER_KICK) {
    return false;
  }

  const server = await deps.serverRepository.findByGuildId(member.guild.id);
  const settings = getDetectionResponseSettings(server?.settings ?? {});
  const sourceEnabled =
    source === 'message'
      ? settings.messageDetectionAutoKickEnabled
      : settings.joinDetectionAutoKickEnabled;

  return (
    sourceEnabled && detectionResult.confidence * 100 >= settings.autoKickMinConfidenceThreshold
  );
}

export async function autoKickSuspiciousMember(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  sourceMessage: Message | undefined,
  source: 'message' | 'join' | 'report_intake'
): Promise<boolean> {
  return withObservation('apply-outcome', 'tool', async (): Promise<boolean> => {
    const actor = deps.client.user;
    if (!actor) {
      throw new Error('Cannot auto-kick without an authenticated bot user.');
    }

    await ensureEntitiesExist(
      deps,
      member.guild.id,
      member.id,
      member.user.username,
      member.joinedAt?.toISOString()
    );

    const detectionEventId = await ensureDetectionEventId(
      deps,
      member,
      detectionResult,
      sourceMessage
    );
    const detection = await deps.detectionEventsRepository.findById(detectionEventId);
    if (!detection) {
      const diagnostics = {
        code: 'detection_record_unavailable',
        requested_action: 'kick',
        actual_outcome: 'not_attempted',
        detection_event_id: detectionEventId,
      };
      console.error('Automatic kick detection precondition failed', diagnostics);
      recordWorkflowOutcome({
        level: 'ERROR',
        statusMessage: diagnostics.code,
        output: diagnostics,
      });
      return false;
    }
    if (readAutomaticModerationResponse(detection.metadata)) return false;
    let response: Extract<AutomaticModerationResponse, { action: 'kick' }> = {
      action: 'kick',
      outcome: 'pending',
      updatedAt: new Date().toISOString(),
      failures: [],
      attention: 'required',
      caseId: null,
    };
    const claimed = await deps.detectionEventsRepository.claimObservedAction(detectionEventId, {
      observed_action: AdminActionType.KICK,
      observed_action_by: actor.id,
      observed_action_at: response.updatedAt,
      automatic_moderation_response: response,
    });
    if (!claimed) return false;
    const persistResponse = async (): Promise<void> => {
      response = { ...response, updatedAt: new Date().toISOString() };
      if (
        !(await deps.detectionEventsRepository.patchMetadata(detectionEventId, {
          automatic_moderation_response: response,
        }))
      )
        throw new Error('Could not persist automatic kick outcome.');
    };
    try {
      const activeVerificationEvent =
        await deps.verificationEventRepository.findActiveByUserAndServer(
          member.id,
          member.guild.id
        );
      const kicked = await deps.userModerationService.kickUser(
        member,
        AUTO_KICK_DEFAULT_REASON,
        actor,
        detectionEventId,
        {
          beforeSend: async (): Promise<void> => undefined,
          acknowledged: async (): Promise<void> => {
            response = { ...response, outcome: 'kicked' };
            await persistResponse();
          },
        }
      );
      requireModerationSuccess(kicked, 'kick', member);

      if (!activeVerificationEvent) {
        await deps.adminActionService.recordAction({
          server_id: member.guild.id,
          user_id: member.id,
          admin_id: actor.id,
          verification_event_id: null,
          detection_event_id: detectionEventId,
          action_type: AdminActionType.KICK,
          previous_status: null,
          new_status: VerificationStatus.KICKED,
          notes: AUTO_KICK_DEFAULT_REASON,
          metadata: {
            source: 'auto_kick_policy',
            kick_policy_source: source,
            confidence: detectionResult.confidence,
          },
        });
      }

      response = { ...response, outcome: 'kicked', attention: 'resolved' };
      await persistResponse();

      captureMemberAnalytics(
        deps,
        member,
        'auto kick completed',
        {
          source,
          confidence_bucket: getConfidenceBucket(detectionResult.confidence),
        },
        { detectionEventId }
      );

      recordWorkflowOutcome({
        output: {
          verdict: detectionResult.label,
          actual_outcome: 'kicked',
          detection_event_id: detectionEventId,
        },
      });
      return true;
    } catch (error) {
      const failure =
        error instanceof KickExecutionError
          ? error
          : new KickExecutionError(
              response.outcome === 'kicked' ? 'kicked' : 'failed',
              'persistence',
              error
            );
      response = {
        ...response,
        outcome: failure.outcome,
        failures: [{ step: failure.step, code: failure.code }],
        attention: 'required',
      };
      try {
        await persistResponse();
      } catch (persistenceError) {
        throw new KickExecutionError(failure.outcome, 'persistence', persistenceError);
      }
      throw failure;
    }
  });
}

function caseResponse(
  previous: ReturnType<typeof readAutomaticModerationResponse>,
  owner: VerificationEvent,
  failures: AutomaticModerationResponse['failures']
): AutomaticModerationResponse {
  const caseId =
    owner.status === VerificationStatus.PENDING &&
    owner.attention_state !== CaseAttentionState.PARKED
      ? owner.id
      : null;
  const unchanged =
    previous?.action === 'restrict' &&
    previous.caseId === caseId &&
    JSON.stringify(previous.failures) === JSON.stringify(failures);
  return {
    action: 'restrict',
    outcome: 'case_opened',
    updatedAt: new Date().toISOString(),
    failures,
    attention: unchanged && previous.attention === 'acknowledged' ? 'acknowledged' : 'required',
    caseId,
  };
}

async function projectCaseResponse(
  deps: SecurityActionDependencies,
  persisted: VerificationEvent,
  detectionEventId: string,
  response: AutomaticModerationResponse
): Promise<void> {
  const { caseId } = response;
  if (caseId) {
    // The saved live case owns attention; projection failures must not block independent CAPTCHA.
    for (const operation of ['case_mirror', 'observed_cleanup']) {
      try {
        if (operation === 'case_mirror')
          await deps.moderationQueueService?.upsertCaseMirror(persisted);
        else await deps.moderationQueueService?.upsertObservedAlertMirrorById(detectionEventId);
      } catch {
        const diagnostics = {
          code: 'queue_projection_failed',
          operation,
          case_id: caseId,
          detection_event_id: detectionEventId,
          actual_outcome: response.outcome,
          canonical_response_saved: true,
        };
        console.error('Automatic response queue projection failed', diagnostics);
        recordWorkflowOutcome({
          level: 'ERROR',
          statusMessage: diagnostics.code,
          output: diagnostics,
        });
      }
    }
    return;
  }
  // Without a live case the observed attention row remains a required durable write.
  try {
    await deps.moderationQueueService?.upsertCaseMirror(persisted);
    await deps.moderationQueueService?.upsertObservedAlertMirrorById(detectionEventId);
  } catch (error) {
    recordWorkflowOutcome({ level: 'ERROR', statusMessage: 'persistence_failed' });
    throw error;
  }
}

export async function persistAutomaticCaseResponse(
  deps: SecurityActionDependencies,
  detectionEventId: string,
  owner: VerificationEvent
): Promise<void> {
  const failures: AutomaticModerationResponse['failures'] = getVerificationActionFailures(
    owner.metadata
  )
    .map<AutomaticModerationResponse['failures'][number]>((failure) => {
      if (
        failure.action === 'case_role' ||
        failure.action === 'restrict' ||
        failure.action === 'role_quarantine'
      )
        return { step: 'role', code: 'role_assignment_failed' };
      if (failure.action === 'persistence')
        return { step: 'persistence', code: 'persistence_failed' };
      if (failure.action === 'notification')
        return { step: 'notification', code: 'notification_delivery_failed' };
      return { step: 'thread', code: 'thread_creation_failed' };
    })
    .filter(
      (failure, index, all) =>
        all.findIndex(
          (existing) => existing.step === failure.step && existing.code === failure.code
        ) === index
    )
    .sort((left, right) => left.step.localeCompare(right.step));
  if (!failures.length) {
    await runModerationQueueTask(
      deps,
      `mirror case ${owner.id} to the live moderation queue`,
      (service) => service.upsertCaseMirror(owner)
    );
    return;
  }
  const previous = readAutomaticModerationResponse(
    (await deps.detectionEventsRepository.findById(detectionEventId))?.metadata
  );
  const response = caseResponse(previous, owner, failures);
  let persisted = owner;
  try {
    // Reviewable cases own their attention even when every Discord destination is unavailable.
    const updated = await deps.verificationEventRepository.patchMetadata(owner.id, {
      action_failures: getVerificationActionFailures(owner.metadata),
      automatic_moderation_response: response,
    });
    if (
      !updated ||
      !(await deps.detectionEventsRepository.patchMetadata(detectionEventId, {
        automatic_moderation_response: response,
      }))
    )
      throw new Error('Could not persist automatic case response.');
    persisted = updated;
  } catch (error) {
    recordWorkflowOutcome({ level: 'ERROR', statusMessage: 'persistence_failed' });
    throw error;
  }
  if (failures.length)
    recordWorkflowOutcome({
      level: failures.some(
        (failure) => failure.step === 'notification' || failure.step === 'persistence'
      )
        ? 'ERROR'
        : 'WARNING',
      statusMessage: 'response_incomplete',
    });
  await projectCaseResponse(deps, persisted, detectionEventId, response);
}

async function recordCaseFailure(
  deps: SecurityActionDependencies,
  owner: VerificationEvent,
  response: AutomaticModerationResponse
): Promise<void> {
  const caseFailures = response.failures.reduce<Record<string, unknown>>((metadata, failure) => {
    // Kick facts stay in the response snapshot, independent of case workflow failures.
    if (failure.step === 'kick') return metadata;
    return appendVerificationActionFailure(metadata, {
      action: failure.step === 'role' ? 'case_role' : failure.step,
      message: failure.code,
      at: response.updatedAt,
    });
  }, metadataToRecord(owner.metadata));
  const updated = await deps.verificationEventRepository.patchMetadata(owner.id, {
    automatic_moderation_response: response,
    action_failures: getVerificationActionFailures(caseFailures),
  });
  if (!updated) throw new Error('Could not persist case-owned automatic response failure.');
  await deps.moderationQueueService?.upsertCaseMirror(updated);
}

async function deliverObservedFailure(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  detectionEventId: string,
  sourceMessage?: Message
): Promise<void> {
  // The durable attention write above must succeed before attempting delivery.
  try {
    const delivered = await deps.notificationManager.upsertObservedDetectionNotification(
      member,
      detectionResult,
      sourceMessage
    );
    if (delivered) return;
  } catch {
    // Failed delivery is recorded below without retrying the notification or enforcement.
  }
  recordWorkflowOutcome({ level: 'ERROR', statusMessage: 'notification_delivery_failed' });
  const current = readAutomaticModerationResponse(
    (await deps.detectionEventsRepository.findById(detectionEventId))?.metadata
  );
  if (!current) throw new Error('Missing automatic response after notification failure.');
  if (current.failures.some((failure) => failure.code === 'notification_delivery_failed')) return;
  const updated: AutomaticModerationResponse = {
    ...current,
    failures: [...current.failures, { step: 'notification', code: 'notification_delivery_failed' }],
    attention: current.attention === 'resolved' ? 'resolved' : 'required',
    updatedAt: new Date().toISOString(),
  };
  if (
    !(await deps.detectionEventsRepository.patchMetadata(detectionEventId, {
      automatic_moderation_response: updated,
    }))
  )
    throw new Error('Could not persist automatic notification failure.');
  await deps.moderationQueueService?.upsertObservedAlertMirrorById(detectionEventId);
}

export async function recordAutomaticResponseFailure(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  response: AutomaticModerationResponse,
  sourceMessage?: Message
): Promise<void> {
  let detectionEventId: string;
  try {
    detectionEventId = await deps.actions.recordSuspiciousMessage(
      member,
      detectionResult,
      sourceMessage
    );
    const owner = await resolveFailureOwner(deps, detectionEventId, member);
    const liveOwner =
      owner?.status === VerificationStatus.PENDING &&
      owner.attention_state !== CaseAttentionState.PARKED;
    response = { ...response, caseId: liveOwner ? owner.id : null };
    if (owner && response.action === 'restrict') response = { ...response, outcome: 'case_opened' };
    const persistedResponse = await deps.detectionEventsRepository.recordAutomaticResponseFailure(
      detectionEventId,
      response
    );
    if (!persistedResponse) throw new Error('Could not persist automatic response failure.');
    response = persistedResponse;
    if (response.attention === 'resolved') {
      recordWorkflowOutcome({
        output: { verdict: detectionResult.label, actual_outcome: response.outcome },
      });
      return;
    }
    recordWorkflowOutcome({
      level: response.failures.some(
        (failure) => failure.step === 'persistence' || failure.step === 'notification'
      )
        ? 'ERROR'
        : 'WARNING',
      statusMessage: 'response_incomplete',
      output: { verdict: detectionResult.label, actual_outcome: response.outcome },
    });
    if (owner) {
      await recordCaseFailure(deps, owner, response);
      if (liveOwner) {
        await deps.moderationQueueService?.upsertObservedAlertMirrorById(detectionEventId);
        return;
      }
    }
    await deps.moderationQueueService?.upsertObservedAlertMirrorById(detectionEventId);
  } catch (error) {
    recordWorkflowOutcome({ level: 'ERROR', statusMessage: 'persistence_failed' });
    throw error;
  }
  if (response.action === 'notify') return;
  await deliverObservedFailure(deps, member, detectionResult, detectionEventId, sourceMessage);
}

async function resolveFailureOwner(
  deps: SecurityActionDependencies,
  detectionEventId: string,
  member: GuildMember
): Promise<VerificationEvent | null> {
  const detection = await deps.detectionEventsRepository.findById(detectionEventId);
  if (!detection) throw new Error('Missing automatic response detection.');
  return detection.latest_verification_event_id
    ? await deps.verificationEventRepository.findById(detection.latest_verification_event_id)
    : await deps.verificationEventRepository.findActiveByUserAndServer(member.id, member.guild.id);
}
