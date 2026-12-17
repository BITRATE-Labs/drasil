import type { ExpectedCaseRevision } from '@drasil/application';
import { injectable, inject } from 'inversify';
import { PrismaClient } from '../db/prisma';
import { TYPES } from '../di/symbols';
import { VerificationEvent, VerificationStatus } from './types';
import type {
  TerminalActionCompletion,
  VerificationReleaseCompletion,
  CaptchaVerificationCompletionInput,
  CaptchaPresentationClaimInput,
  VerificationUpdateOptions,
  VerificationMetadataPatchOptions,
} from './verificationEvents/contracts';
import type { VerificationEventDependencies } from './verificationEvents/dependencies';
import {
  findById,
  findByThreadId,
  findByUserAndServer,
  findActiveByUserAndServer,
  findByDetectionEvent,
  findPendingByServer,
  scheduleCaseReview,
  findReviewablePendingByServer,
  findParkedByServer,
  findExpiredCaseRoleReleases,
  findExpiredQuarantineAttempts,
  findResolvedWithThreadsByServer,
  getVerificationHistory,
} from './verificationEvents/queries';
import {
  claimQuarantineAttempt,
  claimCaseRoleRelease,
  claimAccountQuarantineAttention,
  claimTerminalActions,
} from './verificationEvents/caseClaims';
import {
  completeTerminalActions,
  completeCaseRoleRelease,
  completeVerificationRelease,
  rollbackCaseRoleRelease,
} from './verificationEvents/completions';
import {
  completeCaptchaVerification,
  claimCaptchaPresentation,
  claimCaptchaFinalization,
  releaseCaptchaFinalization,
} from './verificationEvents/captcha';
import {
  reopen,
  recordSubjectCaseEvidence,
  setThreadIdentity,
  patchMetadata,
} from './verificationEvents/evidence';
import {
  renewQuarantineAttempt,
  recordQuarantineCaseRole,
  recoverExpiredQuarantineAttempt,
  updateQuarantineAttempt,
  updatePendingAfterMemberLeft,
  markParkedContainmentIncomplete,
} from './verificationEvents/quarantine';
import { createFromDetection } from './verificationEvents/admission';
import { update } from './verificationEvents/updates';

export interface IVerificationEventRepository {
  findByUserAndServer(
    userId: string,
    serverId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<VerificationEvent[]>;
  findActiveByUserAndServer(userId: string, serverId: string): Promise<VerificationEvent | null>;
  findByDetectionEvent(detectionEventId: string): Promise<VerificationEvent[]>;
  findPendingByServer(serverId: string): Promise<VerificationEvent[]>;
  findReviewablePendingByServer(serverId: string): Promise<VerificationEvent[]>;
  scheduleCaseReview(
    expected: VerificationEvent,
    ownerId: string,
    reviewAfter: Date
  ): Promise<VerificationEvent | null>;
  findParkedByServer(serverId: string): Promise<VerificationEvent[]>;
  findExpiredCaseRoleReleases(staleBefore: Date): Promise<VerificationEvent[]>;
  findExpiredQuarantineAttempts(staleBefore: Date): Promise<VerificationEvent[]>;
  markParkedContainmentIncomplete(
    id: string,
    metadata: VerificationEvent['metadata']
  ): Promise<VerificationEvent | null>;
  findResolvedWithThreadsByServer(
    serverId: string,
    options?: { days?: number | null; limit?: number | null; userId?: string | null }
  ): Promise<VerificationEvent[]>;
  createFromDetection(
    detectionEventId: string | null,
    serverId: string, // Explicitly require server/user IDs
    userId: string, // Explicitly require server/user IDs
    status: VerificationStatus,
    metadata?: VerificationEvent['metadata']
  ): Promise<VerificationEvent>;
  getVerificationHistory(userId: string, serverId: string): Promise<VerificationEvent[]>;
  findById(id: string, options?: { includeReviewCheck: true }): Promise<VerificationEvent | null>;
  findByThreadId(threadId: string): Promise<VerificationEvent | null>;
  claimQuarantineAttempt(
    id: string,
    serverId: string,
    userId: string,
    attemptId: string,
    staleBefore: Date
  ): Promise<VerificationEvent | null>;
  claimCaseRoleRelease(
    id: string,
    serverId: string,
    userId: string,
    attemptId: string,
    staleBefore: Date
  ): Promise<VerificationEvent | null>;
  claimAccountQuarantineAttention(
    id: string,
    serverId: string,
    userId: string,
    attemptId: string
  ): Promise<VerificationEvent | null>;
  claimTerminalActions(
    ids: readonly string[],
    serverId: string,
    userId: string,
    attemptId: string,
    reportBanAttempt?: { operationId: string; attemptToken: string },
    expectedCase?: ExpectedCaseRevision
  ): Promise<VerificationEvent[] | null>;
  completeTerminalActions(
    completions: readonly TerminalActionCompletion[],
    attemptId: string | null,
    status: VerificationStatus.BANNED | VerificationStatus.KICKED,
    resolvedBy: string,
    resolvedAt: Date,
    notes: string
  ): Promise<VerificationEvent[] | null>;
  completeCaseRoleRelease(
    id: string,
    attemptId: string,
    resolvedBy: string,
    resolvedAt: Date,
    metadata: VerificationEvent['metadata']
  ): Promise<VerificationEvent | null>;
  completeVerificationRelease(
    completions: readonly VerificationReleaseCompletion[],
    attemptId: string,
    resolvedBy: string,
    resolvedAt: Date
  ): Promise<VerificationEvent[] | null>;
  completeCaptchaVerification(
    input: CaptchaVerificationCompletionInput
  ): Promise<VerificationEvent | null>;
  claimCaptchaPresentation(input: CaptchaPresentationClaimInput): Promise<VerificationEvent | null>;
  claimCaptchaFinalization(
    input: CaptchaVerificationCompletionInput,
    attemptId: string,
    staleBefore: Date
  ): Promise<VerificationEvent | null>;
  releaseCaptchaFinalization(id: string, attemptId: string): Promise<boolean>;
  reopen(id: string): Promise<VerificationEvent | null>;
  recordSubjectCaseEvidence(
    id: string,
    messageId: string,
    replyAt?: Date
  ): Promise<VerificationEvent | null>;
  rollbackCaseRoleRelease(id: string, attemptId: string): Promise<VerificationEvent | null>;
  renewQuarantineAttempt(id: string, attemptId: string): Promise<boolean>;
  recordQuarantineCaseRole(id: string, attemptId: string, roleId: string): Promise<boolean>;
  recoverExpiredQuarantineAttempt(
    id: string,
    attemptId: string,
    staleBefore: Date,
    data: Partial<VerificationEvent>
  ): Promise<VerificationEvent | null>;
  updateQuarantineAttempt(
    id: string,
    attemptId: string,
    data: Partial<VerificationEvent>
  ): Promise<VerificationEvent | null>;
  // data.metadata is an owned patch, merged under the pending/attempt guard.
  updatePendingAfterMemberLeft(
    id: string,
    expectedQuarantineAttemptId: string | null,
    data: Partial<VerificationEvent>
  ): Promise<VerificationEvent | null>;
  setThreadIdentity(
    id: string,
    threadId: string,
    threadType: 'verification' | 'report_review',
    metadataPatch?: Record<string, unknown>,
    expectedPendingThreadId?: string | null
  ): Promise<VerificationEvent | null>;
  patchMetadata(
    id: string,
    patch: Record<string, unknown>,
    options?: VerificationMetadataPatchOptions
  ): Promise<VerificationEvent | null>;
  update(
    id: string,
    data: Partial<VerificationEvent>,
    options?: VerificationUpdateOptions
  ): Promise<VerificationEvent | null>; // Return null if not found
}

@injectable()
export class VerificationEventRepository implements IVerificationEventRepository {
  constructor(@inject(TYPES.PrismaClient) private prisma: PrismaClient) {}

  private get dependencies(): VerificationEventDependencies {
    return { prisma: this.prisma, actions: this };
  }

  findById(id: string, options?: { includeReviewCheck: true }): Promise<VerificationEvent | null> {
    return findById(this.dependencies, id, options);
  }

  findByThreadId(threadId: string): Promise<VerificationEvent | null> {
    return findByThreadId(this.dependencies, threadId);
  }

  claimQuarantineAttempt(
    id: string,
    serverId: string,
    userId: string,
    attemptId: string,
    staleBefore: Date
  ): Promise<VerificationEvent | null> {
    return claimQuarantineAttempt(this.dependencies, id, serverId, userId, attemptId, staleBefore);
  }

  claimCaseRoleRelease(
    id: string,
    serverId: string,
    userId: string,
    attemptId: string,
    staleBefore: Date
  ): Promise<VerificationEvent | null> {
    return claimCaseRoleRelease(this.dependencies, id, serverId, userId, attemptId, staleBefore);
  }

  claimAccountQuarantineAttention(
    id: string,
    serverId: string,
    userId: string,
    attemptId: string
  ): Promise<VerificationEvent | null> {
    return claimAccountQuarantineAttention(this.dependencies, id, serverId, userId, attemptId);
  }

  claimTerminalActions(
    ids: readonly string[],
    serverId: string,
    userId: string,
    attemptId: string,
    reportBanAttempt?: { operationId: string; attemptToken: string },
    expectedCase?: ExpectedCaseRevision
  ): Promise<VerificationEvent[] | null> {
    return claimTerminalActions(
      this.dependencies,
      ids,
      serverId,
      userId,
      attemptId,
      reportBanAttempt,
      expectedCase
    );
  }

  completeTerminalActions(
    completions: readonly TerminalActionCompletion[],
    attemptId: string | null,
    status: VerificationStatus.BANNED | VerificationStatus.KICKED,
    resolvedBy: string,
    resolvedAt: Date,
    notes: string
  ): Promise<VerificationEvent[] | null> {
    return completeTerminalActions(
      this.dependencies,
      completions,
      attemptId,
      status,
      resolvedBy,
      resolvedAt,
      notes
    );
  }

  completeCaseRoleRelease(
    id: string,
    attemptId: string,
    resolvedBy: string,
    resolvedAt: Date,
    metadata: VerificationEvent['metadata']
  ): Promise<VerificationEvent | null> {
    return completeCaseRoleRelease(
      this.dependencies,
      id,
      attemptId,
      resolvedBy,
      resolvedAt,
      metadata
    );
  }

  completeVerificationRelease(
    completions: readonly VerificationReleaseCompletion[],
    attemptId: string,
    resolvedBy: string,
    resolvedAt: Date
  ): Promise<VerificationEvent[] | null> {
    return completeVerificationRelease(
      this.dependencies,
      completions,
      attemptId,
      resolvedBy,
      resolvedAt
    );
  }

  public completeCaptchaVerification(
    input: CaptchaVerificationCompletionInput
  ): Promise<VerificationEvent | null> {
    return completeCaptchaVerification(this.dependencies, input);
  }

  public claimCaptchaPresentation(
    input: CaptchaPresentationClaimInput
  ): Promise<VerificationEvent | null> {
    return claimCaptchaPresentation(this.dependencies, input);
  }

  public claimCaptchaFinalization(
    input: CaptchaVerificationCompletionInput,
    attemptId: string,
    staleBefore: Date
  ): Promise<VerificationEvent | null> {
    return claimCaptchaFinalization(this.dependencies, input, attemptId, staleBefore);
  }

  public releaseCaptchaFinalization(id: string, attemptId: string): Promise<boolean> {
    return releaseCaptchaFinalization(this.dependencies, id, attemptId);
  }

  public reopen(id: string): Promise<VerificationEvent | null> {
    return reopen(this.dependencies, id);
  }

  public recordSubjectCaseEvidence(
    id: string,
    messageId: string,
    replyAt?: Date
  ): Promise<VerificationEvent | null> {
    return recordSubjectCaseEvidence(this.dependencies, id, messageId, replyAt);
  }

  rollbackCaseRoleRelease(id: string, attemptId: string): Promise<VerificationEvent | null> {
    return rollbackCaseRoleRelease(this.dependencies, id, attemptId);
  }

  renewQuarantineAttempt(id: string, attemptId: string): Promise<boolean> {
    return renewQuarantineAttempt(this.dependencies, id, attemptId);
  }

  recordQuarantineCaseRole(id: string, attemptId: string, roleId: string): Promise<boolean> {
    return recordQuarantineCaseRole(this.dependencies, id, attemptId, roleId);
  }

  recoverExpiredQuarantineAttempt(
    id: string,
    attemptId: string,
    staleBefore: Date,
    data: Partial<VerificationEvent>
  ): Promise<VerificationEvent | null> {
    return recoverExpiredQuarantineAttempt(this.dependencies, id, attemptId, staleBefore, data);
  }

  updateQuarantineAttempt(
    id: string,
    attemptId: string,
    data: Partial<VerificationEvent>
  ): Promise<VerificationEvent | null> {
    return updateQuarantineAttempt(this.dependencies, id, attemptId, data);
  }

  updatePendingAfterMemberLeft(
    id: string,
    expectedQuarantineAttemptId: string | null,
    data: Partial<VerificationEvent>
  ): Promise<VerificationEvent | null> {
    return updatePendingAfterMemberLeft(this.dependencies, id, expectedQuarantineAttemptId, data);
  }

  findByUserAndServer(
    userId: string,
    serverId: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<VerificationEvent[]> {
    return findByUserAndServer(this.dependencies, userId, serverId, options);
  }

  findActiveByUserAndServer(userId: string, serverId: string): Promise<VerificationEvent | null> {
    return findActiveByUserAndServer(this.dependencies, userId, serverId);
  }

  findByDetectionEvent(detectionEventId: string): Promise<VerificationEvent[]> {
    return findByDetectionEvent(this.dependencies, detectionEventId);
  }

  findPendingByServer(serverId: string): Promise<VerificationEvent[]> {
    return findPendingByServer(this.dependencies, serverId);
  }

  public scheduleCaseReview(
    expected: VerificationEvent,
    ownerId: string,
    reviewAfter: Date
  ): Promise<VerificationEvent | null> {
    return scheduleCaseReview(this.dependencies, expected, ownerId, reviewAfter);
  }

  findReviewablePendingByServer(serverId: string): Promise<VerificationEvent[]> {
    return findReviewablePendingByServer(this.dependencies, serverId);
  }

  findParkedByServer(serverId: string): Promise<VerificationEvent[]> {
    return findParkedByServer(this.dependencies, serverId);
  }

  findExpiredCaseRoleReleases(staleBefore: Date): Promise<VerificationEvent[]> {
    return findExpiredCaseRoleReleases(this.dependencies, staleBefore);
  }

  findExpiredQuarantineAttempts(staleBefore: Date): Promise<VerificationEvent[]> {
    return findExpiredQuarantineAttempts(this.dependencies, staleBefore);
  }

  markParkedContainmentIncomplete(
    id: string,
    metadata: VerificationEvent['metadata']
  ): Promise<VerificationEvent | null> {
    return markParkedContainmentIncomplete(this.dependencies, id, metadata);
  }

  findResolvedWithThreadsByServer(
    serverId: string,
    options: { days?: number | null; limit?: number | null; userId?: string | null } = {}
  ): Promise<VerificationEvent[]> {
    return findResolvedWithThreadsByServer(this.dependencies, serverId, options);
  }

  createFromDetection(
    detectionEventId: string | null,
    serverId: string,
    userId: string,
    status: VerificationStatus,
    metadata?: VerificationEvent['metadata']
  ): Promise<VerificationEvent> {
    return createFromDetection(
      this.dependencies,
      detectionEventId,
      serverId,
      userId,
      status,
      metadata
    );
  }

  getVerificationHistory(userId: string, serverId: string): Promise<VerificationEvent[]> {
    return getVerificationHistory(this.dependencies, userId, serverId);
  }

  setThreadIdentity(
    id: string,
    threadId: string,
    threadType: 'verification' | 'report_review',
    metadataPatch: Record<string, unknown> = {},
    expectedPendingThreadId?: string | null
  ): Promise<VerificationEvent | null> {
    return setThreadIdentity(
      this.dependencies,
      id,
      threadId,
      threadType,
      metadataPatch,
      expectedPendingThreadId
    );
  }

  patchMetadata(
    id: string,
    patch: Record<string, unknown>,
    options: VerificationMetadataPatchOptions = {}
  ): Promise<VerificationEvent | null> {
    return patchMetadata(this.dependencies, id, patch, options);
  }

  update(
    id: string,
    data: Partial<VerificationEvent>,
    options: VerificationUpdateOptions = {}
  ): Promise<VerificationEvent | null> {
    return update(this.dependencies, id, data, options);
  }
}

export {
  type VerificationReleaseCompletion,
  type TerminalActionCompletion,
  type CaptchaVerificationCompletionInput,
  type CaptchaPresentationClaimInput,
  type VerificationMetadataPatchOptions,
} from './verificationEvents/contracts';

export { SUBJECT_EVIDENCE_MESSAGE_ID_LIMIT } from './verificationEvents/evidence';

export { VerificationCaseAdmissionSupersededError } from './verificationEvents/errors';
