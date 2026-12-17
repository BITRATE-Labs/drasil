import { metadataToRecord } from '../../utils/metadataRecord';
import { parseReportBanState, snapshotReportBanCase } from '../../utils/reportBanState';
import { type ObservedBanResult } from '@drasil/application';
import { randomUUID } from 'crypto';
import { getReportBanAttemptToken } from '../../repositories/ModerationActionRequestRepository';
import { toStoredModerationEvidence } from '../ModerationEvidenceService';
import { GuildMember, Guild, User, PermissionFlagsBits } from 'discord.js';
import {
  type DetectionEvent,
  AdminActionType,
  ModerationActionRequest,
  ReportIntakeStatus,
  VerificationEvent,
} from '../../repositories/types';
import type { SecurityActionDependencies } from './dependencies';
import type { ReportBanReviewReference } from './contracts';
import { readString } from './detectionRecords';
import {
  getObservedDetectionForUser,
  hasObservedAction,
  updateDetectionMetadataForObservedAction,
  ensureObservedEntitiesExist,
} from './observedActions';
import { saveBanPhase, releaseBanPreparation } from './banLifecycle';
import { finishObservedBan } from './banFinalization';

export async function banObservedDetection(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionEventId: string,
  moderator: User,
  reason: string,
  request: ModerationActionRequest
): Promise<ObservedBanResult> {
  return executeObservedBan(
    deps,
    member.guild,
    member.id,
    member,
    detectionEventId,
    moderator,
    reason,
    request
  );
}

export async function banObservedDetectionById(
  deps: SecurityActionDependencies,
  guild: Guild,
  userId: string,
  detectionEventId: string,
  moderator: User,
  reason: string,
  request: ModerationActionRequest
): Promise<ObservedBanResult> {
  return executeObservedBan(
    deps,
    guild,
    userId,
    null,
    detectionEventId,
    moderator,
    reason,
    request
  );
}

async function checkReportBanReviewActor(guild: Guild, moderator: User): Promise<void> {
  const actor = await guild.members.fetch({ user: moderator.id, force: true });
  if (!actor.permissions.has(PermissionFlagsBits.BanMembers))
    throw new Error('Ban Members permission is required to review this operation.');
}

export async function prepareReportBanReview(
  deps: SecurityActionDependencies,
  guild: Guild,
  operationId: string,
  moderator: User
): Promise<ReportBanReviewReference> {
  await checkReportBanReviewActor(guild, moderator);
  if (!/^[0-9a-f-]{36}$/i.test(operationId))
    throw new Error('Use the operation ID from the ban receipt.');
  const request = await deps.actionRequests?.findById(operationId);
  const metadata = parseReportBanState(request?.metadata);
  const result = metadataToRecord(request?.result);
  if (
    !request ||
    request.server_id !== guild.id ||
    request.action_type !== 'ban_observed_detection' ||
    !request.target_user_id ||
    !request.updated_at ||
    metadata.report_ban_phase !== 'reconciliation_required' ||
    metadata.report_ban_confirmed_at ||
    metadataToRecord(result.observed_ban_result).status !== 'ban_outcome_unknown'
  )
    throw new Error('This operation is not awaiting uncertain-ban review.');
  const attemptToken = getReportBanAttemptToken(request);
  if (!attemptToken) throw new Error('The operation has no attempt identity.');
  return {
    operationId,
    attemptToken,
    updatedAt: request.updated_at,
    targetUserId: request.target_user_id,
    observedBanId: metadata.report_ban_observed_ban?.id,
  };
}

export async function reviewUncertainReportBan(
  deps: SecurityActionDependencies,
  guild: Guild,
  reference: ReportBanReviewReference,
  moderator: User,
  reason: string
): Promise<void> {
  await checkReportBanReviewActor(guild, moderator);
  if (!reason.trim() || reason.length > 1000)
    throw new Error('A review reason of 1 to 1000 characters is required.');
  const request = await deps.actionRequests?.findById(reference.operationId);
  if (
    !request ||
    request.server_id !== guild.id ||
    request.target_user_id !== reference.targetUserId
  )
    throw new Error('The review operation binding changed.');
  let absent = false;
  try {
    await guild.bans.fetch({ user: reference.targetUserId, force: true });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10026)
      absent = true;
    else throw error;
  }
  if (!absent)
    throw new Error('A current ban exists. Allow confirmed-ban reconciliation to finish.');
  const banAbsentCheckedAt = new Date();
  await deps.userRepository.getOrCreateUser(moderator.id, moderator.username);
  const reviewed = await deps.actionRequests?.reviewUncertainReportBan({
    ...reference,
    serverId: guild.id,
    actorId: moderator.id,
    reason,
    banAbsentCheckedAt,
  });
  if (!reviewed)
    throw new Error('The operation changed. Re-run the review command for its current state.');
}

interface ObservedBanBinding {
  request: ModerationActionRequest;
  guild: Guild;
  userId: string;
  detectionEventId: string;
  reportId: string | undefined;
  attemptToken: string;
}

function assertMatchingBanRequest(
  deps: SecurityActionDependencies,
  request: ModerationActionRequest,
  guild: Guild,
  userId: string,
  detectionEventId: string,
  moderator: User
): void {
  if (
    !deps.actionRequests ||
    request.server_id !== guild.id ||
    request.target_user_id !== userId ||
    request.detection_event_id !== detectionEventId ||
    request.actor_id !== moderator.id
  )
    throw new Error('Observed ban requires its matching queued request.');
}

async function claimObservedBan(
  deps: SecurityActionDependencies,
  binding: ObservedBanBinding,
  moderator: User,
  detection: DetectionEvent
): Promise<boolean> {
  const { request, guild, userId, detectionEventId, reportId, attemptToken } = binding;
  if (reportId) {
    const report = await deps.reportIntakeRepository?.claimBan({
      reportId,
      serverId: guild.id,
      targetUserId: userId,
      detectionEventId,
      operationId: request.id,
      attemptToken,
    });
    if (!report) throw new Error('Report is no longer available for this ban.');
  }
  const claimedDetection = await updateDetectionMetadataForObservedAction(
    deps,
    detection,
    moderator,
    AdminActionType.BAN,
    request.id,
    attemptToken
  );
  return Boolean(claimedDetection);
}

async function recordObservedBanTarget(
  deps: SecurityActionDependencies,
  binding: ObservedBanBinding,
  current: ModerationActionRequest,
  member: GuildMember | null,
  detectionId: string
): Promise<ModerationActionRequest> {
  const { guild, userId, request } = binding;
  const evidence = await deps.evidenceService.capture({ guildId: guild.id, userId, member });
  if (
    !(await deps.detectionEventsRepository.patchMetadata(detectionId, {
      moderation_evidence: toStoredModerationEvidence(evidence),
      report_ban_operation_id: request.id,
    }))
  )
    throw new Error('Could not persist moderation evidence.');
  const targetUser = member?.user ?? (await deps.client.users.fetch(userId).catch(() => null));
  const targetAvatarUrl =
    targetUser?.id === userId ? (targetUser as Partial<User>).displayAvatarURL?.() : undefined;
  return saveBanPhase(deps, current, {
    kind: 'record_target',
    report_ban_target_snapshot: {
      id: userId,
      ...(targetUser?.id === userId
        ? {
            tag: targetUser.tag,
            username: targetUser.username,
            ...(targetAvatarUrl ? { avatar_url: targetAvatarUrl } : {}),
            ...(Number.isFinite(targetUser.createdTimestamp)
              ? {
                  account_created_at: new Date(targetUser.createdTimestamp).toISOString(),
                }
              : {}),
          }
        : {}),
    },
  });
}

async function assertBanOwnership(
  deps: SecurityActionDependencies,
  binding: ObservedBanBinding
): Promise<void> {
  const { request, guild, userId, detectionEventId, reportId } = binding;
  if (reportId) {
    const report = await deps.reportIntakeRepository?.findById(reportId);
    if (
      !report ||
      report.status !== ReportIntakeStatus.SUBMITTED ||
      report.server_id !== guild.id ||
      report.confirmed_target_user_id !== userId ||
      metadataToRecord(report.metadata).report_ban_operation_id !== request.id
    )
      throw new Error('Report ban ownership changed.');
  }
  const latest = await deps.detectionEventsRepository.findById(detectionEventId);
  if (
    latest?.metadata?.report_ban_operation_id !== request.id ||
    latest.metadata.observed_action !== AdminActionType.BAN
  )
    throw new Error('Detection ban ownership changed.');
}

function assertPreparedCases(
  current: ModerationActionRequest,
  acquiredCases: VerificationEvent[],
  attemptId: string | null
): void {
  const prepared = parseReportBanState(current.metadata);
  const candidates = prepared.report_ban_cases ?? [];
  if (
    candidates.length !== acquiredCases.length ||
    candidates.some(
      (event) =>
        !acquiredCases.some(
          (acquired) => acquired.id === event.id && acquired.quarantine_attempt_id === attemptId
        )
    )
  )
    throw new Error('Acquired case set changed before enforcement.');
}

function isDiscordBanRejection(error: unknown, confirmed: boolean): boolean {
  const rejection =
    typeof error === 'object' && error !== null
      ? (error as { status?: number; code?: number })
      : {};
  return (
    !confirmed &&
    (rejection.code === 50013 ||
      rejection.code === 50001 ||
      (typeof rejection.status === 'number' &&
        rejection.status >= 400 &&
        rejection.status < 500 &&
        rejection.status !== 408))
  );
}

async function recordBanMembership(
  deps: SecurityActionDependencies,
  binding: ObservedBanBinding,
  current: ModerationActionRequest,
  member: GuildMember | null
): Promise<ModerationActionRequest> {
  const { guild, userId } = binding;
  await ensureObservedEntitiesExist(deps, guild.id, userId);
  const membership = await deps.serverMemberRepository.findByServerAndUser(guild.id, userId);
  const joinedAt = member ? member.joinedAt : membership?.join_date;
  return saveBanPhase(deps, current, {
    kind: 'record_membership',
    report_ban_membership_joined_at: joinedAt?.toISOString() ?? null,
  });
}

async function executeObservedBan(
  deps: SecurityActionDependencies,
  guild: Guild,
  userId: string,
  member: GuildMember | null,
  detectionEventId: string,
  moderator: User,
  reason: string,
  request: ModerationActionRequest
): Promise<ObservedBanResult> {
  const detection = await getObservedDetectionForUser(deps, guild.id, userId, detectionEventId);
  assertMatchingBanRequest(deps, request, guild, userId, detectionEventId, moderator);
  const reportId = readString(metadataToRecord(detection.metadata).reportIntakeId);
  if ((request.report_intake_id ?? undefined) !== reportId)
    throw new Error('Report binding changed before ban.');
  if (hasObservedAction(detection)) return { status: 'already_handled' };
  const attemptToken = getReportBanAttemptToken(request);
  if (!attemptToken) throw new Error('Report ban attempt identity is missing.');
  const binding = { request, guild, userId, detectionEventId, reportId, attemptToken };
  let current = await saveBanPhase(deps, request, {
    kind: 'prepare',
    report_ban_preparation_id: randomUUID(),
    report_ban_reason: reason,
    report_ban_source_detail: member ? null : 'ban_by_id',
    report_ban_membership_joined_at: null,
    report_ban_lease_until: new Date(Date.now() + 15 * 60_000).toISOString(),
  });
  const enforcement = { started: false };
  let confirmed = false;
  let confirmedAt: string | undefined;
  try {
    if (!(await claimObservedBan(deps, binding, moderator, detection))) {
      await releaseBanPreparation(deps, current);
      return { status: 'already_handled' };
    }
    current = await recordBanMembership(deps, binding, current, member);
    current = await recordObservedBanTarget(deps, binding, current, member, detection.id);
    const lifecycle = {
      operationId: request.id,
      attemptToken,
      prepare: async (cases: VerificationEvent[], attemptId: string): Promise<void> => {
        current = await saveBanPhase(deps, current, {
          kind: 'prepare_cases',
          report_ban_cases: cases.map(snapshotReportBanCase),
          report_ban_attempt_id: attemptId,
        });
      },
      beforeEnforcement: async (
        acquiredCases: VerificationEvent[],
        attemptId: string | null
      ): Promise<void> => {
        await assertBanOwnership(deps, binding);
        assertPreparedCases(current, acquiredCases, attemptId);
        current = await saveBanPhase(deps, current, {
          kind: 'start_enforcement',
          report_ban_enforcement_id: randomUUID(),
          report_ban_case_ids: acquiredCases.map((event) => event.id),
        });
        enforcement.started = true;
      },
    };
    if (member) await deps.userModerationService.performDiscordMemberBan(member, reason, lifecycle);
    else await deps.userModerationService.performDiscordBanById(guild, userId, reason, lifecycle);
    confirmed = true;
    confirmedAt = new Date().toISOString();
    current = await saveBanPhase(deps, current, {
      kind: 'confirm_discord',
      report_ban_confirmed_at: confirmedAt,
    });
    await finishObservedBan(deps, guild, moderator, current);
    return { status: 'banned' };
  } catch (error) {
    const rejectedByDiscord = isDiscordBanRejection(error, confirmed);
    if (!enforcement.started || rejectedByDiscord) {
      await releaseBanPreparation(deps, current);
      throw error;
    }
    const result: ObservedBanResult = {
      status: confirmed ? 'banned_updates_pending' : 'ban_outcome_unknown',
      operationId: request.id,
    };
    await scheduleBanReconciliation(deps, current, error, confirmed, confirmedAt).catch(
      (persistError) => console.error('Could not save ban reconciliation receipt:', persistError)
    );
    return result;
  }
}

async function scheduleBanReconciliation(
  deps: SecurityActionDependencies,
  request: ModerationActionRequest,
  error: unknown,
  confirmed: boolean,
  confirmedAt?: string
): Promise<void> {
  const metadata = parseReportBanState(request.metadata);
  const attempt =
    typeof metadata.report_ban_retry_count === 'number' ? metadata.report_ban_retry_count : 0;
  const delay = [60_000, 300_000, 900_000][attempt] ?? 3_600_000;
  const next = new Date(Date.now() + delay).toISOString();
  await saveBanPhase(deps, request, {
    kind: 'schedule_reconciliation',
    report_ban_phase: confirmed ? 'discord_confirmed' : 'reconciliation_required',
    report_ban_retry_count: attempt + 1,
    ...(confirmedAt ? { report_ban_confirmed_at: confirmedAt } : {}),
    report_ban_retry_at: next,
    report_ban_lease_until: next,
    report_ban_last_error: error instanceof Error ? error.message : String(error),
  });
}

export async function reconcileReportBan(
  deps: SecurityActionDependencies,
  request: ModerationActionRequest
): Promise<ObservedBanResult> {
  if (!request.target_user_id || !request.detection_event_id || !deps.actionRequests)
    throw new Error('Report ban operation is missing required bindings.');
  await getObservedDetectionForUser(
    deps,
    request.server_id,
    request.target_user_id,
    request.detection_event_id
  );
  const metadata = parseReportBanState(request.metadata);
  if (metadata.report_ban_phase === 'preparing') {
    await releaseBanPreparation(deps, request);
    await deps.actionRequests.fail(
      request.id,
      'Worker interrupted before enforcement. No ban was sent.',
      getReportBanAttemptToken(request)
    );
    return { status: 'already_handled' };
  }
  let confirmed = metadata.report_ban_phase === 'discord_confirmed';
  try {
    const guild = await deps.client.guilds.fetch(request.server_id);
    const moderator = await deps.client.users.fetch(request.actor_id);
    if (!confirmed) await guild.bans.fetch({ user: request.target_user_id, force: true });
    confirmed = true;
    const current = await saveBanPhase(deps, request, {
      kind: 'confirm_discord',
      report_ban_confirmed_at: metadata.report_ban_confirmed_at ?? new Date().toISOString(),
    });
    await finishObservedBan(deps, guild, moderator, current);
    return { status: 'banned' };
  } catch (error) {
    await scheduleBanReconciliation(deps, request, error, confirmed);
    return {
      status: confirmed ? 'banned_updates_pending' : 'ban_outcome_unknown',
      operationId: request.id,
    };
  }
}
