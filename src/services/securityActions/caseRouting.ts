import { withObservation, recordWorkflowOutcome } from '../../observability/langfuse';
import { GuildMember, Message } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import {
  CaptchaChallengeRequestSource,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { VerificationCaseAdmissionSupersededError } from '../../repositories/VerificationEventRepository';
import { getVerificationActionFailures } from '../../utils/verificationActionFailures';
import { getCaptchaSettings } from '../../utils/captchaSettings';
import type { SecurityActionDependencies } from './dependencies';
import type { SuspiciousMemberOptions } from './contracts';
import {
  shouldUseReportReviewThread,
  hasReportReviewThread,
  tryCreateCaseThread,
} from './caseThreads';
import {
  ensureEntitiesExist,
  ensureDetectionEventId,
  captureDetectionCaseAnalytics,
} from './detectionRecords';
import {
  refreshVerificationUserSnapshot,
  adoptObservedNotificationForCase,
  buildUserSnapshot,
} from './caseMetadata';
import { tryApplyCaseRole } from './actionFailures';
import { upsertNotificationAndEnsurePrivateEvidenceThread } from './caseNotifications';
import { scheduleDelayedThreadRepair } from './threadRepair';
import { persistAutomaticCaseResponse } from './automaticResponses';

export const CASE_ROUTING_RETRY_LIMIT = 3;

interface CaseRoute {
  member: GuildMember;
  detectionResult: DetectionResult;
  detectionEventId: string;
  options: SuspiciousMemberOptions;
  caseRoutingAttempt: number;
  shouldUseReviewThread: boolean;
}

export async function handleSuspiciousMember(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  options: SuspiciousMemberOptions = {}
): Promise<boolean> {
  return withObservation('apply-outcome', 'tool', async (): Promise<boolean> => {
    const {
      sourceMessage,
      useReportReviewThread,
      entitiesAlreadyEnsured = false,
      caseRoutingAttempt = 0,
    } = options;
    const shouldUseReviewThread = useReportReviewThread ?? shouldUseReportReviewThread();

    if (!entitiesAlreadyEnsured) {
      // Create durable case state before Discord side effects so moderators see partial failures.
      await ensureEntitiesExist(
        deps,
        member.guild.id,
        member.id,
        member.user.username,
        member.joinedAt?.toISOString()
      );
    }

    const detectionEventId = await ensureDetectionEventId(
      deps,
      member,
      detectionResult,
      sourceMessage
    );

    const activeVerificationEvent =
      await deps.verificationEventRepository.findActiveByUserAndServer(member.id, member.guild.id);

    const route = {
      member,
      detectionResult,
      detectionEventId,
      options,
      caseRoutingAttempt,
      shouldUseReviewThread,
    };
    return activeVerificationEvent
      ? updateExistingCase(deps, route, activeVerificationEvent)
      : openNewCase(deps, route);
  });
}

async function updateExistingCase(
  deps: SecurityActionDependencies,
  route: CaseRoute,
  activeVerificationEvent: VerificationEvent
): Promise<boolean> {
  const {
    member,
    detectionResult,
    detectionEventId,
    options,
    caseRoutingAttempt,
    shouldUseReviewThread,
  } = route;
  const { sourceMessage, moderator, notificationSourceDetectionEvent } = options;
  console.log(
    `Active verification ${activeVerificationEvent.id} found for user ${member.user.tag}. Updating notification.`
  );
  const linkedDetectionEvent = await deps.detectionEventsRepository.linkToVerificationEvent(
    detectionEventId,
    activeVerificationEvent.id
  );
  if (!linkedDetectionEvent) {
    return retrySuspiciousMemberRouting(
      deps,
      member,
      detectionResult,
      detectionEventId,
      activeVerificationEvent.id,
      options,
      caseRoutingAttempt
    );
  }
  let notificationVerificationEvent = await refreshVerificationUserSnapshot(
    deps,
    activeVerificationEvent,
    member
  );
  notificationVerificationEvent = await adoptObservedNotificationForCase(
    deps,
    notificationVerificationEvent,
    notificationSourceDetectionEvent
  );
  const serverMember = await deps.serverMemberRepository.findByServerAndUser(
    member.guild.id,
    member.id
  );
  if (serverMember?.case_role_active !== true) {
    notificationVerificationEvent = await tryApplyCaseRole(
      deps,
      member,
      notificationVerificationEvent,
      moderator
    );
  }
  if (
    !shouldUseReviewThread &&
    (!notificationVerificationEvent.thread_id ||
      hasReportReviewThread(notificationVerificationEvent))
  ) {
    notificationVerificationEvent = await tryCreateCaseThread(
      deps,
      member,
      notificationVerificationEvent,
      detectionResult,
      false,
      sourceMessage
    );
  }
  await publishCase(deps, route, notificationVerificationEvent, true);
  return true;
}

async function openNewCase(deps: SecurityActionDependencies, route: CaseRoute): Promise<boolean> {
  const {
    member,
    detectionResult,
    detectionEventId,
    options,
    caseRoutingAttempt,
    shouldUseReviewThread,
  } = route;
  const { sourceMessage, moderator, notificationSourceDetectionEvent } = options;
  console.log(
    `No active verification found for user ${member.user.tag}. Creating new verification event.`
  );

  let newVerificationEvent: VerificationEvent;
  try {
    newVerificationEvent = await deps.verificationEventRepository.createFromDetection(
      detectionEventId,
      member.guild.id,
      member.id,
      VerificationStatus.PENDING,
      {
        user_snapshot: buildUserSnapshot(member),
        ...(options.trapProtocolRevision
          ? { trap_protocol_revision: options.trapProtocolRevision }
          : {}),
      }
    );
  } catch (error) {
    if (error instanceof VerificationCaseAdmissionSupersededError) return true;
    throw error;
  }
  const linkedDetectionEvent = await deps.detectionEventsRepository.linkToVerificationEvent(
    detectionEventId,
    newVerificationEvent.id
  );
  if (!linkedDetectionEvent) {
    return retrySuspiciousMemberRouting(
      deps,
      member,
      detectionResult,
      detectionEventId,
      newVerificationEvent.id,
      options,
      caseRoutingAttempt
    );
  }
  recordWorkflowOutcome({
    metadata: { case_id: newVerificationEvent.id, detection_event_id: detectionEventId },
  });
  newVerificationEvent = await refreshVerificationUserSnapshot(deps, newVerificationEvent, member);
  newVerificationEvent = await adoptObservedNotificationForCase(
    deps,
    newVerificationEvent,
    notificationSourceDetectionEvent
  );

  newVerificationEvent = await tryApplyCaseRole(deps, member, newVerificationEvent, moderator);
  if (newVerificationEvent.status !== VerificationStatus.PENDING) return true;

  newVerificationEvent = await tryCreateCaseThread(
    deps,
    member,
    newVerificationEvent,
    detectionResult,
    shouldUseReviewThread,
    sourceMessage
  );

  await publishCase(deps, route, newVerificationEvent, false);
  return true;
}

async function publishCase(
  deps: SecurityActionDependencies,
  route: CaseRoute,
  verificationEvent: VerificationEvent,
  activeCaseExisted: boolean
): Promise<void> {
  const {
    member,
    detectionResult,
    detectionEventId,
    options,
    caseRoutingAttempt,
    shouldUseReviewThread,
  } = route;
  const { sourceMessage, automaticCaptchaForNewCase = false } = options;
  verificationEvent = await upsertNotificationAndEnsurePrivateEvidenceThread(
    deps,
    member,
    detectionResult,
    verificationEvent,
    sourceMessage
  );
  await maybeDeleteSourceMessage(deps, detectionResult, verificationEvent, sourceMessage);
  if (!shouldUseReviewThread) {
    scheduleDelayedThreadRepair(deps, member, verificationEvent, detectionResult, sourceMessage);
  }
  captureDetectionCaseAnalytics(
    deps,
    member,
    activeCaseExisted ? 'verification case updated' : 'verification case opened',
    detectionResult,
    verificationEvent,
    {
      restrict_user: true,
      report_review_thread: shouldUseReviewThread,
      active_case_existed: activeCaseExisted,
    }
  );
  await persistAutomaticCaseResponse(deps, detectionEventId, verificationEvent);
  if (!activeCaseExisted) {
    if (automaticCaptchaForNewCase) {
      await maybeRequestAutomaticCaptcha(deps, verificationEvent);
    } else if (options.trapProtocolRevision && !shouldUseReviewThread && !caseRoutingAttempt) {
      await deps.captchaChallengeService?.requestTrapCheck(member, verificationEvent);
    }
  }
  recordWorkflowOutcome({
    output: {
      verdict: detectionResult.label,
      actual_outcome: activeCaseExisted ? 'case_updated' : 'case_opened',
      case_id: verificationEvent.id,
      detection_event_id: detectionEventId,
      incomplete_actions: getVerificationActionFailures(verificationEvent.metadata).map(
        (failure) => failure.action
      ),
    },
    metadata: { case_id: verificationEvent.id },
  });
}

async function retrySuspiciousMemberRouting(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  detectionEventId: string,
  changedVerificationEventId: string,
  options: SuspiciousMemberOptions,
  caseRoutingAttempt: number
): Promise<boolean> {
  if (caseRoutingAttempt >= CASE_ROUTING_RETRY_LIMIT) {
    throw new Error(
      `Failed to route detection event ${detectionEventId} after repeated case changes.`
    );
  }
  console.warn(
    `Verification event ${changedVerificationEventId} changed before detection ${detectionEventId} could be linked. Retrying routing.`
  );
  return handleSuspiciousMember(
    deps,
    member,
    { ...detectionResult, detectionEventId },
    {
      ...options,
      entitiesAlreadyEnsured: true,
      caseRoutingAttempt: caseRoutingAttempt + 1,
    }
  );
}

async function maybeRequestAutomaticCaptcha(
  deps: SecurityActionDependencies,
  verificationEvent: VerificationEvent
): Promise<void> {
  const server = await deps.serverRepository.findByGuildId(verificationEvent.server_id);
  if (getCaptchaSettings(server?.settings ?? {}).mode !== 'suspicious_join') {
    return;
  }
  if (!deps.captchaChallengeService) {
    throw new Error(
      `CAPTCHA is enabled for guild ${verificationEvent.server_id}, but the challenge service is unavailable.`
    );
  }
  try {
    const result = await deps.captchaChallengeService.requestChallenge({
      verificationEventId: verificationEvent.id,
      requestSource: CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN,
      caseWasCreatedBySuspiciousJoin: true,
    });
    if (!result.delivered) {
      console.warn(`CAPTCHA delivery is unavailable for case ${verificationEvent.id}.`);
    }
  } catch (error) {
    console.warn(`Failed to issue CAPTCHA for case ${verificationEvent.id}:`, error);
    throw error;
  }
}

async function maybeDeleteSourceMessage(
  deps: SecurityActionDependencies,
  detectionResult: DetectionResult,
  verificationEvent: VerificationEvent,
  sourceMessage?: Message
): Promise<void> {
  if (
    !deps.messageDeletionService ||
    !sourceMessage ||
    !detectionResult.detectionEventId ||
    detectionResult.messageAction?.kind !== 'delete_source_message'
  ) {
    return;
  }

  try {
    const server = await deps.serverRepository.findByGuildId(verificationEvent.server_id);
    await deps.messageDeletionService.preserveAndDeleteSourceMessage({
      detectionEventId: detectionResult.detectionEventId,
      sourceMessage,
      evidenceThreadId: verificationEvent.private_evidence_thread_id,
      action: detectionResult.messageAction,
      settings: server?.settings,
    });
  } catch (error) {
    console.warn(
      `Failed to preserve/delete source message ${sourceMessage.id} for detection ${detectionResult.detectionEventId}:`,
      error
    );
  }
}
