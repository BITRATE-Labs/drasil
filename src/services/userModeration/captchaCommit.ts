import { metadataToRecord } from '../../utils/metadataRecord';
import { GuildMember } from 'discord.js';
import { Prisma } from '../../db/prisma';

import { AdminActionType, VerificationEvent, VerificationStatus } from '../../repositories/types';
import { ModerationOutcomeSource } from '../ModerationOutcomeService';
import {
  CAPTCHA_FINALIZATION_ATTEMPT_PREFIX,
  CASE_ROLE_RELEASE_LEASE_MS,
} from '../../utils/caseRoleRelease';
import {
  getResolutionModerationOutcomeType,
  isTrapCheckResolution,
} from '../../utils/verificationResolution';
import type { UserModerationDependencies } from './dependencies';
import type { CaptchaCaseResolutionResult, CaptchaCaseResolutionInput } from './contracts';

import { deleteLiveQueueCaseMirror, deleteCaseAttention } from './caseUpdates';
import { recordModerationOutcomes, getModerationTarget } from './outcomes';

export function readCaptchaResolution(event: VerificationEvent | null): Record<string, unknown> {
  const resolution = metadataToRecord(event?.metadata ?? null).captcha_resolution;
  return resolution && typeof resolution === 'object' && !Array.isArray(resolution)
    ? (resolution as Record<string, unknown>)
    : {};
}

export async function finalizeCommittedCaptchaResolution(
  deps: UserModerationDependencies,
  member: GuildMember,
  completed: VerificationEvent,
  input: CaptchaCaseResolutionInput,
  resolvedAt: Date,
  actorId: string,
  actorLabel: string,
  roleQuarantineMetadata: Record<string, unknown> | null
): Promise<CaptchaCaseResolutionResult> {
  const current = await deps.verificationEventRepository.findById(completed.id);
  const currentCaptchaResolution = readCaptchaResolution(current);
  if (
    !current ||
    current.status !== VerificationStatus.VERIFIED ||
    current.resolved_by !== actorId ||
    current.case_revision !== input.expectedCaseRevision ||
    currentCaptchaResolution.challenge_id !== input.challengeId ||
    currentCaptchaResolution.generation !== input.generation
  ) {
    return { status: 'held', reason: 'case_changed' };
  }
  completed = current;
  const finalizationAttemptId = `${CAPTCHA_FINALIZATION_ATTEMPT_PREFIX}${input.challengeId}:${input.generation}`;
  const claimed = await deps.verificationEventRepository.claimCaptchaFinalization(
    {
      id: completed.id,
      serverId: member.guild.id,
      userId: member.id,
      expectedCaseRevision: input.expectedCaseRevision,
      challengeId: input.challengeId,
      generation: input.generation,
      resolvedBy: actorId,
      resolvedAt,
    },
    finalizationAttemptId,
    new Date(Date.now() - CASE_ROLE_RELEASE_LEASE_MS)
  );
  if (!claimed) {
    // A completed queue item is not rediscovered. Retry the receipt under a fresh case read.
    if (isTrapCheckResolution(completed))
      throw new Error(`Failed to claim CAPTCHA finalization for case ${completed.id}.`);
    return { status: 'held', reason: 'case_changed' };
  }
  try {
    await finalizeCaptchaResolvedVerificationEvent(
      deps,
      member,
      claimed,
      actorId,
      actorLabel,
      roleQuarantineMetadata
    );
    await ensureCaptchaModerationOutcome(
      deps,
      member,
      claimed,
      actorId,
      input.challengeId,
      roleQuarantineMetadata
    );
  } catch (error) {
    await deps.verificationEventRepository
      .releaseCaptchaFinalization(claimed.id, finalizationAttemptId)
      .catch((releaseError) => {
        console.error(
          `Failed to release CAPTCHA finalization for case ${claimed.id}:`,
          releaseError
        );
      });
    throw error;
  }
  const released = await deps.verificationEventRepository.releaseCaptchaFinalization(
    claimed.id,
    finalizationAttemptId
  );
  if (!released) {
    throw new Error(`Failed to release CAPTCHA finalization for case ${claimed.id}.`);
  }
  return { status: 'resolved' };
}

async function finalizeCaptchaResolvedVerificationEvent(
  deps: UserModerationDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  actorId: string,
  actorLabel: string,
  roleQuarantineMetadata: Record<string, unknown> | null
): Promise<void> {
  const existingActions =
    (await deps.adminActionService.getActionsForVerificationEvent?.(verificationEvent.id)) ?? [];
  const actionRecorded = existingActions.some(
    (action) =>
      action.action_type === AdminActionType.VERIFY &&
      action.admin_id === actorId &&
      action.new_status === VerificationStatus.VERIFIED
  );
  if (!actionRecorded) {
    const threadResolved = await deps.threadManager.resolveVerificationThread(
      verificationEvent,
      VerificationStatus.VERIFIED,
      actorLabel
    );
    if (!threadResolved) {
      throw new Error(`Failed to resolve CAPTCHA case thread ${verificationEvent.id}.`);
    }
    if (verificationEvent.notification_message_id) {
      const logged = await deps.notificationManager.logActionToMessage(
        verificationEvent,
        AdminActionType.VERIFY,
        { id: actorId }
      );
      if (!logged) {
        throw new Error(`Failed to log CAPTCHA resolution for case ${verificationEvent.id}.`);
      }
      await deps.notificationManager.updateNotificationButtons(
        verificationEvent,
        VerificationStatus.VERIFIED
      );
    }
    await deps.adminActionService.recordAction({
      server_id: member.guild.id,
      user_id: member.id,
      admin_id: actorId,
      verification_event_id: verificationEvent.id,
      detection_event_id: verificationEvent.detection_event_id,
      action_type: AdminActionType.VERIFY,
      previous_status: VerificationStatus.PENDING,
      new_status: VerificationStatus.VERIFIED,
      notes: 'Security check completed.',
      metadata: {
        actor_kind: 'system',
        actor_label: actorLabel,
        ...(isTrapCheckResolution(verificationEvent) && verificationEvent.resolved_at
          ? { captcha_resolved_at: verificationEvent.resolved_at.toISOString() }
          : {}),
        ...(roleQuarantineMetadata ? { role_quarantine: roleQuarantineMetadata } : {}),
      } as unknown as Prisma.JsonValue,
    });
  }
  await deleteLiveQueueCaseMirror(deps, verificationEvent.id);
  await deleteCaseAttention(deps, verificationEvent.id);
}

async function ensureCaptchaModerationOutcome(
  deps: UserModerationDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  actorId: string,
  challengeId: string,
  roleQuarantineMetadata: Record<string, unknown> | null
): Promise<void> {
  const outcomeType = getResolutionModerationOutcomeType(VerificationStatus.VERIFIED);
  const existingOutcomes =
    (await deps.moderationOutcomeService?.findOutcomesForVerificationEvent?.(
      verificationEvent.id
    )) ?? [];
  if (
    existingOutcomes.some(
      (outcome) =>
        outcome.outcome_type === outcomeType &&
        outcome.source === ModerationOutcomeSource.DRASIL &&
        outcome.actor_id === actorId
    )
  ) {
    return;
  }
  await recordModerationOutcomes(
    deps,
    getModerationTarget(member),
    outcomeType,
    ModerationOutcomeSource.DRASIL,
    [verificationEvent],
    {
      actorId,
      ...(isTrapCheckResolution(verificationEvent) && verificationEvent.resolved_at
        ? { occurredAt: verificationEvent.resolved_at }
        : {}),
      metadata: {
        captcha_challenge_id: challengeId,
        ...(roleQuarantineMetadata ? { role_quarantine: roleQuarantineMetadata } : {}),
      },
    }
  );
}
