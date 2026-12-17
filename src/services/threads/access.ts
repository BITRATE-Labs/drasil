import { Guild, GuildMember, TextChannel, ThreadChannel, PermissionFlagsBits } from 'discord.js';
import { getCaseResponderSettings } from '../../utils/caseResponderSettings';
import { getVerificationActionFailureCode } from '../../utils/verificationActionFailures';
import type { ThreadDependencies } from './dependencies';
import { CASE_STAFF_ROUTING_METADATA_KEY } from './contracts';

const FLAGGED_USER_THREAD_ADD_RETRY_DELAYS_MS = [750, 1500, 3000] as const;

export async function addCaseResponderMembers(
  deps: ThreadDependencies,
  guild: Guild,
  thread: ThreadChannel,
  excludedUserIds: readonly string[]
): Promise<{ addedUserIds: string[]; warnings: string[] }> {
  const warnings: string[] = [];
  const addedUserIds = new Set<string>();
  const excluded = new Set(excludedUserIds);
  const serverConfig = await deps.configService.getServerConfig(guild.id).catch((error) => {
    warnings.push('Could not load case responder settings; staff member auto-add skipped.');
    console.warn(
      `Failed to load case responder settings for guild ${guild.id}; skipping staff routing:`,
      error
    );
    return null;
  });

  if (!serverConfig) {
    return { addedUserIds: [], warnings };
  }

  const settings = getCaseResponderSettings(serverConfig.settings);

  if (settings.routingMode !== 'ping_and_add_members' || settings.roleIds.length === 0) {
    return { addedUserIds: [], warnings };
  }

  for (const roleId of settings.roleIds) {
    const role = await guild.roles.fetch(roleId).catch((error) => {
      warnings.push(`Could not fetch responder role ${roleId}.`);
      console.warn(`Failed to fetch case responder role ${roleId} in guild ${guild.id}:`, error);
      return null;
    });
    if (!role) {
      continue;
    }

    const roleMemberIds = [...role.members.values()]
      .map((roleMember) => roleMember.id)
      .filter((userId) => !excluded.has(userId));

    if (roleMemberIds.length > settings.threadMemberCap) {
      warnings.push(
        `Responder role ${roleId} has ${roleMemberIds.length} cached members, above cap ${settings.threadMemberCap}; ping-only fallback used for that role.`
      );
      continue;
    }

    for (const userId of roleMemberIds) {
      if (addedUserIds.has(userId)) {
        continue;
      }

      try {
        await thread.members.add(userId);
        addedUserIds.add(userId);
      } catch (error) {
        warnings.push(`Could not add responder member ${userId} from role ${roleId}.`);
        console.warn(
          `Failed to add case responder member ${userId} to thread ${thread.id}:`,
          error
        );
      }
    }
  }

  return { addedUserIds: [...addedUserIds], warnings };
}

export function buildCaseStaffRoutingMetadata(routingResult: {
  addedUserIds: string[];
  warnings: string[];
}): Record<string, unknown> {
  if (routingResult.addedUserIds.length === 0 && routingResult.warnings.length === 0) {
    return {};
  }

  return {
    [CASE_STAFF_ROUTING_METADATA_KEY]: {
      addedUserIds: routingResult.addedUserIds,
      warnings: routingResult.warnings,
      at: new Date().toISOString(),
    },
  };
}

export function buildThreadSetupError(stage: string, error: unknown): Error {
  const message = error instanceof Error && error.message ? error.message : String(error);
  return Object.assign(new Error(`Failed to ${stage}: ${message || 'Unknown error'}`), {
    code: getVerificationActionFailureCode('thread', error),
  });
}

export async function wait(delayMs: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  return String(error || 'Unknown error');
}

function isMissingAccessError(error: unknown): boolean {
  const errorCode = (error as { code?: unknown } | null)?.code;
  return (
    errorCode === 50001 ||
    errorCode === '50001' ||
    getErrorMessage(error).toLowerCase().includes('missing access')
  );
}

export function isPendingGuildMember(member: GuildMember): boolean {
  return (member as { pending?: boolean }).pending === true;
}

export function buildPendingMemberThreadAddError(member: GuildMember, error?: unknown): Error {
  const originalError = error ? ` Original Discord error: ${getErrorMessage(error)}` : '';
  return Object.assign(
    new Error(
      `Discord denied adding ${member.id} to the private verification thread because the user is still pending Discord membership screening/onboarding for this server. ` +
        'Pending members cannot be added to private threads even when the case role and parent-channel permissions look correct. ' +
        `Have the user complete server screening/onboarding, then run case repair; until then, use moderator-only case actions.${originalError}`
    ),
    { code: 'membership_screening_pending' }
  );
}

function getThreadParentId(thread: ThreadChannel): string | null {
  return (thread as { parentId?: string | null }).parentId ?? null;
}

function getThreadParentChannel(thread: ThreadChannel): TextChannel | null {
  const parent = (thread as { parent?: unknown }).parent;
  if (
    parent &&
    typeof parent === 'object' &&
    typeof (parent as { permissionsFor?: unknown }).permissionsFor === 'function'
  ) {
    return parent as TextChannel;
  }

  return null;
}

function canMemberViewParentChannel(
  member: GuildMember,
  parentChannel: TextChannel | null
): boolean | null {
  const permissionsFor = (parentChannel as { permissionsFor?: unknown } | null)?.permissionsFor;
  if (!parentChannel || typeof permissionsFor !== 'function') {
    return null;
  }

  return parentChannel.permissionsFor(member).has(PermissionFlagsBits.ViewChannel);
}

function buildFlaggedUserThreadAddError(
  member: GuildMember,
  thread: ThreadChannel,
  error: unknown,
  parentChannel: TextChannel | null,
  canViewParentChannel: boolean | null
): Error {
  if (!isMissingAccessError(error)) {
    return error instanceof Error ? error : new Error(getErrorMessage(error));
  }

  if (isPendingGuildMember(member)) {
    return buildPendingMemberThreadAddError(member, error);
  }

  const parentId = parentChannel?.id ?? getThreadParentId(thread) ?? 'unknown';
  const originalError = getErrorMessage(error);
  if (canViewParentChannel === false) {
    return Object.assign(
      new Error(
        `Discord denied adding ${member.id} to the private verification thread because the user cannot currently view parent channel ${parentId}. Private thread membership requires parent View Channel; check case-role/channel overwrites. Original Discord error: ${originalError}`
      ),
      { code: 'parent_channel_access_denied' }
    );
  }

  if (canViewParentChannel === null) {
    return Object.assign(
      new Error(
        `Discord denied adding ${member.id} to the private verification thread, and parent-channel access could not be verified for parent channel ${parentId}. Check both bot and target-user View Channel access on the parent channel before assuming Discord propagation delay. Original Discord error: ${originalError}`
      ),
      { code: 'parent_channel_access_unverified' }
    );
  }

  return Object.assign(
    new Error(
      `Discord denied adding ${member.id} to the private verification thread after role and channel access refreshes. This usually means Discord has not propagated the user's parent-channel access yet, not that the bot lost access. Run case repair after propagation. Original Discord error: ${originalError}`
    ),
    { code: 'parent_channel_access_pending' }
  );
}

async function refreshMember(member: GuildMember): Promise<GuildMember> {
  const fetchMember = (member as { fetch?: (force?: boolean) => Promise<GuildMember> }).fetch;
  if (!fetchMember) {
    return member;
  }

  const refreshedMember = await fetchMember.call(member, true).catch((error) => {
    console.warn(`Failed to refresh member ${member.id} before thread add retry:`, error);
    return null;
  });

  return refreshedMember ?? member;
}

async function refreshParentChannel(
  parentChannel: TextChannel | null
): Promise<TextChannel | null> {
  if (!parentChannel) {
    return null;
  }

  const fetchChannel = (parentChannel as { fetch?: (force?: boolean) => Promise<TextChannel> })
    .fetch;
  if (!fetchChannel) {
    return parentChannel;
  }

  const refreshedChannel = await fetchChannel.call(parentChannel, true).catch((error) => {
    console.warn(
      `Failed to refresh parent channel ${parentChannel.id} before thread add retry:`,
      error
    );
    return null;
  });

  return refreshedChannel ?? parentChannel;
}

export async function addFlaggedUserToVerificationThread(
  deps: ThreadDependencies,
  member: GuildMember,
  thread: ThreadChannel,
  parentChannel?: TextChannel | null,
  requireCurrent?: () => Promise<void>
): Promise<void> {
  let lastError: unknown;
  let latestMember = member;
  let latestParentChannel = parentChannel ?? getThreadParentChannel(thread);
  let latestCanViewParent = canMemberViewParentChannel(latestMember, latestParentChannel);

  if (isPendingGuildMember(latestMember)) {
    throw buildPendingMemberThreadAddError(latestMember);
  }

  await requireCurrent?.();
  try {
    await thread.members.add(member.id);
    return;
  } catch (error) {
    lastError = error;
  }

  for (const retryDelay of FLAGGED_USER_THREAD_ADD_RETRY_DELAYS_MS) {
    console.warn(
      `Failed to add ${member.id} to verification thread ${thread.id}; retrying in ${retryDelay}ms:`,
      lastError
    );
    await deps.wait(retryDelay);
    latestMember = await refreshMember(latestMember);
    latestParentChannel = await refreshParentChannel(latestParentChannel);
    latestCanViewParent = canMemberViewParentChannel(latestMember, latestParentChannel);

    if (isPendingGuildMember(latestMember)) {
      throw buildPendingMemberThreadAddError(latestMember, lastError);
    }

    await requireCurrent?.();
    try {
      await thread.members.add(latestMember.id);
      return;
    } catch (error) {
      lastError = error;
    }
  }

  throw buildFlaggedUserThreadAddError(
    member,
    thread,
    lastError,
    latestParentChannel,
    latestCanViewParent
  );
}
