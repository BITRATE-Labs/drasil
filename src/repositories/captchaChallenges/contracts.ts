import { type TrapCheckTarget, type TrapCheckReview, type TrapCheckBinding } from '../trapCheck';
import { Prisma } from '../../db/prisma';
import {
  CaptchaChallenge,
  CaptchaChallengeGenerationHistory,
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestOutcome,
  CaptchaChallengeRequestSource,
} from '../types';

/** The locked eligibility check failed before any mutation in its transaction. */
export class CaptchaChallengeCaseChangedError extends Error {}

export interface CaptchaChallengeIssueInput {
  trap?: TrapCheckBinding;
  actionRequestId?: string;
  verificationEventId: string;
  serverId: string;
  userId: string;
  requestSource: CaptchaChallengeRequestSource;
  passEffect: CaptchaChallengePassEffect;
  caseRevision: number;
  provider: 'turnstile' | 'discord_image';
  methodRevision: number;
  tokenHash: string;
  expiresAt: Date;
  requestedBy?: string | null;
}

export interface CaptchaChallengeRetryInput extends CaptchaChallengeIssueInput {
  expectedChallengeId: string;
  expectedGeneration: number;
}

export interface CaptchaImageBinding {
  challengeId: string;
  generation: number;
  verificationEventId: string;
  serverId: string;
  userId: string;
  caseRevision: number;
  methodRevision: number;
}

export interface CaptchaImageMaterialInput extends CaptchaImageBinding {
  png: Uint8Array;
  answerDigest: Uint8Array;
  keyVersion: string;
}

export type CaptchaImageMaterial = Prisma.captcha_challenge_imagesGetPayload<Record<string, never>>;

export interface CaptchaChallengeRetryState {
  activePresentationRequestKey: string | null;
  deliveryErrorCode: string | null;
  outcome: CaptchaChallengeRequestOutcome;
  outcomeAt: Date;
  pendingDeliveryFailure: boolean;
}

export interface CaptchaChallengeRetryRecord {
  bypassed_at: Date | null;
  cancelled_at: Date | null;
  delivery_error_code: string | null;
  generation: number;
  id: string;
  status: string;
  updated_at: Date;
}

type CaptchaChallengeRequestHistoryRecord = Omit<
  CaptchaChallengeGenerationHistory,
  'bypassed_by' | 'bypassed_at' | 'bypass_reason'
>;

interface CaptchaChallengeBypassHistoryRecord {
  generation: number;
  moderator_id: string;
  reason: string;
  bypassed_at: Date;
}

export interface CaptchaChallengeWithHistoryRecord extends CaptchaChallenge {
  requests: CaptchaChallengeRequestHistoryRecord[];
  bypasses: CaptchaChallengeBypassHistoryRecord[];
}

export interface ICaptchaChallengeRepository {
  trapProtocolRevision(serverId: string): Promise<number | null>;
  reviewTrapCheck(target: TrapCheckTarget, expected?: TrapCheckBinding): Promise<TrapCheckReview>;
  requestImageAssistance(binding: CaptchaImageBinding): Promise<boolean>;
  isImageBindingEligible(binding: CaptchaImageBinding): Promise<boolean>;
  invalidateImageMaterial(binding: CaptchaImageBinding, activeKeyVersion: string): Promise<boolean>;
  storeImageMaterial(input: CaptchaImageMaterialInput): Promise<boolean>;
  findImageMaterial(binding: CaptchaImageBinding): Promise<CaptchaImageMaterial | null>;
  deleteImageMaterial(challengeId: string, generation: number): Promise<void>;
  cleanupImageMaterial(now: Date, limit: number): Promise<number>;
  findById(id: string): Promise<CaptchaChallenge | null>;
  findByCaseId(verificationEventId: string): Promise<CaptchaChallenge | null>;
  create(input: CaptchaChallengeIssueInput): Promise<CaptchaChallenge>;
  retry(input: CaptchaChallengeRetryInput): Promise<CaptchaChallenge>;
  recordDelivery(id: string, generation: number, trap?: TrapCheckBinding): Promise<boolean>;
  recordPresentation(id: string, generation: number): Promise<boolean>;
  recordPresentationAttempt(id: string, generation: number): Promise<boolean>;
  recordDeliveryFailure(id: string, generation: number, code: string): Promise<boolean>;
  bypass(
    id: string,
    generation: number,
    moderatorId: string,
    reason: string,
    actionRequestId?: string,
    expectedCaseRevision?: number
  ): Promise<CaptchaChallenge | null>;
  cancelPendingForCase(verificationEventId: string): Promise<boolean>;
  cancelPendingForDisabledServers(limit: number): Promise<CaptchaChallenge[]>;
  cancelPendingForTerminalCases(limit: number): Promise<CaptchaChallenge[]>;
  markStaleUndelivered(staleBefore: Date, limit: number): Promise<CaptchaChallenge[]>;
  expirePending(now: Date, limit: number): Promise<CaptchaChallenge[]>;
  findDeliveryFailuresNeedingAttention(limit: number): Promise<CaptchaChallenge[]>;
  findFailedNeedingAttention(limit: number): Promise<CaptchaChallenge[]>;
  findExpiredNeedingAttention(limit: number): Promise<CaptchaChallenge[]>;
  findCancelledNeedingPresentation(limit: number): Promise<CaptchaChallenge[]>;
  findBypassedNeedingPresentation(limit: number): Promise<CaptchaChallenge[]>;
  findDeliveredNeedingPresentation(limit: number): Promise<CaptchaChallenge[]>;
  findPassedNeedingApplication(limit: number): Promise<CaptchaChallenge[]>;
}
