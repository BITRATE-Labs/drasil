import { GuildMember, PartialGuildMember, User } from 'discord.js';
import { AdminActionType, VerificationStatus, VerificationEvent } from '../../repositories/types';
import { getResolutionModerationOutcomeType } from '../../utils/verificationResolution';
import {
  ModerationOutcomeRecordInput,
  ModerationOutcomeSource,
  ModerationOutcomeType,
} from '../ModerationOutcomeService';
import type { UserModerationDependencies } from './dependencies';
import type { ModerationTarget } from './contracts';
import { buildUserSnapshot } from './operationMetadata';

export function formatError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  return String(error || 'Unknown error');
}

export function captureModerationAction(
  deps: UserModerationDependencies,
  member: GuildMember,
  actionType: AdminActionType,
  moderator?: User,
  verificationEventId?: string | null,
  detectionEventId?: string | null
): void {
  void deps.productAnalyticsService.captureUserEvent(
    member.guild.id,
    member.id,
    'moderation action completed',
    { action_type: actionType },
    {
      moderatorId: moderator?.id,
      verificationEventId: verificationEventId ?? undefined,
      detectionEventId: detectionEventId ?? undefined,
    }
  );
}

export function getModerationTarget(member: GuildMember | PartialGuildMember): ModerationTarget {
  return {
    guildId: member.guild.id,
    userId: member.id,
    userTag: member.user.tag,
    username: member.user.username,
    accountCreatedAt: getUserAccountCreatedAt(member.user),
  };
}

export function getUserAccountCreatedAt(user: User): Date | null {
  const createdTimestamp = (user as { createdTimestamp?: unknown }).createdTimestamp;
  if (typeof createdTimestamp !== 'number' || !Number.isFinite(createdTimestamp)) {
    return null;
  }

  return new Date(createdTimestamp);
}

export async function recordMemberRemoval(
  deps: UserModerationDependencies,
  member: GuildMember,
  moderator: User,
  status: VerificationStatus.KICKED | VerificationStatus.BANNED,
  resolvedEvents: readonly { event: VerificationEvent }[],
  verificationEvent: VerificationEvent | null,
  reason: string,
  detectionEventId?: string
): Promise<void> {
  await tryRecordModerationOutcomes(
    deps,
    getModerationTarget(member),
    getResolutionModerationOutcomeType(status),
    ModerationOutcomeSource.DRASIL,
    resolvedEvents.map((resolvedEvent) => resolvedEvent.event),
    {
      actorId: moderator.id,
      reason,
      detectionEventId: detectionEventId ?? verificationEvent?.detection_event_id ?? null,
      metadata: buildOutcomeMetadata({}, member.user, member),
      recordWithoutVerificationEvent: true,
    }
  );
}

export async function recordModerationOutcomes(
  deps: UserModerationDependencies,
  target: ModerationTarget,
  outcomeType: ModerationOutcomeType,
  source: ModerationOutcomeSource,
  verificationEvents: VerificationEvent[],
  options: {
    actorId?: string | null;
    reason?: string | null;
    detectionEventId?: string | null;
    metadata?: Record<string, unknown>;
    occurredAt?: Date;
    recordWithoutVerificationEvent?: boolean;
  } = {}
): Promise<void> {
  const moderationOutcomeService = deps.moderationOutcomeService;
  if (!moderationOutcomeService) {
    return;
  }

  const eventRecords = verificationEvents.length > 0 ? verificationEvents : [null];
  if (!options.recordWithoutVerificationEvent && verificationEvents.length === 0) {
    return;
  }

  await Promise.all(
    eventRecords.map((event) =>
      moderationOutcomeService.recordOutcome({
        server_id: target.guildId,
        user_id: target.userId,
        detection_event_id: options.detectionEventId ?? event?.detection_event_id ?? null,
        verification_event_id: event?.id ?? null,
        outcome_type: outcomeType,
        source,
        actor_id: options.actorId ?? null,
        reason: options.reason ?? null,
        occurred_at: options.occurredAt ?? null,
        metadata: (options.metadata ?? {}) as ModerationOutcomeRecordInput['metadata'],
        username: target.username,
        accountCreatedAt: target.accountCreatedAt,
      })
    )
  );
}

export async function tryRecordModerationOutcomes(
  deps: UserModerationDependencies,
  target: ModerationTarget,
  outcomeType: ModerationOutcomeType,
  source: ModerationOutcomeSource,
  verificationEvents: VerificationEvent[],
  options: Parameters<typeof recordModerationOutcomes>[5] = {}
): Promise<void> {
  try {
    await recordModerationOutcomes(deps, target, outcomeType, source, verificationEvents, options);
  } catch (error) {
    console.warn(
      `Failed to record ${outcomeType} moderation outcome for ${target.userId} in guild ${target.guildId}:`,
      error
    );
  }
}

export function buildOutcomeMetadata(
  metadata: Record<string, unknown> = {},
  user?: User,
  member?: GuildMember | PartialGuildMember
): Record<string, unknown> {
  return {
    ...metadata,
    ...(user ? { user_snapshot: buildUserSnapshot(user, member) } : {}),
  };
}

export function buildExternalResolutionActorLabel(
  source: ModerationOutcomeSource,
  actorId?: string | null
): string {
  if (actorId) {
    return actorId;
  }

  switch (source) {
    case ModerationOutcomeSource.NATIVE_DISCORD:
      return 'Discord native moderation';
    case ModerationOutcomeSource.EXTERNAL_BOT:
      return 'external Discord bot';
    case ModerationOutcomeSource.MIGRATION_OR_SYNC:
      return 'existing Discord ban sync';
    case ModerationOutcomeSource.UNKNOWN_EXTERNAL:
      return 'external Discord moderation';
    case ModerationOutcomeSource.DRASIL:
      return 'Drasil';
  }
}
