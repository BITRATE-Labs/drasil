import { metadataToRecord } from '../../utils/metadataRecord';
import { Guild, GuildMember, PartialGuildMember, User } from 'discord.js';
import { AdminActionType, VerificationEvent, VerificationStatus } from '../../repositories/types';
import { ModerationOutcomeSource } from '../ModerationOutcomeService';
import { getResolutionModerationOutcomeType } from '../../utils/verificationResolution';
import type { UserModerationDependencies } from './dependencies';
import type { ObservedDiscordBanOptions, ObservedDiscordKickOptions } from './contracts';
import { clearDiscordPendingScreeningState } from './caseUpdates';
import { getActiveModerationOperation } from './operationMetadata';
import { tryAbandonRoleQuarantine } from './quarantine';
import {
  buildOutcomeMetadata,
  tryRecordModerationOutcomes,
  getUserAccountCreatedAt,
  getModerationTarget,
} from './outcomes';
import {
  finalizeExternallyResolvedVerificationEvent,
  getPendingVerificationEvents,
} from './terminalActions';

type DiscordOutcome = VerificationStatus.BANNED | VerificationStatus.KICKED;

interface Observation {
  status: DiscordOutcome;
  options: ObservedDiscordBanOptions;
  resolvedAt: Date;
  notes: string;
  outcomeMetadata: Record<string, unknown>;
}

async function recordObservedEvents(
  deps: UserModerationDependencies,
  pendingVerificationEvents: VerificationEvent[],
  observation: Observation
): Promise<VerificationEvent[]> {
  const { status, options, resolvedAt, notes, outcomeMetadata } = observation;
  const resolvedEvents: VerificationEvent[] = [];
  for (const pendingEvent of pendingVerificationEvents) {
    const eventToUpdate = {
      ...pendingEvent,
      status,
      resolved_by: options.actorId ?? null,
      resolved_at: resolvedAt,
      notes,
      metadata: {
        ...metadataToRecord(pendingEvent.metadata),
        ...outcomeMetadata,
        moderation_outcome_source: options.source,
        moderation_outcome_actor_id: options.actorId ?? null,
      } as VerificationEvent['metadata'],
    };
    const updatedEvent = await deps.verificationEventRepository.update(
      pendingEvent.id,
      eventToUpdate,
      status === VerificationStatus.BANNED
        ? { allowQuarantineOverride: true, deferReportBanEnforcement: true }
        : { allowQuarantineOverride: true }
    );
    if (!updatedEvent) {
      // A queued report ban can own the verification event. Its own cleanup will finish the case.
      if (status === VerificationStatus.BANNED) continue;
      throw new Error(`Failed to record observed Discord kick for case ${pendingEvent.id}.`);
    }
    resolvedEvents.push(updatedEvent);
  }
  return resolvedEvents;
}

async function finalizeObservedEvents(
  deps: UserModerationDependencies,
  events: VerificationEvent[],
  status: DiscordOutcome,
  options: ObservedDiscordBanOptions
): Promise<void> {
  for (const event of events)
    await finalizeExternallyResolvedVerificationEvent(
      deps,
      event,
      status,
      options.source,
      options.actorId
    );
}

async function publishObservedBan(
  deps: UserModerationDependencies,
  guild: Guild,
  user: User,
  options: ObservedDiscordBanOptions,
  resolvedEvents: VerificationEvent[],
  outcomeMetadata: Record<string, unknown>,
  resolvedAt: Date
): Promise<void> {
  await finalizeObservedEvents(deps, resolvedEvents, VerificationStatus.BANNED, options);
  await tryRecordModerationOutcomes(
    deps,
    {
      guildId: guild.id,
      userId: user.id,
      userTag: user.tag,
      username: user.username,
      accountCreatedAt: getUserAccountCreatedAt(user),
    },
    getResolutionModerationOutcomeType(VerificationStatus.BANNED),
    options.source,
    resolvedEvents,
    {
      actorId: options.actorId ?? null,
      reason: options.reason ?? null,
      metadata: outcomeMetadata,
      occurredAt: resolvedAt,
    }
  );

  void deps.productAnalyticsService.captureUserEvent(
    guild.id,
    user.id,
    'moderation action completed',
    { action_type: AdminActionType.BAN, source: options.source },
    {
      moderatorId: options.actorId ?? undefined,
      verificationEventId: resolvedEvents[0].id,
      detectionEventId: resolvedEvents[0].detection_event_id ?? undefined,
    }
  );
}

function observedBanDetails(
  user: User,
  options: ObservedDiscordBanOptions,
  resolvedAt: Date
): Observation {
  const notes = options.reason?.trim()
    ? `Observed Discord ban: ${options.reason.trim()}`
    : 'Observed Discord ban.';
  const outcomeMetadata = buildOutcomeMetadata(
    {
      source_detail: options.sourceDetail ?? 'guildBanAdd',
      audit_log_entry_id: options.auditLogEntryId ?? null,
    },
    user
  );
  return {
    status: VerificationStatus.BANNED,
    options,
    resolvedAt,
    notes,
    outcomeMetadata,
  };
}

export async function recordObservedDiscordBan(
  deps: UserModerationDependencies,
  guild: Guild,
  user: User,
  options: ObservedDiscordBanOptions
): Promise<number> {
  try {
    if (options.source === ModerationOutcomeSource.DRASIL) {
      return 0;
    }

    const resolvedAt = options.occurredAt ?? new Date();
    await clearDiscordPendingScreeningState(deps, guild.id, user.id, resolvedAt);

    const membership = await deps.serverMemberRepository.findByServerAndUser(guild.id, user.id);
    const verificationEvents = await deps.verificationEventRepository.findByUserAndServer(
      user.id,
      guild.id
    );
    const allPendingVerificationEvents = verificationEvents.filter(
      (event) => event.status === VerificationStatus.PENDING
    );
    const pendingVerificationEvents = allPendingVerificationEvents.filter(
      (event) => !getActiveModerationOperation(event.metadata)
    );
    if (pendingVerificationEvents.length === 0) {
      if (allPendingVerificationEvents.length > 0) {
        return 0;
      }
      await tryAbandonRoleQuarantine(
        deps,
        guild.id,
        user.id,
        'observed_discord_ban',
        options.actorId ?? null
      );
      return 0;
    }
    const observation = observedBanDetails(user, options, resolvedAt);
    const resolvedEvents = await recordObservedEvents(deps, pendingVerificationEvents, observation);
    if (resolvedEvents.length === 0) return 0;
    const currentMembership = await deps.serverMemberRepository.markBannedIfNotNewer(
      guild.id,
      user.id,
      resolvedAt,
      membership?.join_date ?? null
    );
    if (currentMembership)
      await tryAbandonRoleQuarantine(
        deps,
        guild.id,
        user.id,
        'observed_discord_ban',
        options.actorId ?? null
      );

    await publishObservedBan(
      deps,
      guild,
      user,
      options,
      resolvedEvents,
      observation.outcomeMetadata,
      resolvedAt
    );
    return resolvedEvents.length;
  } catch (error) {
    console.error(`Failed to record observed Discord ban for user ${user.id}:`, error);
    throw error;
  }
}

export async function recordObservedDiscordKick(
  deps: UserModerationDependencies,
  member: GuildMember | PartialGuildMember,
  options: ObservedDiscordKickOptions
): Promise<number> {
  try {
    if (options.source === ModerationOutcomeSource.DRASIL) {
      return 0;
    }

    const resolvedAt = options.occurredAt ?? new Date();
    await clearDiscordPendingScreeningState(deps, member.guild.id, member.id, resolvedAt);

    const pendingVerificationEvents = await getPendingVerificationEvents(deps, member);
    const notes = options.reason?.trim()
      ? `Observed Discord kick: ${options.reason.trim()}`
      : 'Observed Discord kick.';
    const outcomeMetadata = buildOutcomeMetadata(
      {
        source_detail: options.sourceDetail ?? 'guildMemberRemove',
        audit_log_entry_id: options.auditLogEntryId ?? null,
        membership_state: 'kicked',
        kicked_at: resolvedAt.toISOString(),
      },
      member.user,
      member
    );
    const resolvedEvents = await recordObservedEvents(deps, pendingVerificationEvents, {
      status: VerificationStatus.KICKED,
      options,
      resolvedAt,
      notes,
      outcomeMetadata,
    });
    await deps.serverMemberRepository.upsertMember(member.guild.id, member.id, {
      verification_status: VerificationStatus.KICKED,
      case_role_active: false,
      last_status_change: new Date(),
    });
    await tryAbandonRoleQuarantine(
      deps,
      member.guild.id,
      member.id,
      'observed_discord_kick',
      options.actorId ?? null
    );

    await finalizeObservedEvents(deps, resolvedEvents, VerificationStatus.KICKED, options);
    await tryRecordModerationOutcomes(
      deps,
      getModerationTarget(member),
      getResolutionModerationOutcomeType(VerificationStatus.KICKED),
      options.source,
      resolvedEvents,
      {
        actorId: options.actorId ?? null,
        reason: options.reason ?? null,
        metadata: outcomeMetadata,
        occurredAt: resolvedAt,
        recordWithoutVerificationEvent: true,
      }
    );

    void deps.productAnalyticsService.captureUserEvent(
      member.guild.id,
      member.id,
      'moderation action completed',
      { action_type: AdminActionType.KICK, source: options.source },
      {
        moderatorId: options.actorId ?? undefined,
        verificationEventId: resolvedEvents[0]?.id,
        detectionEventId: resolvedEvents[0]?.detection_event_id ?? undefined,
      }
    );

    return resolvedEvents.length;
  } catch (error) {
    console.error(`Failed to record observed Discord kick for user ${member.id}:`, error);
    throw error;
  }
}
