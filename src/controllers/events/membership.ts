import { GuildMember, PartialGuildMember } from 'discord.js';
import { type Server } from '../../repositories/types';
import { getManualIntakeSettings } from '../../utils/manualIntakeSettings';
import { getRoleGateSettings } from '../../utils/roleGateSettings';
import type { EventDependencies } from './dependencies';
import { isAutomaticDetectionExemptByCachedSettings, runJoinDetectionForMember } from './detection';
import { ensureConfigInitialized } from './lifecycle';
import { enforceActiveCaseRoleQuarantine } from './quarantine';
import { memberHasRole, scheduleManualIntake, cancelManualIntake } from './manualIntake';

export async function handleGuildMemberAdd(
  deps: EventDependencies,
  member: GuildMember
): Promise<void> {
  deps.reportMemberDirectory?.invalidate(member.guild.id);
  try {
    console.log(`New member joined: ${member.user.tag} (${member.id})`);

    if (isAutomaticDetectionExemptByCachedSettings(deps, member)) {
      return;
    }

    await ensureConfigInitialized(deps);

    const serverConfig = await deps.configService.getServerConfig(member.guild.id);

    if (await recordDiscordPendingMemberState(deps, member, isPendingGuildMember(member))) {
      console.log(
        `Member ${member.user.tag} (${member.id}) is pending Discord membership screening; join detection will run after screening clears.`
      );
      return;
    }

    await runJoinDetectionForMember(deps, member, serverConfig);
  } catch (error) {
    console.error('Error handling new member:', error);
  }
}

function handleManualIntakeRole(
  deps: EventDependencies,
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
  serverConfig: Server
): void {
  const manualSettings = getManualIntakeSettings(serverConfig.settings);
  if (manualSettings.enabled && manualSettings.roleId) {
    if (manualSettings.roleId === serverConfig.case_role_id) {
      console.warn(
        `Manual intake trigger role for guild ${newMember.guild.id} matches the case role; skipping role-triggered intake.`
      );
    } else {
      const hadRole = memberHasRole(oldMember, manualSettings.roleId);
      const hasRole = memberHasRole(newMember, manualSettings.roleId);
      if (!hadRole && hasRole) {
        scheduleManualIntake(
          deps,
          newMember,
          manualSettings.roleId,
          manualSettings.gracePeriodSeconds
        );
      } else if (hadRole && !hasRole) {
        cancelManualIntake(deps, newMember.guild.id, newMember.id, manualSettings.roleId);
      }
    }
  }
}

export async function handleGuildMemberUpdate(
  deps: EventDependencies,
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember
): Promise<void> {
  deps.reportMemberDirectory?.invalidate(newMember.guild.id);
  try {
    if (oldMember.partial || newMember.user.bot) {
      return;
    }

    await ensureConfigInitialized(deps);
    const serverConfig = await deps.configService.getServerConfig(newMember.guild.id);

    await enforceActiveCaseRoleQuarantine(deps, oldMember, newMember, serverConfig);
    await handleDiscordPendingStateChange(deps, oldMember, newMember, serverConfig);

    handleManualIntakeRole(deps, oldMember, newMember, serverConfig);

    const roleGateSettings = getRoleGateSettings(serverConfig.settings);
    if (
      !roleGateSettings.enabled ||
      !roleGateSettings.honeypotRoleId ||
      roleGateSettings.honeypotResponseMode === 'off'
    ) {
      return;
    }

    const honeypotRoleId = roleGateSettings.honeypotRoleId;
    if (oldMember.roles.cache.has(honeypotRoleId) || !newMember.roles.cache.has(honeypotRoleId)) {
      return;
    }

    const role =
      newMember.guild.roles.cache.get(honeypotRoleId) ??
      (await newMember.guild.roles.fetch(honeypotRoleId).catch(() => null));
    await deps.securityActionService.handleHoneypotRoleAssignment(newMember, {
      roleId: honeypotRoleId,
      roleName: role?.name ?? null,
      responseMode: roleGateSettings.honeypotResponseMode,
    });
  } catch (error) {
    console.error(`Error handling member role update for ${newMember.id}:`, error);
  }
}

async function handleDiscordPendingStateChange(
  deps: EventDependencies,
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
  serverConfig: Server
): Promise<void> {
  const wasPending = isPendingGuildMember(oldMember);
  const isPending = isPendingGuildMember(newMember);
  if (wasPending === isPending) {
    return;
  }

  await recordDiscordPendingMemberState(deps, newMember, isPending);
  if (isPending) {
    console.log(
      `Member ${newMember.user.tag} (${newMember.id}) entered Discord membership screening.`
    );
    return;
  }

  console.log(
    `Member ${newMember.user.tag} (${newMember.id}) cleared Discord membership screening; running join detection and case repair.`
  );
  await deletePendingScreeningQueueItem(deps, newMember.guild.id, newMember.id);
  await runJoinDetectionForMember(deps, newMember, serverConfig);

  const repair = await deps.securityActionService.repairActiveCase(newMember);
  if (repair.repaired || repair.verificationEventId) {
    console.log(repair.message);
  }
}

async function recordDiscordPendingMemberState(
  deps: EventDependencies,
  member: GuildMember,
  pending: boolean
): Promise<boolean> {
  await deps.securityActionService.recordDiscordPendingMemberState(member, pending);
  return pending;
}

function isPendingGuildMember(member: GuildMember | PartialGuildMember): boolean {
  return (member as { pending?: boolean }).pending === true;
}

export async function deletePendingScreeningQueueItem(
  deps: EventDependencies,
  serverId: string,
  userId: string
): Promise<void> {
  await deps.moderationQueueService
    ?.deletePendingScreeningMember(serverId, userId)
    .catch((error) => {
      console.warn(
        `Failed to delete pending-screening queue item for ${userId} in guild ${serverId}:`,
        error
      );
    });
}
