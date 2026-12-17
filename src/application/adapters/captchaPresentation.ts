import { type CaptchaCommand } from '@drasil/application';
import type { IModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import type { ICaptchaChallengeService } from '../../services/CaptchaChallengeService';
import type { IThreadManager } from '../../services/ThreadManager';
import type {
  CaptchaAttentionReason,
  INotificationManager,
} from '../../services/NotificationManager';
import {
  CaptchaChallenge,
  CaptchaChallengeStatus,
  CaseContainmentStatus,
  CaseKind,
  ModerationActionRequest,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { CAPTCHA_PRESENTATION_ATTEMPT_PREFIX } from '../../utils/caseRoleRelease';
import { readMetadataString } from './captchaReceipts';

export function captchaChallengeMatchesAttentionReason(
  challenge: CaptchaChallenge | null,
  reason: Extract<CaptchaCommand, { kind: 'notify_captcha_attention' }>['reason']
): challenge is CaptchaChallenge {
  if (!challenge) return false;
  switch (reason) {
    case 'member_assistance':
      return (
        challenge.status === CaptchaChallengeStatus.PENDING &&
        challenge.provider === 'discord_image'
      );
    case 'delivery_failed':
      return (
        challenge.status === CaptchaChallengeStatus.PENDING &&
        challenge.delivered_at === null &&
        Boolean(challenge.delivery_error_code)
      );
    case 'cancelled':
      return challenge.status === CaptchaChallengeStatus.CANCELLED;
    case 'bypassed':
      return challenge.status === CaptchaChallengeStatus.BYPASSED;
    case 'expired':
      return challenge.status === CaptchaChallengeStatus.EXPIRED;
    case 'submission_limit':
      return challenge.status === CaptchaChallengeStatus.FAILED;
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

type AttentionReason = Extract<CaptchaCommand, { kind: 'notify_captcha_attention' }>['reason'];

export class CaptchaPresentation {
  constructor(
    private readonly repository: IModerationActionRequestRepository,
    private readonly verificationEventRepository: IVerificationEventRepository,
    private readonly threadManager: IThreadManager,
    private readonly notificationManager: INotificationManager,
    private readonly captchaChallengeService: ICaptchaChallengeService
  ) {}

  private async presentUnderClaim(
    claimed: VerificationEvent,
    attemptId: string,
    publish: () => Promise<void>
  ): Promise<VerificationEvent> {
    let presentationError: unknown = null;
    try {
      await publish();
    } catch (error) {
      presentationError = error;
    }

    const released = await this.verificationEventRepository.updateQuarantineAttempt(
      claimed.id,
      attemptId,
      {
        case_kind: CaseKind.STANDARD,
        attention_state: claimed.attention_state,
        containment_status: CaseContainmentStatus.NOT_APPLICABLE,
        parked_at: null,
        parked_by: null,
      }
    );
    if (!released) {
      throw new Error(`Failed to release CAPTCHA presentation claim for case ${claimed.id}.`);
    }
    if (presentationError) {
      throw presentationError;
    }
    return released;
  }

  async requireCaptchaPassPresentation(
    request: ModerationActionRequest,
    verificationEvent: VerificationEvent,
    challenge: CaptchaChallenge
  ): Promise<VerificationEvent> {
    if (verificationEvent.status !== VerificationStatus.PENDING) {
      await this.updateCaptchaPresentation(verificationEvent, challenge);
      return verificationEvent;
    }

    const attemptId = `${CAPTCHA_PRESENTATION_ATTEMPT_PREFIX}${challenge.id}:${challenge.generation}:passed`;
    const claimed = await this.verificationEventRepository.claimCaptchaPresentation({
      id: verificationEvent.id,
      serverId: verificationEvent.server_id,
      userId: verificationEvent.user_id,
      challengeId: challenge.id,
      generation: challenge.generation,
      expectedStatus: CaptchaChallengeStatus.PASSED,
      attemptId,
    });
    if (!claimed) {
      const current = await this.verificationEventRepository.findById(verificationEvent.id);
      if (!current) {
        throw new Error(`CAPTCHA case ${verificationEvent.id} is unavailable.`);
      }
      if (
        current.status !== VerificationStatus.PENDING ||
        current.case_kind !== CaseKind.STANDARD
      ) {
        await this.updateCaptchaPresentation(current, challenge);
        return current;
      }
      throw new Error(
        `CAPTCHA case ${verificationEvent.id} changed before completion could be presented.`
      );
    }

    return this.presentUnderClaim(claimed, attemptId, async () => {
      await this.updateCaptchaPresentation(claimed, challenge);
      await this.requireCaptchaThreadStatus(
        request,
        claimed,
        'CAPTCHA passed.',
        attemptId,
        `Failed to deliver CAPTCHA completion for case ${claimed.id}.`
      );
    });
  }

  private async updateCaptchaPresentation(
    verificationEvent: VerificationEvent,
    challenge: CaptchaChallenge,
    description = 'passed'
  ): Promise<void> {
    const presentationUpdated = this.notificationManager.updateCaptchaChallengePresentation
      ? await this.notificationManager.updateCaptchaChallengePresentation(
          verificationEvent,
          challenge
        )
      : false;
    if (!presentationUpdated) {
      throw new Error(
        `Failed to refresh ${description} CAPTCHA presentation for case ${verificationEvent.id}.`
      );
    }
  }

  private async requireCaptchaThreadStatus(
    request: ModerationActionRequest,
    verificationEvent: VerificationEvent,
    message: string,
    receipt: string,
    failureMessage: string
  ): Promise<void> {
    if (readMetadataString(request.metadata, 'captcha_thread_status_receipt') === receipt) {
      return;
    }
    const statusSent = await this.threadManager.sendCaptchaStatus(verificationEvent, message);
    if (!statusSent) {
      throw new Error(failureMessage);
    }
    const persisted = await this.repository.mergeMetadata(request.id, {
      captcha_thread_status_receipt: receipt,
    });
    if (!persisted) {
      throw new Error(`Failed to persist CAPTCHA status receipt for case ${verificationEvent.id}.`);
    }
  }

  async requireCaptchaAttention(
    request: ModerationActionRequest,
    verificationEvent: VerificationEvent,
    reason: CaptchaAttentionReason,
    receipt: string
  ): Promise<void> {
    if (readMetadataString(request.metadata, 'captcha_attention_receipt') === receipt) {
      return;
    }
    const notified = this.notificationManager.notifyCaptchaAttention
      ? await this.notificationManager.notifyCaptchaAttention(verificationEvent, reason)
      : false;
    if (!notified) {
      throw new Error(`Failed to notify moderators about CAPTCHA case ${verificationEvent.id}.`);
    }
    const persisted = await this.repository.mergeMetadata(request.id, {
      captcha_attention_receipt: receipt,
    });
    if (!persisted) {
      throw new Error(
        `Failed to persist CAPTCHA attention receipt for case ${verificationEvent.id}.`
      );
    }
  }

  private async unclaimedStatus(
    verificationEvent: VerificationEvent,
    challenge: CaptchaChallenge,
    reason: AttentionReason,
    canPresentAfterResolution: boolean
  ): Promise<boolean> {
    const [current, currentChallenge] = await Promise.all([
      this.verificationEventRepository.findById(verificationEvent.id),
      this.captchaChallengeService.findByCaseId(verificationEvent.id),
    ]);
    if (!current) {
      throw new Error(`CAPTCHA case ${verificationEvent.id} is unavailable.`);
    }
    const challengeStillMatches =
      currentChallenge?.id === challenge.id &&
      currentChallenge.generation === challenge.generation &&
      captchaChallengeMatchesAttentionReason(currentChallenge, reason);
    if (current.status !== VerificationStatus.PENDING) {
      if (canPresentAfterResolution && challengeStillMatches) {
        await this.updateCaptchaPresentation(current, currentChallenge, reason);
        return true;
      }
      return false;
    }
    if (!challengeStillMatches) {
      return false;
    }
    throw new Error(
      `CAPTCHA case ${verificationEvent.id} changed before ${reason} could be presented.`
    );
  }

  async requireCaptchaStatusPresentation(
    request: ModerationActionRequest,
    verificationEvent: VerificationEvent,
    challenge: CaptchaChallenge,
    reason: Extract<CaptchaCommand, { kind: 'notify_captcha_attention' }>['reason']
  ): Promise<boolean> {
    const canPresentAfterResolution = reason === 'cancelled' || reason === 'bypassed';
    if (verificationEvent.status !== VerificationStatus.PENDING) {
      if (canPresentAfterResolution) {
        await this.updateCaptchaPresentation(verificationEvent, challenge, reason);
      }
      return canPresentAfterResolution;
    }

    const attemptId = `${CAPTCHA_PRESENTATION_ATTEMPT_PREFIX}${challenge.id}:${challenge.generation}:${reason}`;
    const claimed = await this.verificationEventRepository.claimCaptchaPresentation({
      id: verificationEvent.id,
      serverId: verificationEvent.server_id,
      userId: verificationEvent.user_id,
      challengeId: challenge.id,
      generation: challenge.generation,
      expectedStatus: challenge.status,
      requireDeliveryError: reason === 'delivery_failed',
      attemptId,
    });
    if (!claimed)
      return this.unclaimedStatus(verificationEvent, challenge, reason, canPresentAfterResolution);
    await this.presentUnderClaim(claimed, attemptId, async () => {
      await this.updateCaptchaPresentation(claimed, challenge, reason);
      if (reason === 'cancelled') {
        await this.requireCaptchaThreadStatus(
          request,
          claimed,
          'This CAPTCHA is no longer active.',
          attemptId,
          `Failed to deliver cancelled CAPTCHA status for case ${claimed.id}.`
        );
      } else if (reason === 'member_assistance') {
        await this.requireCaptchaAttention(request, claimed, reason, `${attemptId}:attention`);
      } else if (reason !== 'bypassed') {
        await this.requireCaptchaThreadStatus(
          request,
          claimed,
          reason === 'delivery_failed'
            ? 'CAPTCHA delivery failed. Ask a moderator to retry.'
            : reason === 'expired'
              ? 'CAPTCHA expired. Ask a moderator for a new one.'
              : 'Too many incorrect attempts. Ask a moderator for a new CAPTCHA.',
          attemptId,
          `Failed to deliver CAPTCHA status for case ${claimed.id}.`
        );
        await this.requireCaptchaAttention(request, claimed, reason, `${attemptId}:attention`);
      }
    });
    return true;
  }
}
