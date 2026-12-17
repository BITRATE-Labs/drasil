import { AuditLogEvent, GuildBan, GuildMember, PartialGuildMember } from 'discord.js';
import { isDiscordUnknownBanError } from '../../utils/discordErrors';
import {
  ObservedDiscordBanOptions,
  ObservedDiscordKickOptions,
} from '../../services/UserModerationService';
import { ModerationOutcomeSource } from '../../services/ModerationOutcomeService';
import type { EventDependencies } from './dependencies';
import { cancelManualIntakeForMember } from './manualIntake';
import { deletePendingScreeningQueueItem } from './membership';
import {
  resolveAuditLogOutcomeSource,
  isRecentAuditLogEntry,
  getAuditLogEntryDate,
} from './auditLog';

export async function handleGuildBanAdd(deps: EventDependencies, ban: GuildBan): Promise<void> {
  try {
    void deps.welcomeCleanup?.cleanupAfterBan(ban.guild, ban.user);
  } catch (error) {
    console.warn('Could not start welcome cleanup after ban:', error);
  }
  if (!deps.userModerationService) {
    return;
  }

  try {
    const options = await resolveObservedBanOptions(deps, ban);
    const resolvedCount = await deps.userModerationService.recordObservedDiscordBan(
      ban.guild,
      ban.user,
      options
    );
    if (resolvedCount > 0) {
      console.log(
        `Resolved ${resolvedCount} pending case(s) for ${ban.user.tag} after observing Discord ban in guild ${ban.guild.id}.`
      );
    }
  } catch (error) {
    console.error(`Error handling guild ban for ${ban.user.id} in guild ${ban.guild.id}:`, error);
  }
}

export async function handleGuildMemberRemove(
  deps: EventDependencies,
  member: GuildMember | PartialGuildMember
): Promise<void> {
  deps.reportMemberDirectory?.invalidate(member.guild.id);
  cancelManualIntakeForMember(deps, member.guild.id, member.id);

  if (!deps.userModerationService) {
    await deletePendingScreeningQueueItem(deps, member.guild.id, member.id);
    return;
  }

  try {
    if (!(await isDefinitelyNotBanned(member))) {
      return;
    }

    const kickOptions = await resolveObservedKickOptions(deps, member);
    if (kickOptions) {
      const kickedCount = await deps.userModerationService.recordObservedDiscordKick(
        member,
        kickOptions
      );
      if (kickedCount > 0) {
        console.log(
          `Resolved ${kickedCount} pending case(s) for ${member.user.tag} after observing Discord kick in guild ${member.guild.id}.`
        );
      }
      return;
    }

    const markedCount = await deps.userModerationService.recordMemberLeftGuild(member);
    if (markedCount > 0) {
      console.log(
        `Marked ${markedCount} pending case(s) for ${member.user.tag} after member removal in guild ${member.guild.id}.`
      );
    }
  } catch (error) {
    console.error(
      `Error handling member removal for ${member.id} in guild ${member.guild.id}:`,
      error
    );
  }
}

async function isDefinitelyNotBanned(member: GuildMember | PartialGuildMember): Promise<boolean> {
  try {
    const existingBan = await member.guild.bans.fetch(member.id);
    return !existingBan;
  } catch (error) {
    if (isDiscordUnknownBanError(error)) {
      return true;
    }

    console.warn(
      `Could not confirm ban state for ${member.id} in guild ${member.guild.id}:`,
      error
    );
    return false;
  }
}

async function resolveObservedBanOptions(
  deps: EventDependencies,
  ban: GuildBan
): Promise<ObservedDiscordBanOptions> {
  const baseOptions: ObservedDiscordBanOptions = {
    source: ModerationOutcomeSource.UNKNOWN_EXTERNAL,
    reason: ban.reason ?? null,
    sourceDetail: 'guildBanAdd',
  };

  try {
    const auditLogs = await ban.guild.fetchAuditLogs({
      type: AuditLogEvent.MemberBanAdd,
      limit: 5,
    });
    const banEntry = auditLogs.entries.find((entry) => entry.target?.id === ban.user.id);
    if (!banEntry?.executor) {
      return baseOptions;
    }

    return {
      ...baseOptions,
      source: resolveAuditLogOutcomeSource(deps, banEntry.executor.id, banEntry.executor.bot),
      actorId: banEntry.executor.id,
      auditLogEntryId: banEntry.id,
    };
  } catch (error) {
    console.warn(`Could not read ban audit log for guild ${ban.guild.id}:`, error);
    return baseOptions;
  }
}

async function resolveObservedKickOptions(
  deps: EventDependencies,
  member: GuildMember | PartialGuildMember
): Promise<ObservedDiscordKickOptions | null> {
  if (typeof member.guild.fetchAuditLogs !== 'function') {
    return null;
  }

  try {
    const auditLogs = await member.guild.fetchAuditLogs({
      type: AuditLogEvent.MemberKick,
      limit: 5,
    });
    const kickEntry = auditLogs.entries.find(
      (entry) => entry.target?.id === member.id && isRecentAuditLogEntry(entry)
    );
    if (!kickEntry) {
      return null;
    }

    const occurredAt = getAuditLogEntryDate(kickEntry);
    return {
      source: kickEntry.executor
        ? resolveAuditLogOutcomeSource(deps, kickEntry.executor.id, kickEntry.executor.bot)
        : ModerationOutcomeSource.UNKNOWN_EXTERNAL,
      actorId: kickEntry.executor?.id ?? null,
      reason: kickEntry.reason ?? null,
      sourceDetail: 'guildMemberRemove:memberKickAuditLog',
      auditLogEntryId: kickEntry.id,
      ...(occurredAt ? { occurredAt } : {}),
    };
  } catch (error) {
    console.warn(`Could not read kick audit log for guild ${member.guild.id}:`, error);
    return null;
  }
}
