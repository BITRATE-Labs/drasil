import { metadataToRecord } from '../../utils/metadataRecord';
import { randomUUID } from 'node:crypto';
import { GuildMember, User } from 'discord.js';
import { trapReleaseMarker, type TrapCheckBinding } from '../../repositories/trapCheck';
import {
  prepareTrapRelease,
  compensateTrapRelease,
  trapReleaseConfirmed,
  type TrapReleaseHold,
} from '../captcha/trapRelease';
import {
  type ServerMember,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { isTrapCheckResolution } from '../../utils/verificationResolution';
import type { UserModerationDependencies } from './dependencies';
import type { CaptchaCaseResolutionResult, CaptchaCaseResolutionInput } from './contracts';

import { readCaptchaResolution, finalizeCommittedCaptchaResolution } from './captchaCommit';
import { tryRestoreRoleQuarantine, reapplyRoleQuarantineForPendingCase } from './quarantine';

const actorId = 'drasil:captcha';
const actorLabel = 'Drasil security check';

interface CommittedCase {
  member: GuildMember;
  completed: VerificationEvent;
  resolvedAt: Date;
}

function matchesCommittedResolution(
  verificationEvent: VerificationEvent,
  member: GuildMember,
  input: CaptchaCaseResolutionInput,
  captchaResolution: Record<string, unknown>
): boolean {
  return (
    verificationEvent.status === VerificationStatus.VERIFIED &&
    verificationEvent.resolved_by === actorId &&
    verificationEvent.server_id === member.guild.id &&
    verificationEvent.user_id === member.id &&
    verificationEvent.case_revision === input.expectedCaseRevision &&
    captchaResolution.challenge_id === input.challengeId &&
    captchaResolution.generation === input.generation
  );
}

function pendingCaseChanged(
  verificationEvent: VerificationEvent,
  member: GuildMember,
  input: CaptchaCaseResolutionInput
): boolean {
  return (
    verificationEvent.server_id !== member.guild.id ||
    verificationEvent.user_id !== member.id ||
    verificationEvent.status !== VerificationStatus.PENDING ||
    verificationEvent.case_kind !== CaseKind.STANDARD ||
    verificationEvent.containment_status === CaseContainmentStatus.IN_PROGRESS ||
    verificationEvent.case_revision !== input.expectedCaseRevision
  );
}

function currentTrapRestriction(
  verificationEvent: VerificationEvent,
  member: GuildMember,
  captchaResolution: Record<string, unknown>
): boolean | null {
  if (
    !isTrapCheckResolution(verificationEvent) ||
    typeof captchaResolution.case_role_id !== 'string' ||
    typeof captchaResolution.trap_role_id !== 'string' ||
    typeof captchaResolution.joined_at !== 'string'
  )
    return null;
  return (
    member.joinedAt?.toISOString() !== captchaResolution.joined_at ||
    member.roles.cache.has(captchaResolution.case_role_id) ||
    member.roles.cache.has(captchaResolution.trap_role_id)
  );
}

export async function resolveCaptchaCase(
  deps: UserModerationDependencies,
  member: GuildMember,
  input: CaptchaCaseResolutionInput
): Promise<CaptchaCaseResolutionResult> {
  const verificationEvent = await deps.verificationEventRepository.findById(
    input.verificationEventId
  );
  if (!verificationEvent) {
    return { status: 'held', reason: 'case_changed' };
  }
  const captchaResolution = readCaptchaResolution(verificationEvent);
  const alreadyResolvedByCaptcha = matchesCommittedResolution(
    verificationEvent,
    member,
    input,
    captchaResolution
  );
  if (!alreadyResolvedByCaptcha && pendingCaseChanged(verificationEvent, member, input)) {
    return { status: 'held', reason: 'case_changed' };
  }

  const trap = input.trap;
  const releaseAttemptId = randomUUID();
  const trapCase =
    !!trap ||
    metadataToRecord(verificationEvent.metadata).trap_protocol_revision !== undefined ||
    captchaResolution.protocol_revision !== undefined;
  let currentRestriction = false;
  if (trapCase && alreadyResolvedByCaptcha) {
    const restriction = currentTrapRestriction(verificationEvent, member, captchaResolution);
    if (restriction === null) return { status: 'held', reason: 'trap_role_review' };
    currentRestriction = restriction;
  } else if (trapCase && !trap) return { status: 'held', reason: 'trap_check_held' };
  let completed = verificationEvent;
  let resolvedAt = verificationEvent.resolved_at ?? new Date();
  if (!alreadyResolvedByCaptcha) {
    const result = await resolvePendingCaptchaCase(
      deps,
      member,
      input,
      verificationEvent,
      releaseAttemptId
    );
    if ('status' in result) return result;
    ({ member, completed, resolvedAt } = result);
  }

  const committed = { member, completed, resolvedAt };
  if (trapCase)
    return finalizeTrapCase(
      deps,
      committed,
      input,
      alreadyResolvedByCaptcha,
      currentRestriction,
      captchaResolution
    );
  return finalizeStandardCase(deps, committed, input, alreadyResolvedByCaptcha);
}

async function prepareTrapMember(
  deps: UserModerationDependencies,
  member: GuildMember,
  input: CaptchaCaseResolutionInput,
  verificationEvent: VerificationEvent,
  releaseAttemptId: string,
  trap: TrapCheckBinding
): Promise<GuildMember | TrapReleaseHold> {
  if (
    !deps.captchaChallengeRepository ||
    !deps.roleGateService ||
    trap.verificationEventId !== verificationEvent.id ||
    trap.serverId !== member.guild.id ||
    trap.userId !== member.id ||
    trap.caseRevision !== input.expectedCaseRevision ||
    (trap.snapshotId && !deps.roleQuarantineService)
  )
    return 'trap_check_held';
  return prepareTrapRelease({
    member,
    events: deps.verificationEventRepository,
    releaseAttemptId,
    trap,
    actorId,
    challengeId: input.challengeId,
    generation: input.generation,
    roles: deps.roleManager,
    gate: deps.roleGateService,
    challenges: deps.captchaChallengeRepository,
  }).catch(() => 'trap_role_review' as const);
}

async function resolvePendingCaptchaCase(
  deps: UserModerationDependencies,
  member: GuildMember,
  input: CaptchaCaseResolutionInput,
  verificationEvent: VerificationEvent,
  releaseAttemptId: string
): Promise<CommittedCase | CaptchaCaseResolutionResult> {
  const trap = input.trap;
  const compensate = (target: TrapCheckBinding): Promise<TrapReleaseHold> =>
    compensateTrapRelease(
      member,
      target,
      deps.verificationEventRepository,
      deps.roleManager,
      trapReleaseMarker(target, input.challengeId, input.generation, releaseAttemptId)
    );
  const pendingEvents = (
    await deps.verificationEventRepository.findByUserAndServer(member.id, member.guild.id)
  ).filter((event) => event.status === VerificationStatus.PENDING);
  if (pendingEvents.some((event) => event.id !== verificationEvent.id)) {
    return { status: 'held', reason: 'other_pending_case' };
  }

  if (trap) {
    const prepared = await prepareTrapMember(
      deps,
      member,
      input,
      verificationEvent,
      releaseAttemptId,
      trap
    );
    if (typeof prepared === 'string') return { status: 'held', reason: prepared };
    member = prepared;
    const removed = await deps.roleManager
      .removeCaseRole(member, trap.caseRoleId)
      .catch(() => false);
    if (!removed || !(await trapReleaseConfirmed(member, trap)))
      return {
        status: 'held',
        reason: await compensate(trap),
      };
  } else {
    const roleRemoved = await deps.roleManager.removeCaseRole(member);
    if (!roleRemoved) {
      throw new Error(`Failed to remove case role from ${member.user.tag}`);
    }
  }
  return commitCaseRelease(
    deps,
    member,
    input,
    verificationEvent,
    releaseAttemptId,
    trap,
    compensate
  );
}

async function commitCaseRelease(
  deps: UserModerationDependencies,
  member: GuildMember,
  input: CaptchaCaseResolutionInput,
  verificationEvent: VerificationEvent,
  releaseAttemptId: string,
  trap: TrapCheckBinding | undefined,
  compensate: (target: TrapCheckBinding) => Promise<TrapReleaseHold>
): Promise<CommittedCase | CaptchaCaseResolutionResult> {
  const resolvedAt = new Date();
  let committed: VerificationEvent | null;
  try {
    committed = await deps.verificationEventRepository.completeCaptchaVerification({
      ...(trap ? { trap, releaseAttemptId } : {}),
      id: verificationEvent.id,
      serverId: member.guild.id,
      userId: member.id,
      expectedCaseRevision: input.expectedCaseRevision,
      challengeId: input.challengeId,
      generation: input.generation,
      resolvedBy: actorId,
      resolvedAt,
    });
  } catch (error) {
    if (trap) {
      const reason = await compensate(trap);
      if (reason === 'trap_compensation_failed') return { status: 'held', reason };
      // A lost database acknowledgement may already be committed. The worker can rediscover it.
      throw error;
    }
    await restoreAfterCommitError(deps, member);
    throw error;
  }
  if (!committed) {
    if (trap)
      return {
        status: 'held',
        reason: await compensate(trap),
      };
    const currentPendingEvents = (
      await deps.verificationEventRepository.findByUserAndServer(member.id, member.guild.id)
    ).filter((event) => event.status === VerificationStatus.PENDING);
    if (currentPendingEvents.length > 0) {
      const roleRestored = await deps.roleManager.assignCaseRole(member);
      if (!roleRestored) {
        throw new Error(`Failed to restore case role for ${member.user.tag}`);
      }
    }
    return { status: 'held', reason: 'case_changed' };
  }
  return { member, completed: committed, resolvedAt };
}

async function restoreAfterCommitError(
  deps: UserModerationDependencies,
  member: GuildMember
): Promise<void> {
  const currentPendingEvents = await deps.verificationEventRepository
    .findByUserAndServer(member.id, member.guild.id)
    .then((events) => events.filter((event) => event.status === VerificationStatus.PENDING))
    .catch((reloadError) => {
      console.error(
        `Failed to reload CAPTCHA case state for ${member.user.tag} after completion failed:`,
        reloadError
      );
      return null;
    });
  if (currentPendingEvents === null || currentPendingEvents.length > 0) {
    const roleRestored = await deps.roleManager.assignCaseRole(member).catch(() => false);
    if (!roleRestored) {
      console.error(
        `Failed to restore case role for ${member.user.tag} after CAPTCHA completion failed.`
      );
    }
  }
}

// Only the committed trap transaction owns access changes. Finish the original case
// before reporting any later restriction, even if it reuses the same Discord role.
async function finalizeTrapCase(
  deps: UserModerationDependencies,
  { member, completed, resolvedAt }: CommittedCase,
  input: CaptchaCaseResolutionInput,
  alreadyResolvedByCaptcha: boolean,
  currentRestriction: boolean,
  captchaResolution: Record<string, unknown>
): Promise<CaptchaCaseResolutionResult> {
  const finalization = await finalizeCommittedCaptchaResolution(
    deps,
    member,
    completed,
    input,
    completed.resolved_at ?? resolvedAt,
    actorId,
    actorLabel,
    null
  );
  if (finalization.status !== 'resolved') return finalization;
  const remainingPending = (
    await deps.verificationEventRepository.findByUserAndServer(member.id, member.guild.id)
  ).filter((event) => event.status === VerificationStatus.PENDING);
  const storedMember = alreadyResolvedByCaptcha
    ? await deps.serverMemberRepository.findByServerAndUser(member.guild.id, member.id)
    : null;
  if (remainingPending.length)
    return { status: 'held', reason: 'other_pending_case', caseFinalized: true };
  if (
    alreadyResolvedByCaptcha &&
    (currentRestriction ||
      !storedMember ||
      storedMember.join_date?.toISOString() !== captchaResolution.joined_at ||
      storedMember.case_role_active !== false ||
      storedMember.verification_status !== VerificationStatus.VERIFIED ||
      storedMember.discord_member_pending !== false)
  )
    return { status: 'held', reason: 'trap_role_review', caseFinalized: true };
  return { status: 'resolved' };
}

async function reconcileMemberAccess(
  deps: UserModerationDependencies,
  member: GuildMember,
  remainingPending: VerificationEvent[],
  alreadyResolvedByCaptcha: boolean,
  storedMember: ServerMember | null
): Promise<void> {
  if (
    remainingPending.length > 0 &&
    (!alreadyResolvedByCaptcha || storedMember?.case_role_active !== true)
  ) {
    const roleRestored = await deps.roleManager.assignCaseRole(member);
    if (!roleRestored) {
      throw new Error(`Failed to preserve case role for ${member.user.tag}`);
    }
  } else if (
    alreadyResolvedByCaptcha &&
    remainingPending.length === 0 &&
    storedMember?.case_role_active === true
  ) {
    const roleRemoved = await deps.roleManager.removeCaseRole(member);
    if (!roleRemoved) {
      throw new Error(`Failed to reconcile case role for ${member.user.tag}`);
    }
  }
}

async function finalizeStandardCase(
  deps: UserModerationDependencies,
  { member, completed, resolvedAt }: CommittedCase,
  input: CaptchaCaseResolutionInput,
  alreadyResolvedByCaptcha: boolean
): Promise<CaptchaCaseResolutionResult> {
  const remainingPending = (
    await deps.verificationEventRepository.findByUserAndServer(member.id, member.guild.id)
  ).filter((event) => event.status === VerificationStatus.PENDING);
  const storedMember = alreadyResolvedByCaptcha
    ? await deps.serverMemberRepository.findByServerAndUser(member.guild.id, member.id)
    : null;
  await reconcileMemberAccess(
    deps,
    member,
    remainingPending,
    alreadyResolvedByCaptcha,
    storedMember
  );
  const restoreResult =
    remainingPending.length === 0
      ? await tryRestoreRoleQuarantine(deps, member, completed, { id: actorId } as User, {
          canRestoreRole: async () =>
            !(
              await deps.verificationEventRepository.findByUserAndServer(member.id, member.guild.id)
            ).some((event) => event.status === VerificationStatus.PENDING),
        })
      : { verificationEvent: completed, metadata: null };
  completed = restoreResult.verificationEvent ?? completed;
  const pendingAfterRestoration = (
    await deps.verificationEventRepository.findByUserAndServer(member.id, member.guild.id)
  ).filter((event) => event.status === VerificationStatus.PENDING);
  const state = { member, completed, resolvedAt };
  if (pendingAfterRestoration.length > 0) {
    return preservePendingAccess(
      deps,
      state,
      input,
      pendingAfterRestoration,
      restoreResult.metadata,
      true
    );
  }

  const finalizedMember = await markVerified(
    deps,
    member,
    alreadyResolvedByCaptcha,
    storedMember,
    resolvedAt
  );
  if (!finalizedMember) {
    const pendingAtFinalWrite = (
      await deps.verificationEventRepository.findByUserAndServer(member.id, member.guild.id)
    ).filter((event) => event.status === VerificationStatus.PENDING);
    if (pendingAtFinalWrite.length === 0) {
      throw new Error(`Failed to finalize member state for CAPTCHA case ${completed.id}.`);
    }
    return preservePendingAccess(
      deps,
      state,
      input,
      pendingAtFinalWrite,
      restoreResult.metadata,
      false
    );
  }
  return finalizeCommittedCaptchaResolution(
    deps,
    member,
    completed,
    input,
    resolvedAt,
    actorId,
    actorLabel,
    restoreResult.metadata
  );
}

async function markVerified(
  deps: UserModerationDependencies,
  member: GuildMember,
  alreadyResolvedByCaptcha: boolean,
  storedMember: ServerMember | null,
  resolvedAt: Date
): Promise<boolean> {
  const memberStateChanged =
    !alreadyResolvedByCaptcha ||
    !storedMember ||
    storedMember.case_role_active !== false ||
    storedMember.verification_status !== VerificationStatus.VERIFIED;
  const finalizedMember = await deps.serverMemberRepository.markVerifiedIfNoPendingCase(
    member.guild.id,
    member.id,
    {
      ...(memberStateChanged ? { lastStatusChange: new Date() } : {}),
      lastVerifiedAt: resolvedAt.toISOString(),
      updatedBy: actorId,
    }
  );
  return Boolean(finalizedMember);
}

async function preservePendingAccess(
  deps: UserModerationDependencies,
  { member, completed, resolvedAt }: CommittedCase,
  input: CaptchaCaseResolutionInput,
  pending: VerificationEvent[],
  metadata: Record<string, unknown> | null,
  writePendingState: boolean
): Promise<CaptchaCaseResolutionResult> {
  const roleRestored = await deps.roleManager.assignCaseRole(member);
  if (!roleRestored) {
    throw new Error(`Failed to preserve case role for ${member.user.tag}`);
  }
  await reapplyRoleQuarantineForPendingCase(deps, member, pending[0], actorId);
  if (writePendingState) {
    await deps.serverMemberRepository.upsertMember(member.guild.id, member.id, {
      case_role_active: true,
      verification_status: VerificationStatus.PENDING,
      last_status_change: new Date(),
      updated_by: actorId,
    });
  }
  const heldReason = pending.some((event) => event.id === completed.id)
    ? 'case_changed'
    : 'other_pending_case';
  const finalization = await finalizeCommittedCaptchaResolution(
    deps,
    member,
    completed,
    input,
    resolvedAt,
    actorId,
    actorLabel,
    metadata
  );
  if (finalization.status !== 'resolved') {
    return finalization;
  }
  return {
    status: 'held',
    reason: heldReason,
  };
}
