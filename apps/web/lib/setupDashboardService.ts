import { ReadDependencyUnavailableError } from '@drasil/application';
import {
  deriveSetupReadiness,
  type SetupChecklistItem,
  type SetupDashboard,
  type SetupDiagnosticSeverity,
  type SetupReadinessStatus,
  type SetupServerRecord,
} from '@drasil/contracts';
import {
  DiscordApiError,
  fetchDiscordGuilds,
  fetchGuildResources,
  type DiscordChannel,
  type DiscordGuildResources,
  type DiscordGuildSummary,
  type DiscordRole,
} from './discordApi';
import {
  DISCORD_PERMISSIONS,
  canManageGuild,
  computeChannelPermissions,
  computeGuildPermissions,
  hasPermission,
  parsePermissions,
} from './discordPermissions';
import type { AdminSession, DiscordTokenSession } from './session';
import { loadWorkspaceAccess } from './workspaceAccess';
import { createSetupDataAdapter, type SetupDataAdapter } from './setupDataAdapter';

export class GuildAccessDeniedError extends Error {
  public constructor() {
    super('You do not have permission to manage this guild.');
    this.name = 'GuildAccessDeniedError';
  }
}

export interface ManageableGuild {
  readonly id: string;
  readonly name: string;
  readonly readiness: SetupReadinessStatus;
  readonly icon: string | null;
  readonly banner?: string | null;
}

export interface SetupDashboardContext {
  readonly guildIcon?: string | null;
  readonly dashboard: SetupDashboard;
  readonly adminChannelWarnings: readonly AdminChannelGrant[];
  readonly channels: readonly DiscordChannel[];
  readonly roles: readonly DiscordRole[];
  readonly botRoleIds: readonly string[];
  readonly botUserId: string;
  readonly canApplySetup: boolean;
}

type Clock = () => Date;

interface ChannelPermissionCheckArgs {
  readonly guildId: string;
  readonly botUserId: string;
  readonly botRoleIds: readonly string[];
  readonly roles: readonly DiscordRole[];
  readonly channel: DiscordChannel;
  readonly required: readonly bigint[];
}

interface CoreChannelChecklistArgs extends Omit<ChannelPermissionCheckArgs, 'channel'> {
  readonly checklist: SetupChecklistItem[];
  readonly channel: DiscordChannel | null;
  readonly key: string;
  readonly label: string;
  readonly missingDetail: string;
  readonly successDetail: string;
  readonly permissionErrorDetail: string;
  readonly warnOnBroadVisibility?: boolean;
}

export interface AdminChannelVisibilityWarning {
  readonly key: string;
  readonly detail: string;
}

export interface AdminChannelGrant extends AdminChannelVisibilityWarning {
  readonly channelName: string;
  readonly kind: 'member' | 'role';
  readonly id: string;
  readonly name: string | null;
}

interface BuildChecklistArgs {
  readonly guild: DiscordGuildSummary;
  readonly server: SetupServerRecord | null;
  readonly resources: DiscordGuildResources | null;
  readonly resourcesError: string | null;
}

interface GuildPermissionChecklistArgs {
  readonly checklist: SetupChecklistItem[];
  readonly guildPermissions: bigint;
}

const GUILD_TEXT_CHANNEL_TYPE = 0;
const TEXT_CHANNEL_TYPES = new Set([GUILD_TEXT_CHANNEL_TYPE, 5, 15]);
const CASE_ROLE_VERIFICATION_MANAGED_PERMISSION_BITS =
  DISCORD_PERMISSIONS.ViewChannel |
  DISCORD_PERMISSIONS.ReadMessageHistory |
  DISCORD_PERMISSIONS.SendMessagesInThreads |
  DISCORD_PERMISSIONS.SendMessages |
  DISCORD_PERMISSIONS.CreatePublicThreads |
  DISCORD_PERMISSIONS.CreatePrivateThreads;
const ADMIN_CHANNEL_STAFF_PERMISSIONS = [
  DISCORD_PERMISSIONS.Administrator,
  DISCORD_PERMISSIONS.ManageGuild,
  DISCORD_PERMISSIONS.ManageRoles,
  DISCORD_PERMISSIONS.ManageChannels,
  DISCORD_PERMISSIONS.ManageMessages,
  DISCORD_PERMISSIONS.ModerateMembers,
  DISCORD_PERMISSIONS.KickMembers,
  DISCORD_PERMISSIONS.BanMembers,
] as const;
export const ADMIN_CHANNEL_REQUIRED_PERMISSIONS = [
  DISCORD_PERMISSIONS.ViewChannel,
  DISCORD_PERMISSIONS.SendMessages,
  DISCORD_PERMISSIONS.EmbedLinks,
] as const;
export const VERIFICATION_CHANNEL_REQUIRED_PERMISSIONS = [
  ...ADMIN_CHANNEL_REQUIRED_PERMISSIONS,
  DISCORD_PERMISSIONS.ReadMessageHistory,
  DISCORD_PERMISSIONS.CreatePrivateThreads,
  DISCORD_PERMISSIONS.SendMessagesInThreads,
] as const;

export function filterAssignableCaseRoles(
  roles: readonly DiscordRole[],
  botRoleIds: readonly string[],
  guildId: string,
  channels: readonly DiscordChannel[] = [],
  verificationChannelId?: string | null
): DiscordRole[] {
  const botRoleIdSet = new Set(botRoleIds);
  const highestBotRolePosition = roles
    .filter((role) => botRoleIdSet.has(role.id))
    .reduce((highest, role) => Math.max(highest, role.position), -1);

  return roles.filter(
    (role) =>
      role.id !== guildId &&
      !role.managed &&
      !botRoleIdSet.has(role.id) &&
      parsePermissions(role.permissions) === 0n &&
      !hasUnsafeCaseRoleChannelAllows(role.id, channels, verificationChannelId) &&
      role.position < highestBotRolePosition
  );
}

export function hasUnsafeCaseRoleChannelAllows(
  roleId: string,
  channels: readonly DiscordChannel[],
  verificationChannelId?: string | null
): boolean {
  return channels.some((channel) =>
    (channel.permission_overwrites ?? []).some((overwrite) => {
      if (overwrite.type !== 0 || overwrite.id !== roleId) {
        return false;
      }
      const allow = parsePermissions(overwrite.allow);
      return channel.id === verificationChannelId
        ? (allow & ~CASE_ROLE_VERIFICATION_MANAGED_PERMISSION_BITS) !== 0n
        : allow !== 0n;
    })
  );
}

export function filterAdminChannels(channels: readonly DiscordChannel[]): DiscordChannel[] {
  return channels.filter((channel) => channel.type === GUILD_TEXT_CHANNEL_TYPE);
}

const item = (
  key: string,
  label: string,
  status: SetupDiagnosticSeverity,
  detail: string
): SetupChecklistItem => ({ key, label, status, detail });

function findRole(roles: readonly DiscordRole[], roleId: string | null | undefined) {
  if (!roleId) {
    return null;
  }
  return roles.find((role) => role.id === roleId) ?? null;
}

function findChannel(channels: readonly DiscordChannel[], channelId: string | null | undefined) {
  if (!channelId) {
    return null;
  }
  return channels.find((channel) => channel.id === channelId) ?? null;
}

function formatChannelName(channel: DiscordChannel) {
  return `#${channel.name}`;
}

function formatRoleName(role: DiscordRole) {
  return `@${role.name}`;
}

function hasRequiredChannelPermissions(args: ChannelPermissionCheckArgs) {
  const guildPermissions = computeGuildPermissions({
    guildId: args.guildId,
    roles: args.roles,
    memberRoleIds: args.botRoleIds,
  });
  const channelPermissions = computeChannelPermissions({
    guildId: args.guildId,
    userId: args.botUserId,
    guildPermissions,
    memberRoleIds: args.botRoleIds,
    overwrites: args.channel.permission_overwrites ?? [],
  });
  return args.required.every((permission) => hasPermission(channelPermissions, permission));
}

function isChannelVisibleToEveryone(
  channel: DiscordChannel,
  roles: readonly DiscordRole[],
  guildId: string
): boolean {
  const everyonePermissions = computeGuildPermissions({ guildId, roles, memberRoleIds: [] });
  const channelPermissions = computeChannelPermissions({
    guildId,
    userId: '',
    guildPermissions: everyonePermissions,
    memberRoleIds: [],
    overwrites: channel.permission_overwrites ?? [],
  });
  return hasPermission(channelPermissions, DISCORD_PERMISSIONS.ViewChannel);
}

function directMemberGrant(
  channelName: string,
  roles: readonly DiscordRole[],
  id: string
): AdminChannelGrant {
  const botRole = roles.find((role) => role.managed && role.tags?.bot_id === id);
  return {
    key: `member-${id}`,
    channelName,
    kind: 'member',
    id: id,
    name: botRole ? `Bot with ${formatRoleName(botRole)}` : null,
    detail:
      `${channelName} grants View Channel directly to member ${id}. ` +
      'That member may be able to see moderation alerts and evidence. Review the channel or its category permissions if that access is not intentional.',
  };
}
function roleGrant(
  channelName: string,
  roles: readonly DiscordRole[],
  botRoleIds: ReadonlySet<string>,
  id: string
): AdminChannelGrant | null {
  const role = roles.find((candidate) => candidate.id === id);
  if (botRoleIds.has(id) && role?.managed) {
    return null;
  }
  if (
    !role ||
    !ADMIN_CHANNEL_STAFF_PERMISSIONS.some((permission) =>
      hasPermission(parsePermissions(role.permissions), permission)
    )
  ) {
    const roleLabel = role ? formatRoleName(role) : `role ${id}`;
    return {
      key: `role-${id}`,
      channelName,
      kind: 'role',
      id: id,
      name: role ? roleLabel : null,
      detail:
        `${channelName} grants View Channel to ${roleLabel}, which has no recognized moderator permissions. ` +
        'Members with that role may be able to see moderation alerts and evidence. Review the channel or its category permissions if that access is not intentional.',
    };
  }
  return null;
}

export function getAdminChannelVisibilityWarnings(
  channel: DiscordChannel,
  roles: readonly DiscordRole[],
  guildId: string,
  botRoleIds: readonly string[],
  botUserId: string
): AdminChannelGrant[] {
  const warnings: AdminChannelGrant[] = [];
  const channelName = formatChannelName(channel);
  if (isChannelVisibleToEveryone(channel, roles, guildId)) {
    warnings.push({
      key: 'everyone',
      channelName,
      kind: 'role',
      id: guildId,
      name: '@everyone',
      detail:
        `${formatChannelName(channel)} grants View Channel to @everyone. ` +
        'Every server member may be able to see moderation alerts and evidence. Review the channel or its category permissions if that access is not intentional.',
    });
  }

  const botRoleIdSet = new Set(botRoleIds);
  for (const overwrite of channel.permission_overwrites ?? []) {
    if ((parsePermissions(overwrite.allow) & DISCORD_PERMISSIONS.ViewChannel) === 0n) {
      continue;
    }
    if (overwrite.type === 1) {
      if (overwrite.id !== botUserId) {
        warnings.push(directMemberGrant(channelName, roles, overwrite.id));
      }
      continue;
    }
    if (overwrite.id === guildId) {
      continue;
    }

    const grant = roleGrant(channelName, roles, botRoleIdSet, overwrite.id);
    if (grant) warnings.push(grant);
  }

  return warnings;
}

export function labelCurrentAdmin(
  grants: readonly AdminChannelGrant[],
  viewer: Pick<AdminSession, 'userId' | 'username'>
): readonly AdminChannelGrant[] {
  return grants.map((grant) =>
    grant.kind === 'member' && grant.id === viewer.userId
      ? { ...grant, name: `${viewer.username} (you)` }
      : grant
  );
}

export function getReportChannelWarnings(
  channel: DiscordChannel,
  roles: readonly DiscordRole[],
  guildId: string,
  botRoleIds: readonly string[],
  botUserId: string
): AdminChannelVisibilityWarning[] {
  const warnings: AdminChannelVisibilityWarning[] = [];
  if (
    !hasRequiredChannelPermissions({
      guildId,
      botUserId,
      botRoleIds,
      roles,
      channel,
      required: ADMIN_CHANNEL_REQUIRED_PERMISSIONS,
    })
  ) {
    warnings.push({
      key: 'missing-bot-permissions',
      detail: `${formatChannelName(channel)} is missing required bot permissions.`,
    });
  }
  if (!isChannelVisibleToEveryone(channel, roles, guildId)) {
    warnings.push({
      key: 'not-public',
      detail: `${formatChannelName(channel)} is not visible to @everyone.`,
    });
  }
  return warnings;
}

function addCoreChannelChecklistItem(args: CoreChannelChecklistArgs): AdminChannelGrant[] {
  const { channel, checklist, key, label } = args;
  if (!channel) {
    checklist.push(item(key, label, 'error', args.missingDetail));
    return [];
  }
  if (channel.type !== GUILD_TEXT_CHANNEL_TYPE) {
    checklist.push(
      item(key, label, 'error', `${formatChannelName(channel)} must be a standard text channel.`)
    );
    return [];
  }
  checklist.push(
    hasRequiredChannelPermissions({
      guildId: args.guildId,
      botUserId: args.botUserId,
      botRoleIds: args.botRoleIds,
      roles: args.roles,
      channel,
      required: args.required,
    })
      ? item(key, label, 'ok', `${formatChannelName(channel)} ${args.successDetail}`)
      : item(key, label, 'error', `${formatChannelName(channel)} ${args.permissionErrorDetail}`)
  );

  if (!args.warnOnBroadVisibility) return [];
  const warnings = getAdminChannelVisibilityWarnings(
    channel,
    args.roles,
    args.guildId,
    args.botRoleIds,
    args.botUserId
  );
  for (const warning of warnings) {
    checklist.push(
      item(`${key}-privacy-${warning.key}`, `${label} privacy`, 'warning', warning.detail)
    );
  }
  return warnings;
}

function addGuildPermissionChecklistItems(args: GuildPermissionChecklistArgs) {
  const { checklist, guildPermissions } = args;

  checklist.push(
    hasPermission(guildPermissions, DISCORD_PERMISSIONS.ManageRoles)
      ? item('manage-roles', 'Manage roles permission', 'ok', 'Drasil can assign the case role.')
      : item('manage-roles', 'Manage roles permission', 'error', 'Drasil is missing Manage Roles.')
  );

  checklist.push(
    hasPermission(guildPermissions, DISCORD_PERMISSIONS.BanMembers)
      ? item(
          'ban-members',
          'Ban members permission',
          'ok',
          'Moderator ban actions can be executed.'
        )
      : item(
          'ban-members',
          'Ban members permission',
          'warning',
          'Ban actions will fail until Drasil has Ban Members.'
        )
  );

  checklist.push(
    hasPermission(guildPermissions, DISCORD_PERMISSIONS.KickMembers)
      ? item(
          'kick-members',
          'Kick members permission',
          'ok',
          'Moderator kick actions can be executed.'
        )
      : item(
          'kick-members',
          'Kick members permission',
          'warning',
          'Kick actions will fail until Drasil has Kick Members.'
        )
  );

  checklist.push(
    hasPermission(guildPermissions, DISCORD_PERMISSIONS.ManageMessages)
      ? item(
          'manage-messages',
          'Manage messages permission',
          'ok',
          'Configured source-message deletion can run where channel permissions allow it.'
        )
      : item(
          'manage-messages',
          'Manage messages permission',
          'warning',
          'Message deletion will fail until Drasil has Manage Messages in the source channel.'
        )
  );
}

interface ChecklistContext {
  checklist: SetupChecklistItem[];
  resources: DiscordGuildResources;
  guild: BuildChecklistArgs['guild'];
  server: BuildChecklistArgs['server'];
  botRoleIds: readonly string[];
}
function addCaseRoleCheck({ checklist, server, resources, guild, botRoleIds }: ChecklistContext) {
  const caseRole = findRole(resources.roles, server?.case_role_id);
  const highestBotRolePosition = Math.max(
    -1,
    ...resources.roles.filter((role) => botRoleIds.includes(role.id)).map((role) => role.position)
  );
  if (!server?.case_role_id) {
    checklist.push(
      item(
        'case-role',
        'Case role',
        'error',
        'Choose the role Drasil applies while a user is under review.'
      )
    );
  } else if (!caseRole) {
    checklist.push(
      item('case-role', 'Case role', 'error', 'The configured case role no longer exists.')
    );
  } else if (caseRole.id === guild.id) {
    checklist.push(
      item('case-role', 'Case role', 'error', 'The @everyone role cannot be used as a case role.')
    );
  } else if (caseRole.managed) {
    checklist.push(
      item(
        'case-role',
        'Case role',
        'error',
        `${formatRoleName(caseRole)} is managed by an integration.`
      )
    );
  } else if (parsePermissions(caseRole.permissions) !== 0n) {
    checklist.push(
      item(
        'case-role',
        'Case role',
        'error',
        `${formatRoleName(caseRole)} grants server permissions. Use a dedicated permission-free role.`
      )
    );
  } else if (
    hasUnsafeCaseRoleChannelAllows(caseRole.id, resources.channels, server?.verification_channel_id)
  ) {
    checklist.push(
      item(
        'case-role',
        'Case role',
        'error',
        `${formatRoleName(caseRole)} grants channel access outside Drasil's managed verification permissions.`
      )
    );
  } else if (highestBotRolePosition <= caseRole.position) {
    checklist.push(
      item(
        'case-role',
        'Case role',
        'error',
        `Move Drasil's bot role above ${formatRoleName(caseRole)}.`
      )
    );
  } else {
    checklist.push(
      item('case-role', 'Case role', 'ok', `${formatRoleName(caseRole)} can be assigned by Drasil.`)
    );
  }
}
function addChannelChecks({ checklist, server, resources, guild, botRoleIds }: ChecklistContext) {
  const adminChannel = findChannel(resources.channels, server?.admin_channel_id);
  const verificationChannel = findChannel(resources.channels, server?.verification_channel_id);
  const reportChannel = findChannel(
    resources.channels,
    server?.settings.report_instructions_channel_id
  );
  const observedChannel = findChannel(
    resources.channels,
    server?.settings.observed_detection_notification_channel_id
  );

  const adminChannelWarnings = addCoreChannelChecklistItem({
    checklist,
    guildId: guild.id,
    botUserId: resources.botUser.id,
    botRoleIds,
    roles: resources.roles,
    channel: adminChannel,
    required: ADMIN_CHANNEL_REQUIRED_PERMISSIONS,
    key: 'admin-channel',
    label: 'Admin alert channel',
    missingDetail: 'Choose a channel for moderator notifications.',
    successDetail: 'is reachable.',
    permissionErrorDetail: 'is missing required bot permissions.',
    warnOnBroadVisibility: true,
  });

  addCoreChannelChecklistItem({
    checklist,
    guildId: guild.id,
    botUserId: resources.botUser.id,
    botRoleIds,
    roles: resources.roles,
    channel: verificationChannel,
    required: VERIFICATION_CHANNEL_REQUIRED_PERMISSIONS,
    key: 'verification-channel',
    label: 'Verification channel',
    missingDetail: 'Choose a channel where private verification threads can be opened.',
    successDetail: 'can host case threads.',
    permissionErrorDetail: 'is missing thread or message permissions.',
  });

  checklist.push(
    reportChannel &&
      hasRequiredChannelPermissions({
        guildId: guild.id,
        botUserId: resources.botUser.id,
        botRoleIds,
        roles: resources.roles,
        channel: reportChannel,
        required: ADMIN_CHANNEL_REQUIRED_PERMISSIONS,
      })
      ? isChannelVisibleToEveryone(reportChannel, resources.roles, guild.id)
        ? item(
            'report-channel',
            'Report instructions channel',
            'ok',
            `${formatChannelName(reportChannel)} is configured for public report instructions.`
          )
        : item(
            'report-channel',
            'Report instructions channel',
            'warning',
            `${formatChannelName(reportChannel)} is not visible to @everyone.`
          )
      : reportChannel
        ? item(
            'report-channel',
            'Report instructions channel',
            'warning',
            `${formatChannelName(reportChannel)} is missing required bot permissions.`
          )
        : item(
            'report-channel',
            'Report instructions channel',
            'warning',
            'No report instructions channel is configured yet.'
          )
  );

  checklist.push(
    observedChannel
      ? item(
          'observed-channel',
          'Observed detection alerts',
          'ok',
          `${formatChannelName(observedChannel)} receives observe-only alerts.`
        )
      : item(
          'observed-channel',
          'Observed detection alerts',
          'warning',
          'Observe-only alerts will use the admin channel unless configured separately.'
        )
  );
  return adminChannelWarnings;
}
function addReportChecks({ checklist, server, resources }: ChecklistContext) {
  const responderRoleIds = server?.settings.case_responder_role_ids ?? [];
  const missingResponderRoles = responderRoleIds.filter(
    (roleId) => !findRole(resources.roles, roleId)
  );
  checklist.push(
    missingResponderRoles.length === 0
      ? item(
          'case-responders',
          'Case responder roles',
          'ok',
          responderRoleIds.length > 0
            ? 'Configured responder roles exist.'
            : 'No responder roles are required.'
        )
      : item(
          'case-responders',
          'Case responder roles',
          'warning',
          'One or more configured responder roles no longer exist.'
        )
  );

  const aiAction = server?.settings.report_ai_max_action ?? 'hints';
  checklist.push(
    aiAction === 'open_case'
      ? item(
          'report-ai-policy',
          'Report AI policy',
          'warning',
          'Report AI can recommend opening cases, but it can never auto-ban.'
        )
      : item(
          'report-ai-policy',
          'Report AI policy',
          'ok',
          `Report AI authority is capped at ${aiAction}.`
        )
  );
}

function buildChecklist(args: BuildChecklistArgs) {
  const checklist: SetupChecklistItem[] = [];
  const { guild, server, resources } = args;

  checklist.push(
    server
      ? item(
          'server-config',
          'Server configuration',
          'ok',
          'A Drasil configuration exists for this guild.'
        )
      : item(
          'server-config',
          'Server configuration',
          'warning',
          'No persisted configuration exists yet. Saving this page will create one.'
        )
  );

  if (!resources) {
    checklist.push(
      item(
        'bot-installed',
        'Bot installation',
        'error',
        args.resourcesError ?? 'Drasil could not load live guild diagnostics with the bot token.'
      )
    );
    return { checklist, adminChannelWarnings: [] };
  }

  checklist.push(item('bot-installed', 'Bot installation', 'ok', 'Drasil can access this guild.'));

  const botRoleIds = resources.botMember.roles;
  const guildPermissions = computeGuildPermissions({
    guildId: guild.id,
    roles: resources.roles,
    memberRoleIds: botRoleIds,
  });

  addGuildPermissionChecklistItems({ checklist, guildPermissions });

  const context = { checklist, server, resources, guild, botRoleIds };
  addCaseRoleCheck(context);
  const adminChannelWarnings = addChannelChecks(context);
  addReportChecks(context);

  return { checklist, adminChannelWarnings };
}

function hasCoreConfiguration(server: SetupServerRecord | null, guildId: string): boolean {
  return Boolean(
    server?.is_active &&
    server.case_role_id &&
    server.case_role_id !== guildId &&
    server.admin_channel_id &&
    server.verification_channel_id
  );
}

export class SetupDashboardService {
  public constructor(
    private readonly adapter: SetupDataAdapter = createSetupDataAdapter(),
    private readonly clock: Clock = () => new Date()
  ) {}

  public async listManageableGuilds(
    accessToken: string,
    signal?: AbortSignal
  ): Promise<ManageableGuild[]> {
    const guilds = (await fetchDiscordGuilds(accessToken, signal)).filter((guild) => {
      return canManageGuild(guild.permissions, guild.owner);
    });
    const guildIds = guilds.map((guild) => guild.id);
    const active = await this.adapter.listActiveGuildSetup(guildIds);
    return guilds.map((guild) => ({
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      banner: guild.banner,
      readiness: active.get(guild.id) ?? 'not_installed',
    }));
  }

  public async assertCanManageGuild(
    guildId: string,
    accessToken: string
  ): Promise<DiscordGuildSummary> {
    const manageableGuild = (await fetchDiscordGuilds(accessToken)).find((guild) => {
      return guild.id === guildId && canManageGuild(guild.permissions, guild.owner);
    });
    if (!manageableGuild) {
      throw new GuildAccessDeniedError();
    }
    return manageableGuild;
  }

  /** Read-only admin pages. Onboarding and writes retain their separate live checks. */
  public async getPageGuild(
    guildId: string,
    session: AdminSession,
    token: DiscordTokenSession
  ): Promise<DiscordGuildSummary & { readonly botAccessMissing?: true }> {
    const access = await loadWorkspaceAccess(guildId, session, token);
    if (access.kind === 'authentication_required')
      throw new DiscordApiError(401, 'Sign in again to check access.');
    if (access.kind === 'access_denied') throw new GuildAccessDeniedError();
    if (access.kind === 'unavailable') {
      // Without an installed bot, these pages previously relied on the live OAuth list.
      // Never use the navigation cache, or retry a member denial through a second path.
      if (access.botAccessMissing) {
        const guild = await this.assertCanManageGuild(guildId, token.accessToken);
        return { ...guild, botAccessMissing: true };
      }
      throw new ReadDependencyUnavailableError({ retryAfterSeconds: access.retryAfterSeconds });
    }
    return {
      ...access.guild,
      icon: access.guild.icon ?? null,
      owner: access.actor.owner,
      permissions: access.actor.permissions,
    };
  }

  public async getPageDashboard(
    guildId: string,
    session: AdminSession,
    token: DiscordTokenSession
  ): Promise<SetupDashboardContext> {
    return this.loadDashboard(await this.getPageGuild(guildId, session, token));
  }

  public async getDashboard(guildId: string, accessToken: string): Promise<SetupDashboardContext> {
    const manageableGuild = await this.assertCanManageGuild(guildId, accessToken);

    return this.loadDashboard(manageableGuild);
  }

  private async loadDashboard(
    manageableGuild: DiscordGuildSummary
  ): Promise<SetupDashboardContext> {
    const guildId = manageableGuild.id;

    const server = await this.adapter.getServer(guildId);
    let resources: DiscordGuildResources | null = null;
    let resourcesError: string | null = null;
    let installed = true;
    try {
      resources = await fetchGuildResources(guildId);
    } catch (error) {
      resourcesError = error instanceof Error ? error.message : 'Unable to load Discord resources.';
      installed =
        !(error instanceof DiscordApiError) || (error.status !== 403 && error.status !== 404);
    }

    const { checklist, adminChannelWarnings } = buildChecklist({
      guild: manageableGuild,
      server,
      resources,
      resourcesError,
    });

    return {
      adminChannelWarnings,
      guildIcon: manageableGuild.icon,
      canApplySetup:
        manageableGuild.owner ||
        hasPermission(
          parsePermissions(manageableGuild.permissions),
          DISCORD_PERMISSIONS.Administrator
        ),
      dashboard: {
        guildId,
        guildName: manageableGuild.name,
        readiness: deriveSetupReadiness({
          installed,
          coreConfigured: hasCoreConfiguration(server, guildId),
          blockingErrorCount: checklist.filter((entry) => entry.status === 'error').length,
        }),
        dataProvider: this.adapter.provider,
        checkedAt: this.clock().toISOString(),
        checklist,
        server,
      },
      channels: (resources?.channels ?? []).filter((channel) =>
        TEXT_CHANNEL_TYPES.has(channel.type)
      ),
      roles: resources?.roles ?? [],
      botRoleIds: resources?.botMember.roles ?? [],
      botUserId: resources?.botUser.id ?? '',
    };
  }
}

export function createSetupDashboardService(): SetupDashboardService {
  const clock = undefined;
  return new SetupDashboardService(createSetupDataAdapter(), clock);
}
