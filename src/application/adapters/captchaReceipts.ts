import type { GuildMember } from 'discord.js';
import { type CaptchaCommand } from '@drasil/application';
import {
  CaptchaChallenge,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  ModerationActionRequest,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';

export function readMetadataString(metadata: unknown, key: string): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }

  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

export function readMetadataRecord(metadata: unknown, key: string): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }
  const value = (metadata as Record<string, unknown>)[key];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function validateMutationReceipt(
  receipt: Record<string, unknown>,
  operation: 'request' | 'retry' | 'bypass'
): { challengeId: string; generation: number } {
  const challengeId = typeof receipt.challenge_id === 'string' ? receipt.challenge_id : null;
  const generation =
    typeof receipt.generation === 'number' &&
    Number.isInteger(receipt.generation) &&
    receipt.generation >= 1
      ? receipt.generation
      : null;
  if (receipt.operation !== operation || !challengeId || generation === null) {
    throw new Error('Security-check mutation receipt is invalid.');
  }
  return { challengeId, generation };
}

export function retiredCheck(event: VerificationEvent, challenge: CaptchaChallenge): boolean {
  const metadata = event.metadata;
  return Boolean(
    metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    Array.isArray(metadata.trap_review_history) &&
    metadata.trap_review_history.some(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        entry.challenge_id === challenge.id &&
        entry.generation === challenge.generation
    )
  );
}

function moderatorRequested(
  row: Pick<CaptchaChallenge, 'request_source' | 'requested_by'> | undefined,
  actorId: string
): boolean {
  return (
    row?.request_source === CaptchaChallengeRequestSource.MODERATOR && row.requested_by === actorId
  );
}

export function matchesRecordedCaptchaMutation({
  challenge,
  operation,
  generation,
  actorId,
  reason,
}: {
  readonly challenge: CaptchaChallenge;
  readonly operation: 'request' | 'retry' | 'bypass';
  readonly generation: number;
  readonly actorId: string;
  readonly reason: string | null;
}): boolean {
  const generationHistory = challenge.history?.find((entry) => entry.generation === generation);
  const currentGeneration = challenge.generation === generation;
  const expectedBypassReason = reason?.trim().slice(0, 1000);
  if (operation !== 'bypass')
    return (
      moderatorRequested(generationHistory, actorId) ||
      (currentGeneration && moderatorRequested(challenge, actorId))
    );
  return (
    (generationHistory?.bypassed_by === actorId &&
      generationHistory.bypass_reason === expectedBypassReason) ||
    (currentGeneration &&
      challenge.status === CaptchaChallengeStatus.BYPASSED &&
      challenge.bypassed_by === actorId &&
      challenge.bypass_reason === expectedBypassReason)
  );
}

export type ApplyPass = Extract<CaptchaCommand, { kind: 'apply_captcha_pass' }>;

export function stalePass(
  request: ModerationActionRequest,
  command: ApplyPass,
  verificationEvent: VerificationEvent,
  challenge: CaptchaChallenge
): boolean {
  const { generation, challengeId, expectedCaseRevision } = command;
  return (
    retiredCheck(verificationEvent, challenge) ||
    challenge.generation !== generation ||
    challenge.id !== challengeId ||
    challenge.status !== CaptchaChallengeStatus.PASSED ||
    challenge.verification_event_id !== command.caseId ||
    challenge.user_id !== command.targetUserId ||
    challenge.server_id !== request.server_id ||
    challenge.case_revision_at_issue !== expectedCaseRevision
  );
}

export function resumesPass(
  request: ModerationActionRequest,
  command: ApplyPass,
  verificationEvent: VerificationEvent,
  held: boolean
): boolean {
  const { generation, challengeId, expectedCaseRevision } = command;
  const captchaResolution = readMetadataRecord(verificationEvent.metadata, 'captcha_resolution');
  return (
    held &&
    verificationEvent.status === VerificationStatus.VERIFIED &&
    verificationEvent.resolved_by === 'drasil:captcha' &&
    verificationEvent.server_id === request.server_id &&
    verificationEvent.user_id === command.targetUserId &&
    verificationEvent.case_revision === expectedCaseRevision &&
    captchaResolution?.challenge_id === challengeId &&
    captchaResolution.generation === generation
  );
}

export function matchesTrapRelease(
  release: Record<string, unknown>,
  challenge: CaptchaChallenge,
  event: VerificationEvent
): boolean {
  return !(
    release.challenge_id !== challenge.id ||
    release.generation !== challenge.generation ||
    release.case_id !== event.id ||
    release.user_id !== challenge.user_id ||
    release.server_id !== challenge.server_id ||
    release.case_revision !== challenge.case_revision_at_issue
  );
}

export function protectedByCaseRole(
  member: GuildMember | null,
  challenge: CaptchaChallenge,
  release: Record<string, unknown>
): boolean {
  return Boolean(
    member &&
    member.id === challenge.user_id &&
    member.guild.id === challenge.server_id &&
    member.joinedAt?.toISOString() === release.joined_at &&
    typeof release.case_role_id === 'string' &&
    member.roles.cache.has(release.case_role_id)
  );
}
