import type { Client, GuildMember } from 'discord.js';
import {
  captchaOutcomeSchema,
  type CaptchaOutcome,
  type CaptchaCommand,
} from '@drasil/application';
import type { IModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import type { ICaptchaChallengeService } from '../../services/CaptchaChallengeService';
import type { IUserModerationService } from '../../services/UserModerationService';
import type { IThreadManager } from '../../services/ThreadManager';
import type { INotificationManager } from '../../services/NotificationManager';
import {
  CaptchaChallenge,
  CaptchaChallengeRequestSource,
  ModerationActionRequest,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { DISCORD_UNKNOWN_MEMBER_ERROR_CODE, isDiscordErrorCode } from '../../utils/discordErrors';
import type { CaptchaAutoResolutionDecision } from '../../services/CaptchaChallengePolicy';
import {
  type ApplyPass,
  readMetadataString,
  readMetadataRecord,
  retiredCheck,
  validateMutationReceipt,
  matchesRecordedCaptchaMutation,
  matchesTrapRelease,
  protectedByCaseRole,
  stalePass,
  resumesPass,
} from './captchaReceipts';
import { CaptchaPresentation, captchaChallengeMatchesAttentionReason } from './captchaPresentation';

type TrapHoldReason = 'trap_check_held' | 'trap_role_review' | 'trap_compensation_failed';

interface PassContext {
  request: ModerationActionRequest;
  command: ApplyPass;
  challenge: CaptchaChallenge;
  verificationEvent: VerificationEvent;
  trap: boolean;
}

// Persisted presentation receipts and leases remain local to the worker runtime.
export class CaptchaEffects {
  private outcome: CaptchaOutcome | null = null;
  private readonly presentation: CaptchaPresentation;

  public constructor(
    repository: IModerationActionRequestRepository,
    private readonly verificationEventRepository: IVerificationEventRepository,
    private readonly client: Client,
    threadManager: IThreadManager,
    notificationManager: INotificationManager,
    private readonly userModerationService: IUserModerationService,
    private readonly captchaChallengeService: ICaptchaChallengeService
  ) {
    this.presentation = new CaptchaPresentation(
      repository,
      verificationEventRepository,
      threadManager,
      notificationManager,
      captchaChallengeService
    );
  }

  public takeOutcome(): CaptchaOutcome {
    if (!this.outcome) throw new Error('CAPTCHA workflow did not produce a receipt.');
    return this.outcome;
  }

  private async complete(outcome: unknown): Promise<void> {
    this.outcome = captchaOutcomeSchema.parse(outcome);
  }

  private async fetchGuildMember(serverId: string, userId: string): Promise<GuildMember> {
    return (await this.client.guilds.fetch(serverId)).members.fetch({ user: userId, force: true });
  }

  public async completeRecordedCaptchaMutation(
    request: ModerationActionRequest,
    operation: 'request' | 'retry' | 'bypass'
  ): Promise<boolean> {
    const receipt = readMetadataRecord(request.metadata, 'captcha_mutation_receipt');
    if (!receipt) {
      return false;
    }
    if (!request.target_user_id || !request.verification_event_id) {
      throw new Error('Security-check mutation receipt is invalid.');
    }
    const { challengeId, generation } = validateMutationReceipt(receipt, operation);
    const challenge = await this.captchaChallengeService.findByCaseId(
      request.verification_event_id
    );
    if (
      !challenge ||
      challenge.id !== challengeId ||
      challenge.verification_event_id !== request.verification_event_id ||
      challenge.server_id !== request.server_id ||
      challenge.user_id !== request.target_user_id
    ) {
      throw new Error('The recorded security-check mutation no longer matches its case.');
    }
    if (
      !matchesRecordedCaptchaMutation({
        challenge,
        operation,
        generation,
        actorId: request.actor_id,
        reason: readMetadataString(request.metadata, 'reason'),
      })
    ) {
      throw new Error('The recorded security-check mutation could not be verified.');
    }
    const currentGeneration = challenge.generation === generation;
    await this.complete({
      action_type: request.action_type,
      challenge_id: challengeId,
      generation,
      resumed: true,
      ...(operation === 'bypass'
        ? { bypassed: true }
        : { delivered: currentGeneration && challenge.delivered_at !== null }),
      target_user_id: request.target_user_id,
      verification_event_id: request.verification_event_id,
    });
    return true;
  }

  private async presentPass({
    request,
    challenge,
    trap,
    verificationEvent,
  }: PassContext): Promise<VerificationEvent> {
    try {
      return await this.presentation.requireCaptchaPassPresentation(
        request,
        verificationEvent,
        challenge
      );
    } catch (error) {
      if (trap && verificationEvent.status === VerificationStatus.PENDING)
        await this.requireTrapHold(
          request,
          verificationEvent,
          challenge,
          'trap_check_held',
          'Pass delivery could not be confirmed.'
        );
      throw error;
    }
  }

  private async recordHeldPass(
    { request, command, challenge, trap, verificationEvent }: PassContext,
    decision: Exclude<CaptchaAutoResolutionDecision, { status: 'eligible' }>
  ): Promise<void> {
    const { challengeId, generation } = command;
    if (
      trap &&
      decision.status === 'held' &&
      verificationEvent.status === VerificationStatus.PENDING
    ) {
      await this.requireTrapHold(
        request,
        verificationEvent,
        challenge,
        'trap_check_held',
        decision.detail
      );
    } else if (verificationEvent.status === VerificationStatus.PENDING) {
      const attentionReason =
        decision.status === 'held' ? 'automatic_resolution_held' : 'evidence_only_pass';
      await this.presentation.requireCaptchaAttention(
        request,
        verificationEvent,
        attentionReason,
        `captcha-attention:${challengeId}:${generation}:${attentionReason}`
      );
    }
    await this.complete({
      action_type: request.action_type,
      challenge_id: challengeId,
      effect: decision.status,
      generation,
      held_reason: decision.status === 'held' ? decision.reason : null,
      resolved: false,
      target_user_id: command.targetUserId,
      verification_event_id: command.caseId,
    });
  }

  private async loadMember(
    { request, command, trap }: PassContext,
    resumesCommittedResolution: boolean
  ): Promise<GuildMember | null> {
    let member: GuildMember | null;
    try {
      member = await this.fetchGuildMember(request.server_id, command.targetUserId);
    } catch (error) {
      if (
        (!trap || resumesCommittedResolution) &&
        !isDiscordErrorCode(error, DISCORD_UNKNOWN_MEMBER_ERROR_CODE)
      ) {
        throw error;
      }
      member = null;
    }
    return member;
  }

  private async unavailableMember(
    { request, command, challenge, trap, verificationEvent }: PassContext,
    resumesCommittedResolution: boolean
  ): Promise<void> {
    const { challengeId, generation } = command;
    if (resumesCommittedResolution) {
      throw new Error(
        `CAPTCHA case ${verificationEvent.id} was resolved, but the member is unavailable for finalization.`
      );
    }
    if (trap && verificationEvent.status === VerificationStatus.PENDING) {
      await this.requireTrapHold(
        request,
        verificationEvent,
        challenge,
        'trap_role_review',
        'Member unavailable.'
      );
    } else if (verificationEvent.status === VerificationStatus.PENDING) {
      await this.presentation.requireCaptchaAttention(
        request,
        verificationEvent,
        'automatic_resolution_held',
        `captcha-attention:${challengeId}:${generation}:automatic_resolution_held`
      );
    }
    await this.complete({
      action_type: request.action_type,
      challenge_id: challengeId,
      effect: 'held',
      generation,
      held_reason: 'member_unavailable',
      resolved: false,
      target_user_id: command.targetUserId,
      verification_event_id: command.caseId,
    });
  }

  private async resolvePass(
    { request, command, challenge, trap, verificationEvent }: PassContext,
    member: GuildMember,
    decision: CaptchaAutoResolutionDecision
  ): Promise<void> {
    const { challengeId, generation, expectedCaseRevision } = command;
    const result = await this.userModerationService.resolveCaptchaCase(member, {
      ...(decision.status === 'eligible' && decision.trap ? { trap: decision.trap } : {}),
      verificationEventId: command.caseId,
      challengeId,
      generation,
      expectedCaseRevision,
    });
    if (trap && result.status === 'held' && result.caseFinalized) {
      // The original release already committed. A later hold must not overwrite its evidence.
      await this.presentation.requireCaptchaAttention(
        request,
        verificationEvent,
        'trap_restriction_review',
        `captcha-attention:${challengeId}:${generation}:trap_restriction_review`
      );
    } else if (trap && result.status === 'held') {
      await this.requireTrapHold(
        request,
        verificationEvent,
        challenge,
        result.reason === 'trap_role_review' || result.reason === 'trap_compensation_failed'
          ? result.reason
          : 'trap_check_held'
      );
    } else if (
      result.status === 'held' &&
      verificationEvent.status === VerificationStatus.PENDING
    ) {
      await this.presentation.requireCaptchaAttention(
        request,
        verificationEvent,
        'automatic_resolution_held',
        `captcha-attention:${challengeId}:${generation}:automatic_resolution_held`
      );
    }
    await this.complete({
      action_type: request.action_type,
      challenge_id: challengeId,
      effect: result.status,
      ...(trap && result.caseFinalized ? { case_finalized: true } : {}),
      generation,
      held_reason: result.status === 'held' ? result.reason : null,
      resolved: result.status === 'resolved',
      target_user_id: command.targetUserId,
      verification_event_id: command.caseId,
    });
  }

  public async applyCaptchaPass(
    request: ModerationActionRequest,
    command: Extract<CaptchaCommand, { kind: 'apply_captcha_pass' }>
  ): Promise<void> {
    const { challengeId, generation, expectedCaseRevision } = command;
    let decision = await this.captchaChallengeService.evaluatePassedChallenge({
      challengeId,
      verificationEventId: command.caseId,
      targetUserId: command.targetUserId,
      generation,
      expectedCaseRevision,
    });
    const verificationEvent = await this.verificationEventRepository.findById(command.caseId);
    const challenge = await this.captchaChallengeService.findById(challengeId);
    if (!verificationEvent || !challenge) {
      throw new Error('Security-check completion presentation is unavailable.');
    }
    const trap = challenge.request_source === CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE;
    if (stalePass(request, command, verificationEvent, challenge)) {
      await this.complete({
        action_type: request.action_type,
        challenge_id: challengeId,
        generation,
        effect: 'held',
        held_reason: 'case_changed',
        resolved: false,
        target_user_id: command.targetUserId,
        verification_event_id: command.caseId,
      });
      return;
    }
    // The join resolver must never receive an unbound trap decision, even on a stale queue read.
    if (decision.status === 'eligible' && trap !== Boolean(decision.trap)) {
      decision = { status: 'held', reason: 'trap_check_held' };
    }
    const context = { request, command, verificationEvent, challenge, trap };
    context.verificationEvent = await this.presentPass(context);
    const resumesCommittedResolution = resumesPass(
      request,
      command,
      context.verificationEvent,
      decision.status === 'held'
    );
    if (decision.status !== 'eligible' && !resumesCommittedResolution)
      return this.recordHeldPass(context, decision);
    const member = await this.loadMember(context, resumesCommittedResolution);
    if (!member) return this.unavailableMember(context, resumesCommittedResolution);
    await this.resolvePass(context, member, decision);
  }

  private async checkFailedHold(
    event: VerificationEvent,
    challenge: CaptchaChallenge
  ): Promise<void> {
    const latest = await this.verificationEventRepository.findById(event.id);
    const latestChallenge = await this.captchaChallengeService.findById(challenge.id);
    if (
      latest?.status === VerificationStatus.PENDING &&
      latestChallenge?.generation === challenge.generation &&
      !retiredCheck(latest, challenge) &&
      readMetadataRecord(latest.metadata, 'trap_check_hold')?.reason !== 'trap_compensation_failed'
    )
      throw new Error('Failed to persist the trap-role check handoff.');
  }

  private async releaseHoldReason(
    event: VerificationEvent,
    challenge: CaptchaChallenge,
    reason: TrapHoldReason,
    release: Record<string, unknown>,
    confirmation: Record<string, unknown> | null
  ): Promise<TrapHoldReason | null> {
    if (!matchesTrapRelease(release, challenge, event)) return null;
    const member = await this.fetchGuildMember(challenge.server_id, challenge.user_id).catch(
      () => null
    );
    if (!protectedByCaseRole(member, challenge, release)) return 'trap_compensation_failed';
    return confirmation?.attempt_id === release.attempt_id ? null : reason;
  }

  private holdMetadata(
    challenge: CaptchaChallenge,
    prior: Record<string, unknown> | null,
    reason: TrapHoldReason,
    detail?: string
  ): { reason: TrapHoldReason; hold: Record<string, unknown> } {
    if (
      prior?.reason === 'trap_compensation_failed' ||
      (prior?.reason === 'trap_role_review' && reason !== 'trap_compensation_failed')
    )
      reason = prior.reason;
    const hold =
      prior && prior.reason === reason
        ? prior
        : {
            challenge_id: challenge.id,
            generation: challenge.generation,
            decision: 'staff',
            effect: 'held',
            reason,
            ...(detail ? { detail } : {}),
          };
    return { reason, hold };
  }

  private async requireTrapHold(
    request: ModerationActionRequest,
    event: VerificationEvent,
    challenge: CaptchaChallenge,
    reason: TrapHoldReason,
    detail?: string
  ): Promise<void> {
    // Re-read after the role call. An interrupted release remains a staff decision
    // even if policy changed or the retried worker can no longer inspect the member.
    const current = await this.verificationEventRepository.findById(event.id);
    if (
      !current ||
      current.status !== VerificationStatus.PENDING ||
      retiredCheck(current, challenge) ||
      current.server_id !== challenge.server_id ||
      current.user_id !== challenge.user_id
    )
      return;
    const prior = readMetadataRecord(current.metadata, 'trap_check_hold');
    const release = readMetadataRecord(current.metadata, 'trap_release');
    const confirmation = readMetadataRecord(current.metadata, 'trap_restriction_confirmed');
    const same = prior?.challenge_id === challenge.id && prior.generation === challenge.generation;
    if (prior && !same) return;
    if (release) {
      const nextReason = await this.releaseHoldReason(
        event,
        challenge,
        reason,
        release,
        confirmation
      );
      if (!nextReason) return;
      reason = nextReason;
    }
    const selected = this.holdMetadata(challenge, prior, reason, detail);
    reason = selected.reason;
    const hold = selected.hold;
    // A delayed worker must never replace a newer hold or resurrect a retired check.
    const saved = await this.verificationEventRepository.patchMetadata(
      event.id,
      {
        trap_check_hold: hold,
        ...(confirmation && release ? { trap_restriction_confirmed: null } : {}),
      },
      {
        expectedTrapConfirmation: confirmation,
        expectedCaseRevision: current.case_revision,
        expectedTrapHold: prior,
        expectedTrapRelease: release,
        expectedTrapPass: { id: challenge.id, generation: challenge.generation },
        touchUpdatedAt: false,
      }
    );
    if (!saved) return this.checkFailedHold(event, challenge);
    await this.presentation.requireCaptchaAttention(
      request,
      saved,
      reason,
      `captcha-attention:${challenge.id}:${challenge.generation}:${reason}`
    );
  }

  public async notifyCaptchaAttention(
    request: ModerationActionRequest,
    command: Extract<CaptchaCommand, { kind: 'notify_captcha_attention' }>
  ): Promise<void> {
    const { challengeId, generation, reason } = command;
    const [verificationEvent, challenge] = await Promise.all([
      this.verificationEventRepository.findById(command.caseId),
      this.captchaChallengeService.findByCaseId(command.caseId),
    ]);
    if (
      !verificationEvent ||
      verificationEvent.server_id !== request.server_id ||
      verificationEvent.user_id !== command.targetUserId
    ) {
      throw new Error('Security-check attention case binding is invalid.');
    }
    const challengeStateMatches = captchaChallengeMatchesAttentionReason(challenge, reason);
    if (
      (reason !== 'cancelled' &&
        reason !== 'bypassed' &&
        verificationEvent.status !== VerificationStatus.PENDING) ||
      !challenge ||
      challenge.id !== challengeId ||
      challenge.generation !== generation ||
      !challengeStateMatches
    ) {
      await this.complete({
        action_type: request.action_type,
        challenge_id: challengeId,
        generation,
        notified: false,
        reason,
        stale: true,
        target_user_id: command.targetUserId,
        verification_event_id: command.caseId,
      });
      return;
    }
    const presented = await this.presentation.requireCaptchaStatusPresentation(
      request,
      verificationEvent,
      challenge,
      reason
    );
    await this.complete({
      action_type: request.action_type,
      challenge_id: challengeId,
      generation,
      ...(reason === 'cancelled' || reason === 'bypassed'
        ? { presented }
        : { notified: presented }),
      reason,
      ...(!presented ? { stale: true } : {}),
      target_user_id: command.targetUserId,
      verification_event_id: command.caseId,
    });
  }
}
