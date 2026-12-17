import { AuditLogEvent, GuildMember, PartialGuildMember, User } from 'discord.js';
import { getManualIntakeSettings } from '../../utils/manualIntakeSettings';
import type { EventDependencies } from './dependencies';
import { DISCORD_RECENT_AUDIT_WINDOW_MS, isRecentAuditLogEntry } from './auditLog';

const MANUAL_INTAKE_ROLE_REMOVAL_REASON = 'Manual intake trigger role consumed by Drasil';

export function scheduleManualIntake(
  deps: EventDependencies,
  member: GuildMember,
  roleId: string,
  gracePeriodSeconds: number
): void {
  const key = buildManualIntakeKey(member.guild.id, member.id, roleId);
  if (deps.manualIntakeTimers.has(key)) {
    return;
  }

  const timer = setTimeout(() => {
    deps.manualIntakeTimers.delete(key);
    void runManualIntake(deps, member, roleId, gracePeriodSeconds).catch((error) => {
      console.error(`Failed to process manual intake role ${roleId} for ${member.id}:`, error);
    });
  }, gracePeriodSeconds * 1000);
  (timer as { unref?: () => void }).unref?.();
  deps.manualIntakeTimers.set(key, timer);
}

export function cancelManualIntake(
  deps: EventDependencies,
  guildId: string,
  userId: string,
  roleId: string
): void {
  const key = buildManualIntakeKey(guildId, userId, roleId);
  const timer = deps.manualIntakeTimers.get(key);
  if (!timer) {
    return;
  }

  clearTimeout(timer);
  deps.manualIntakeTimers.delete(key);
}

export function cancelManualIntakeForMember(
  deps: EventDependencies,
  guildId: string,
  userId: string
): void {
  for (const key of deps.manualIntakeTimers.keys()) {
    if (!key.startsWith(`${guildId}:${userId}:`)) {
      continue;
    }

    const timer = deps.manualIntakeTimers.get(key);
    if (timer) {
      clearTimeout(timer);
    }
    deps.manualIntakeTimers.delete(key);
  }
}

function buildManualIntakeKey(guildId: string, userId: string, roleId: string): string {
  return `${guildId}:${userId}:${roleId}`;
}

async function runManualIntake(
  deps: EventDependencies,
  originalMember: GuildMember,
  roleId: string,
  scheduledGracePeriodSeconds: number
): Promise<void> {
  const serverConfig = await deps.configService.getServerConfig(originalMember.guild.id);
  const settings = getManualIntakeSettings(serverConfig.settings);
  if (!settings.enabled || settings.roleId !== roleId) {
    return;
  }
  if (roleId === serverConfig.case_role_id) {
    console.warn(
      `Manual intake trigger role for guild ${originalMember.guild.id} matches the case role; skipping role-triggered intake.`
    );
    return;
  }

  const member = await originalMember.guild.members.fetch(originalMember.id).catch(() => null);
  if (!member || member.user.bot || !memberHasRole(member, roleId)) {
    return;
  }

  const auditLogAgeBudgetMs = scheduledGracePeriodSeconds * 1000 + DISCORD_RECENT_AUDIT_WINDOW_MS;
  const assignedBy = await resolveManualIntakeAssignedBy(deps, member, roleId, auditLogAgeBudgetMs);
  const moderator = assignedBy ?? deps.client.user;
  if (!moderator) {
    console.warn(
      `Manual intake role ${roleId} assigned to ${member.id}, but no moderator or bot user was available to open a case.`
    );
    return;
  }

  const roleName = await resolveManualIntakeRoleName(member, roleId);
  const result = await deps.securityActionService.openAdminCase(member, moderator, {
    action: 'open_case',
    reason: `Manual intake role ${roleName} assigned.`,
    metadata: {
      type: 'manual_role_intake',
      bulk_intake: false,
      trigger: 'manual_role_assignment',
      sourceRoleId: roleId,
      sourceRoleName: roleName,
      assignedById: assignedBy?.id ?? null,
    },
  });

  if (result.opened) {
    await removeManualIntakeRole(member, roleId);
  }
}

async function resolveManualIntakeRoleName(member: GuildMember, roleId: string): Promise<string> {
  const cachedRole = member.guild.roles.cache.get(roleId);
  if (cachedRole) {
    return cachedRole.name;
  }

  const fetchedRole = await member.guild.roles.fetch(roleId).catch(() => null);
  return fetchedRole?.name ?? roleId;
}

async function removeManualIntakeRole(member: GuildMember, roleId: string): Promise<void> {
  if (!memberHasRole(member, roleId)) {
    return;
  }

  try {
    await member.roles.remove(roleId, MANUAL_INTAKE_ROLE_REMOVAL_REASON);
  } catch (error) {
    console.warn(`Failed to remove manual intake trigger role ${roleId} from ${member.id}:`, error);
  }
}

async function resolveManualIntakeAssignedBy(
  deps: EventDependencies,
  member: GuildMember,
  roleId: string,
  maxAgeMs: number
): Promise<User | null> {
  if (typeof member.guild.fetchAuditLogs !== 'function') {
    return null;
  }

  try {
    const auditLogs = await member.guild.fetchAuditLogs({
      type: AuditLogEvent.MemberRoleUpdate,
      limit: 5,
    });
    const roleUpdateEntry = auditLogs.entries.find(
      (entry) =>
        entry.target?.id === member.id &&
        isRecentAuditLogEntry(entry, maxAgeMs) &&
        auditLogEntryAddedRole(entry, roleId)
    );
    const executor = roleUpdateEntry?.executor;
    if (!executor) {
      return null;
    }

    const userManager = (deps.client as { users?: { fetch(id: string): Promise<User> } }).users;
    return (await userManager?.fetch(executor.id).catch(() => null)) ?? (executor as User);
  } catch (error) {
    console.warn(
      `Could not read member role update audit log for guild ${member.guild.id}:`,
      error
    );
    return null;
  }
}

function auditLogEntryAddedRole(entry: { changes?: unknown }, roleId: string): boolean {
  if (!Array.isArray(entry.changes)) {
    return false;
  }

  const addedRoles = entry.changes.find(
    (change): change is { key: string; new: Array<{ id?: unknown }> } =>
      typeof change === 'object' &&
      change !== null &&
      'key' in change &&
      change.key === '$add' &&
      'new' in change &&
      Array.isArray(change.new)
  );

  return addedRoles?.new.some((role) => role.id === roleId) ?? false;
}

export function memberHasRole(member: GuildMember | PartialGuildMember, roleId: string): boolean {
  return member.roles.cache.has(roleId);
}
