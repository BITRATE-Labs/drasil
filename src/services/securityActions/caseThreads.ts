import { GuildMember, Message } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import { VerificationEvent, VerificationStatus } from '../../repositories/types';
import { REPORT_REVIEW_THREAD_TYPE, VERIFICATION_THREAD_TYPE_METADATA_KEY } from '../ThreadManager';
import type { SecurityActionDependencies } from './dependencies';
import {
  clearResolvedVerificationActionFailures,
  recordVerificationActionFailure,
} from './actionFailures';

export function shouldUseReportReviewThread(): boolean {
  return false;
}

export function hasReportReviewThread(verificationEvent: VerificationEvent): boolean {
  const metadata =
    verificationEvent.metadata &&
    typeof verificationEvent.metadata === 'object' &&
    !Array.isArray(verificationEvent.metadata)
      ? verificationEvent.metadata
      : {};

  return metadata[VERIFICATION_THREAD_TYPE_METADATA_KEY] === REPORT_REVIEW_THREAD_TYPE;
}

async function createCaseThread(
  deps: SecurityActionDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  detectionResult: DetectionResult,
  useReportReviewThread: boolean,
  sourceMessage?: Message
): Promise<VerificationEvent> {
  const thread = useReportReviewThread
    ? await deps.threadManager.createReportReviewThread(
        member,
        verificationEvent,
        detectionResult,
        sourceMessage
      )
    : await deps.threadManager.createVerificationThread(member, verificationEvent);

  if (!thread && verificationEvent.status !== VerificationStatus.PENDING) return verificationEvent;
  if (!thread) {
    const threadKind = useReportReviewThread ? 'report review thread' : 'verification thread';
    throw new Error(`Failed to create ${threadKind} for ${member.user.tag}`);
  }

  return verificationEvent;
}

export async function tryCreateCaseThread(
  deps: SecurityActionDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  detectionResult: DetectionResult,
  useReportReviewThread: boolean,
  sourceMessage?: Message
): Promise<VerificationEvent> {
  try {
    let updatedEvent = await createCaseThread(
      deps,
      member,
      verificationEvent,
      detectionResult,
      useReportReviewThread,
      sourceMessage
    );
    return clearResolvedVerificationActionFailures(deps, updatedEvent, ['thread']);
  } catch (error) {
    return recordVerificationActionFailure(deps, verificationEvent, 'thread', error);
  }
}
