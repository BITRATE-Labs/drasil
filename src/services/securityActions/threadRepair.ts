import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import { withObservation } from '../../observability/langfuse';
import { GuildMember, Message } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import { VerificationEvent, VerificationStatus } from '../../repositories/types';
import { VerificationThreadRepairResult } from '../ThreadManager';
import { type VerificationActionFailureKind } from '../../utils/verificationActionFailures';
import type { SecurityActionDependencies } from './dependencies';
import {
  hasVerificationActionFailure,
  clearResolvedVerificationActionFailures,
  recordVerificationActionFailure,
  tryApplyCaseRole,
} from './actionFailures';
import { upsertNotificationAndEnsurePrivateEvidenceThread } from './caseNotifications';
import type { ActiveCaseRepairResult } from './contracts';
import { hasReportReviewThread } from './caseThreads';

const DELAYED_THREAD_REPAIR_DELAY_MS = 70_000;

async function recordFailedRepair(
  deps: SecurityActionDependencies,
  repairCase: VerificationEvent,
  error: unknown
): Promise<VerificationEvent> {
  repairCase = await recordVerificationActionFailure(deps, repairCase, 'thread', error);

  try {
    await deps.notificationManager.updateNotificationButtons(
      repairCase,
      VerificationStatus.PENDING
    );
  } catch (notificationError) {
    console.error(
      `Failed to update notification for failed case repair ${repairCase.id}; continuing repair flow:`,
      notificationError
    );
  }
  return repairCase;
}

export function scheduleDelayedThreadRepair(
  deps: SecurityActionDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): void {
  if (!hasVerificationActionFailure(verificationEvent, 'thread')) {
    return;
  }
  if (deps.scheduledThreadRepairEventIds.has(verificationEvent.id)) {
    return;
  }

  deps.scheduledThreadRepairEventIds.add(verificationEvent.id);
  const timer = setTimeout(() => {
    context.with(ROOT_CONTEXT, () => {
      void withObservation(
        'case-repair',
        'chain',
        () =>
          runDelayedThreadRepair(
            deps,
            member,
            verificationEvent.id,
            detectionResult,
            sourceMessage
          ),
        { metadata: { case_id: verificationEvent.id } },
        {
          sessionId: `${process.env.LANGFUSE_TRACING_ENVIRONMENT ?? 'development'}:case:${verificationEvent.id}`,
        }
      ).finally(() => {
        deps.scheduledThreadRepairEventIds.delete(verificationEvent.id);
      });
    });
  }, DELAYED_THREAD_REPAIR_DELAY_MS);
  (timer as { unref?: () => void }).unref?.();
}

export async function runDelayedThreadRepair(
  deps: SecurityActionDependencies,
  member: GuildMember,
  verificationEventId: string,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): Promise<void> {
  const verificationEvent = await deps.verificationEventRepository.findById(verificationEventId);
  if (!verificationEvent || verificationEvent.status !== VerificationStatus.PENDING) {
    return;
  }
  if (!hasVerificationActionFailure(verificationEvent, 'thread')) {
    return;
  }

  let failedAction: VerificationActionFailureKind = 'thread';
  try {
    const repair = await deps.threadManager.repairVerificationThread(member, verificationEvent);
    if (!repair.threadId || !repair.userAdded) {
      throw new Error('Delayed verification thread repair did not complete thread setup');
    }

    failedAction = 'persistence';
    const repairedEvent =
      (await deps.verificationEventRepository.findById(verificationEventId)) ?? verificationEvent;
    const clearedEvent = await clearResolvedVerificationActionFailures(deps, repairedEvent, [
      'thread',
    ]);
    await upsertNotificationAndEnsurePrivateEvidenceThread(
      deps,
      member,
      detectionResult,
      clearedEvent,
      sourceMessage
    );
  } catch (error) {
    await recordVerificationActionFailure(
      deps,
      verificationEvent,
      failedAction,
      error,
      'delayed_thread_repair'
    );
  }
}

export async function repairActiveCase(
  deps: SecurityActionDependencies,
  member: GuildMember
): Promise<ActiveCaseRepairResult> {
  const activeCase = await deps.verificationEventRepository.findActiveByUserAndServer(
    member.id,
    member.guild.id
  );
  if (!activeCase) {
    return {
      repaired: false,
      message: `No active verification case found for ${member.user.tag}.`,
      notificationReady: false,
      threadId: null,
      threadCreated: false,
      userAdded: false,
      promptSent: false,
      promptAlreadyPresent: false,
    };
  }

  if (hasReportReviewThread(activeCase)) {
    return {
      repaired: false,
      message:
        'Active case uses a moderator-only report review thread; no user-facing verification thread repair was attempted.',
      notificationReady: false,
      verificationEventId: activeCase.id,
      threadId: activeCase.thread_id,
      threadCreated: false,
      userAdded: false,
      promptSent: false,
      promptAlreadyPresent: false,
    };
  }

  let repairCase = activeCase;
  repairCase = await tryApplyCaseRole(deps, member, activeCase);

  let threadRepair: VerificationThreadRepairResult;
  try {
    threadRepair = await deps.threadManager.repairVerificationThread(member, repairCase);
  } catch (error) {
    repairCase = await recordFailedRepair(deps, repairCase, error);
    return {
      repaired: false,
      message:
        'Could not create or repair the verification thread. Check case warnings for next steps.',
      notificationReady: false,
      verificationEventId: repairCase.id,
      threadId: null,
      threadCreated: false,
      userAdded: false,
      promptSent: false,
      promptAlreadyPresent: false,
    };
  }
  if (!threadRepair.threadId) {
    const error = new Error(
      `Could not create or repair the verification thread for ${member.user.tag}.`
    );
    repairCase = await recordFailedRepair(deps, repairCase, error);
    return {
      ...threadRepair,
      repaired: false,
      message: error.message,
      notificationReady: false,
      verificationEventId: repairCase.id,
    };
  }

  repairCase = await clearResolvedVerificationActionFailures(deps, repairCase, ['thread']);

  let notificationUpdateMessage = '';
  let notificationReady = false;
  try {
    await deps.notificationManager.updateNotificationButtons(
      repairCase,
      VerificationStatus.PENDING
    );
    notificationReady = true;
  } catch (error) {
    notificationUpdateMessage = ' Notification buttons could not be updated automatically.';
    console.error(
      `Failed to update notification for repaired case ${repairCase.id}; continuing repair flow:`,
      error
    );
  }

  return {
    ...threadRepair,
    repaired: true,
    message: `Repaired active verification case for ${member.user.tag}.${notificationUpdateMessage}`,
    notificationReady,
    verificationEventId: repairCase.id,
  };
}
