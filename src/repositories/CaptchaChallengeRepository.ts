import { type TrapCheckTarget, type TrapCheckReview, type TrapCheckBinding } from './trapCheck';
import { inject, injectable } from 'inversify';
import { PrismaClient } from '../db/prisma';
import { TYPES } from '../di/symbols';
import { CaptchaChallenge } from './types';
import type {
  ICaptchaChallengeRepository,
  CaptchaImageBinding,
  CaptchaImageMaterialInput,
  CaptchaImageMaterial,
  CaptchaChallengeIssueInput,
  CaptchaChallengeRetryInput,
} from './captchaChallenges/contracts';
import type { ChallengeDependencies } from './captchaChallenges/dependencies';
import {
  requestImageAssistance,
  isImageBindingEligible,
  invalidateImageMaterial,
  storeImageMaterial,
  findImageMaterial,
  deleteImageMaterial,
  cleanupImageMaterial,
} from './captchaChallenges/images';
import {
  findById,
  findByCaseId,
  trapProtocolRevision,
  reviewTrapCheck,
} from './captchaChallenges/queries';
import {
  create,
  recordDelivery,
  recordPresentation,
  recordPresentationAttempt,
  recordDeliveryFailure,
} from './captchaChallenges/issuance';
import { retry, bypass } from './captchaChallenges/retry';
import {
  cancelPendingForCase,
  cancelPendingForDisabledServers,
  cancelPendingForTerminalCases,
  expirePending,
  markStaleUndelivered,
} from './captchaChallenges/expiration';
import {
  findExpiredNeedingAttention,
  findCancelledNeedingPresentation,
  findBypassedNeedingPresentation,
  findDeliveredNeedingPresentation,
  findPassedNeedingApplication,
  findFailedNeedingAttention,
  findDeliveryFailuresNeedingAttention,
} from './captchaChallenges/attention';

@injectable()
export class CaptchaChallengeRepository implements ICaptchaChallengeRepository {
  public constructor(@inject(TYPES.PrismaClient) private readonly prisma: PrismaClient) {}

  private get dependencies(): ChallengeDependencies {
    return { prisma: this.prisma, actions: this };
  }

  public requestImageAssistance(binding: CaptchaImageBinding): Promise<boolean> {
    return requestImageAssistance(this.dependencies, binding);
  }

  public isImageBindingEligible(binding: CaptchaImageBinding): Promise<boolean> {
    return isImageBindingEligible(this.dependencies, binding);
  }

  public invalidateImageMaterial(
    binding: CaptchaImageBinding,
    activeKeyVersion: string
  ): Promise<boolean> {
    return invalidateImageMaterial(this.dependencies, binding, activeKeyVersion);
  }

  public storeImageMaterial(input: CaptchaImageMaterialInput): Promise<boolean> {
    return storeImageMaterial(this.dependencies, input);
  }

  public findImageMaterial(binding: CaptchaImageBinding): Promise<CaptchaImageMaterial | null> {
    return findImageMaterial(this.dependencies, binding);
  }

  public deleteImageMaterial(challengeId: string, generation: number): Promise<void> {
    return deleteImageMaterial(this.dependencies, challengeId, generation);
  }

  public cleanupImageMaterial(now: Date, limit: number): Promise<number> {
    return cleanupImageMaterial(this.dependencies, now, limit);
  }

  public findById(id: string): Promise<CaptchaChallenge | null> {
    return findById(this.dependencies, id);
  }

  public findByCaseId(verificationEventId: string): Promise<CaptchaChallenge | null> {
    return findByCaseId(this.dependencies, verificationEventId);
  }

  public trapProtocolRevision(serverId: string): Promise<number | null> {
    return trapProtocolRevision(this.dependencies, serverId);
  }

  public reviewTrapCheck(
    target: TrapCheckTarget,
    expected?: TrapCheckBinding
  ): Promise<TrapCheckReview> {
    return reviewTrapCheck(this.dependencies, target, expected);
  }

  public create(input: CaptchaChallengeIssueInput): Promise<CaptchaChallenge> {
    return create(this.dependencies, input);
  }

  public retry(input: CaptchaChallengeRetryInput): Promise<CaptchaChallenge> {
    return retry(this.dependencies, input);
  }

  public recordDelivery(id: string, generation: number, trap?: TrapCheckBinding): Promise<boolean> {
    return recordDelivery(this.dependencies, id, generation, trap);
  }

  public recordPresentation(id: string, generation: number): Promise<boolean> {
    return recordPresentation(this.dependencies, id, generation);
  }

  public recordPresentationAttempt(id: string, generation: number): Promise<boolean> {
    return recordPresentationAttempt(this.dependencies, id, generation);
  }

  public recordDeliveryFailure(id: string, generation: number, code: string): Promise<boolean> {
    return recordDeliveryFailure(this.dependencies, id, generation, code);
  }

  public bypass(
    id: string,
    generation: number,
    moderatorId: string,
    reason: string,
    actionRequestId?: string,
    expectedCaseRevision?: number
  ): Promise<CaptchaChallenge | null> {
    return bypass(
      this.dependencies,
      id,
      generation,
      moderatorId,
      reason,
      actionRequestId,
      expectedCaseRevision
    );
  }

  public cancelPendingForCase(verificationEventId: string): Promise<boolean> {
    return cancelPendingForCase(this.dependencies, verificationEventId);
  }

  public cancelPendingForDisabledServers(limit: number): Promise<CaptchaChallenge[]> {
    return cancelPendingForDisabledServers(this.dependencies, limit);
  }

  public cancelPendingForTerminalCases(limit: number): Promise<CaptchaChallenge[]> {
    return cancelPendingForTerminalCases(this.dependencies, limit);
  }

  public expirePending(now: Date, limit: number): Promise<CaptchaChallenge[]> {
    return expirePending(this.dependencies, now, limit);
  }

  public markStaleUndelivered(staleBefore: Date, limit: number): Promise<CaptchaChallenge[]> {
    return markStaleUndelivered(this.dependencies, staleBefore, limit);
  }

  public findExpiredNeedingAttention(limit: number): Promise<CaptchaChallenge[]> {
    return findExpiredNeedingAttention(this.dependencies, limit);
  }

  public findCancelledNeedingPresentation(limit: number): Promise<CaptchaChallenge[]> {
    return findCancelledNeedingPresentation(this.dependencies, limit);
  }

  public findBypassedNeedingPresentation(limit: number): Promise<CaptchaChallenge[]> {
    return findBypassedNeedingPresentation(this.dependencies, limit);
  }

  public findDeliveredNeedingPresentation(limit: number): Promise<CaptchaChallenge[]> {
    return findDeliveredNeedingPresentation(this.dependencies, limit);
  }

  public findPassedNeedingApplication(limit: number): Promise<CaptchaChallenge[]> {
    return findPassedNeedingApplication(this.dependencies, limit);
  }

  public findFailedNeedingAttention(limit: number): Promise<CaptchaChallenge[]> {
    return findFailedNeedingAttention(this.dependencies, limit);
  }

  public findDeliveryFailuresNeedingAttention(limit: number): Promise<CaptchaChallenge[]> {
    return findDeliveryFailuresNeedingAttention(this.dependencies, limit);
  }
}

export {
  CaptchaChallengeCaseChangedError,
  type CaptchaChallengeIssueInput,
  type CaptchaChallengeRetryInput,
  type CaptchaImageBinding,
  type CaptchaImageMaterialInput,
  type CaptchaImageMaterial,
  type ICaptchaChallengeRepository,
} from './captchaChallenges/contracts';
