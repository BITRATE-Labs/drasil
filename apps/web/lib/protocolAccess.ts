import {
  ADMINISTRATOR,
  canonicalDigest,
  captchaImageSecretConfigured,
  getEffectiveCaptchaMethod,
  hasAuthority,
  hasStaffAuthority,
  type AuthorityFacts,
} from '@drasil/application';
import {
  loadProtocolSource,
  loadProtocolSuggestionScope,
  ProtocolReviewError,
  type ProtocolReview,
  type ProtocolScope,
  type ProtocolSource,
  withProtocolReview,
} from '@drasil/application/postgres';
import type { ProtocolActor, ProtocolChannel } from '@drasil/application/protocols';
import { z } from 'zod';
import {
  loadFreshGuildAuthority,
  type AuthorityRole,
  type FreshGuildAuthorityResult,
} from './application/adapters/authority';
import { loadVisibleDiscordContext } from './conversationAccess';
import {
  DiscordApiError,
  fetchDiscordBotUser,
  fetchDiscordGuildChannels,
  fetchDiscordGuildMember,
  fetchDiscordUser,
  type DiscordChannel,
} from './discordApi';
import {
  canManageGuild,
  computeChannelPermissions,
  computeGuildPermissions,
  DISCORD_PERMISSIONS as P,
  hasPermission,
  parsePermissions,
} from './discordPermissions';
import { createWebDelegationDatabase } from './mcp/adapters/database';
import { getCurrentAdminSession, getCurrentDiscordToken } from './session';
import {
  ADMIN_CHANNEL_REQUIRED_PERMISSIONS,
  VERIFICATION_CHANNEL_REQUIRED_PERMISSIONS,
  hasUnsafeCaseRoleChannelAllows,
} from './setupDashboardService';
import { captchaProviderConfigurationIssues } from './turnstile';

const snowflake = z.string().regex(/^[1-9]\d{16,19}$/);
const scopeSchema = z.strictObject({ guildId: snowflake, caseId: z.uuid().optional() });
const failures = {
  authentication_required: 'Sign in with Discord to continue.',
  access_denied: 'You do not have access to change rules here.',
  invalid: 'Choose a different rule or an available version.',
  changed: 'The rule, setup, channel, or case changed. Compare again before publishing.',
  unavailable: 'Drasil could not check the server. Try again.',
  setup_required: 'Finish setting up the trap role and security check before activating this rule.',
};

export type ProtocolResult<T> =
  { ok: true; value: T } | { ok: false; code: keyof typeof failures; message: string };

export function failure(code: keyof typeof failures): ProtocolResult<never> {
  return { ok: false, code, message: failures[code] };
}

interface BotMembership {
  readonly id: string;
  readonly roleIds: readonly string[];
}

async function loadBotMembership(guildId: string): Promise<BotMembership | null> {
  try {
    const { id } = await fetchDiscordBotUser();
    if (!snowflake.safeParse(id).success) return null;
    const member = await fetchDiscordGuildMember(guildId, id);
    if (member.user?.id !== id || !Array.isArray(member.roles)) return null;
    return { id, roleIds: member.roles };
  } catch {
    // A missing bot blocks automation, but must not prevent an administrator turning it off.
    return null;
  }
}

function hasValidOverwrites(
  channel: DiscordChannel
): channel is DiscordChannel & Required<Pick<DiscordChannel, 'permission_overwrites'>> {
  const overwrites = channel.permission_overwrites;
  return (
    Array.isArray(overwrites) &&
    overwrites.every(
      (item) =>
        snowflake.safeParse(item.id).success &&
        [0, 1].includes(item.type) &&
        typeof item.allow === 'string' &&
        /^\d+$/.test(item.allow) &&
        typeof item.deny === 'string' &&
        /^\d+$/.test(item.deny)
    )
  );
}

const rolePrerequisites = (
  source: ProtocolSource,
  bot: BotMembership,
  roleById: ReadonlyMap<string, AuthorityRole>,
  channels: readonly DiscordChannel[]
): string[] => {
  const {
    settings,
    caseRoleId,
    verificationChannelId,
    scope: { guildId },
  } = source;
  const missing: string[] = [];
  const highest = Math.max(-1, ...bot.roleIds.map((id) => roleById.get(id)?.position ?? -1));
  const canManageRole = (id: string | null | undefined) => {
    const role = id && roleById.get(id);
    return (
      !!role &&
      snowflake.safeParse(id).success &&
      id !== guildId &&
      !bot.roleIds.includes(role.id) &&
      role.managed === false &&
      role.position !== undefined &&
      Number.isInteger(role.position) &&
      role.position >= 0 &&
      role.position < highest
    );
  };
  if (
    !caseRoleId ||
    !canManageRole(caseRoleId) ||
    parsePermissions(roleById.get(caseRoleId)?.permissions) !== 0n ||
    hasUnsafeCaseRoleChannelAllows(caseRoleId, channels, verificationChannelId)
  )
    missing.push('Choose a permission-free case role below Drasil’s highest role.');
  const trapRoleId = settings.honeypot_role_id;
  if (!canManageRole(trapRoleId) || trapRoleId === caseRoleId)
    missing.push('Select a separate trap role below Drasil’s highest role.');
  const accessRoleId = settings.member_access_role_id;
  if (
    accessRoleId != null &&
    (!canManageRole(accessRoleId) || accessRoleId === caseRoleId || accessRoleId === trapRoleId)
  )
    missing.push('Choose a separate member access role below Drasil’s highest role.');
  return missing;
};

function deliveryPrerequisites(
  source: ProtocolSource,
  roles: readonly AuthorityRole[],
  channels: readonly DiscordChannel[],
  bot: BotMembership | null
): string[] {
  const { guildId } = source.scope;
  const { adminChannelId, verificationChannelId } = source;
  const missing: string[] = [];
  const roleById = new Map(roles.map((role) => [role.id, role]));
  if (!bot || !snowflake.safeParse(bot.id).success || bot.roleIds.some((id) => !roleById.has(id)))
    return ['Check Drasil’s server membership and role permissions.'];
  const guildPermissions = computeGuildPermissions({ guildId, roles, memberRoleIds: bot.roleIds });
  const canUseChannel = (id: string | null, required: readonly bigint[]) => {
    const channel = channels.find((entry) => entry.id === id);
    if (
      !channel ||
      channel.guild_id !== guildId ||
      channel.type !== 0 ||
      !snowflake.safeParse(channel.id).success ||
      !hasValidOverwrites(channel)
    )
      return false;
    const permissions = computeChannelPermissions({
      guildId,
      userId: bot.id,
      memberRoleIds: bot.roleIds,
      guildPermissions,
      overwrites: channel.permission_overwrites,
    });
    return required.every((permission) => hasPermission(permissions, permission));
  };
  if (!canUseChannel(adminChannelId, ADMIN_CHANNEL_REQUIRED_PERMISSIONS))
    missing.push('Choose a staff text channel where Drasil can post alerts with embeds.');
  if (!canUseChannel(verificationChannelId, VERIFICATION_CHANNEL_REQUIRED_PERMISSIONS))
    missing.push(
      'Choose a verification text channel where Drasil can open and message private threads.'
    );

  if (!hasPermission(guildPermissions, P.ManageRoles)) missing.push('Grant Drasil Manage Roles.');
  missing.push(...rolePrerequisites(source, bot, roleById, channels));
  return missing;
}

function visibleChannels(
  channels: readonly DiscordChannel[],
  actor: AuthorityFacts
): ProtocolChannel[] {
  const guildPermissions = parsePermissions(actor.permissions);
  return channels
    .filter((channel) => {
      if (
        channel.guild_id !== actor.guildId ||
        !snowflake.safeParse(channel.id).success ||
        ![0, 5].includes(channel.type) ||
        !channel.name ||
        typeof channel.name !== 'string'
      )
        return false;
      if (hasAuthority(actor, ADMINISTRATOR)) return true;
      if (!hasValidOverwrites(channel)) return false;
      const permissions = computeChannelPermissions({
        guildId: actor.guildId,
        userId: actor.userId,
        memberRoleIds: actor.roleIds,
        guildPermissions,
        overwrites: channel.permission_overwrites,
      });
      return hasPermission(permissions, P.ViewChannel);
    })
    .map(({ id, name }) => ({ id, name }));
}

function trapPrerequisites(
  source: ProtocolSource,
  roles: readonly AuthorityRole[],
  channels: readonly DiscordChannel[],
  bot: BotMembership | null
): string[] {
  const { settings } = source;
  const missing = deliveryPrerequisites(source, roles, channels, bot);
  if (settings.role_gate_enabled !== true) missing.push('Enable the trap-role guard.');
  if ((settings.honeypot_role_response_mode ?? 'restrict') !== 'restrict')
    missing.push('Set the trap-role response to restrict access and open a case.');
  const method = getEffectiveCaptchaMethod(settings);
  if (method === 'none' || !settings.captcha_mode || settings.captcha_mode === 'off')
    missing.push('Enable a security check.');
  else if (
    method === 'turnstile'
      ? captchaProviderConfigurationIssues().length > 0
      : !captchaImageSecretConfigured(process.env.DRASIL_CAPTCHA_IMAGE_ANSWER_SECRET)
  )
    missing.push('Finish configuring the security check.');
  return missing;
}

export interface ProtocolViewer {
  readonly channelDigest: string;
  readonly actorId: string;
  readonly canActivate: boolean;
}

interface EditorAccess {
  readonly channelDigest: string;
  readonly guildName: string;
  readonly guildIcon?: string | null;
  readonly username: string;
  readonly avatarUrl: string | null;
  readonly canUseWorkspace: boolean;
  readonly actor: ProtocolActor;
  readonly prerequisites: string[];
}

type FreshAuthority = Extract<FreshGuildAuthorityResult, { kind: 'available' }>['value'];
function verifiedGuildRoles(authority: FreshAuthority, guildId: string, userId: string) {
  const { guild, memberId, actor: facts, roles } = authority;
  const roleIds = new Set(roles.map((role) => role.id));
  if (
    guild.id !== guildId ||
    facts.guildId !== guildId ||
    memberId !== userId ||
    facts.userId !== userId ||
    !facts.present ||
    !roleIds.has(guildId) ||
    facts.roleIds.some((id) => !roleIds.has(id))
  )
    return null;
  return roleIds;
}

async function authenticateEditor(
  guildId: string,
  suggestionId?: string,
  expectedViewer?: ProtocolViewer
) {
  const [session, token] = await Promise.all([getCurrentAdminSession(), getCurrentDiscordToken()]);
  if (
    !session ||
    !token ||
    session.expiresAt <= Date.now() ||
    token.expiresAt <= Date.now() ||
    !snowflake.safeParse(session.userId).success
  )
    return failure('authentication_required');
  const identity = await fetchDiscordUser(token.accessToken);
  if (identity.id !== session.userId) return failure('access_denied');
  const authority = await loadFreshGuildAuthority(guildId, session.userId);
  if (authority.kind !== 'available') return failure('access_denied');
  const roleIds = verifiedGuildRoles(authority.value, guildId, session.userId);
  if (!roleIds) return failure('access_denied');
  const facts = authority.value.actor;
  // Setup writes require the owner or Administrator. Manage Guild grants
  // dashboard visibility and staff suggestions, never publication.
  const admin = hasAuthority(facts, ADMINISTRATOR);
  if (suggestionId && !admin) return failure('access_denied');
  // A tab can outlive its session. The rendered identity can only narrow fresh authority.
  if (
    expectedViewer &&
    (expectedViewer.actorId !== session.userId || expectedViewer.canActivate !== admin)
  )
    return failure('access_denied');
  return {
    ok: true as const,
    value: { session, token, authority: authority.value, roleIds, admin },
  };
}

async function resolveEditorVisibility(
  source: ProtocolSource,
  authority: FreshAuthority,
  roleIds: ReadonlySet<string>,
  admin: boolean,
  userId: string
) {
  const guildId = source.scope.guildId;
  let { actor: facts, roles } = authority;
  const responders = (source.settings.case_responder_role_ids ?? []).filter(
    (id) => id !== guildId && roleIds.has(id)
  );
  if (!admin && !hasStaffAuthority(facts, responders)) return failure('access_denied');
  let bot: BotMembership | null;
  if (source.threadId) {
    const access = await loadVisibleDiscordContext(userId, guildId, source.threadId);
    if (access.kind === 'denied')
      return failure(access.reason === 'unavailable' ? 'unavailable' : 'access_denied');
    // Thread visibility is independent of authority to suggest or publish.
    if (
      hasAuthority(access.actor, ADMINISTRATOR) !== admin ||
      !hasStaffAuthority(access.actor, responders)
    )
      return failure('access_denied');
    facts = access.actor;
    roles = access.roles;
    bot = access.bot;
  } else {
    bot = await loadBotMembership(guildId);
  }
  return { ok: true as const, value: { facts, roles, bot } };
}

/** Only this gateway accepts a responder role. It grants no general workspace access. */
export async function runProtocolAction<T>(
  target: ProtocolScope,
  operation: (review: ProtocolReview, access: EditorAccess) => Promise<T>,
  suggestionId?: string,
  expectedViewer?: ProtocolViewer
): Promise<ProtocolResult<T>> {
  const scope = scopeSchema.safeParse(target);
  if (!scope.success) return failure('invalid');
  const { guildId } = scope.data;
  try {
    const editor = await authenticateEditor(guildId, suggestionId, expectedViewer);
    if (!editor.ok) return editor;
    const { session, token, authority, roleIds, admin } = editor.value;
    const { guild } = authority;

    const database = createWebDelegationDatabase();
    const resolved = suggestionId
      ? await loadProtocolSuggestionScope(database, scope.data, suggestionId)
      : scope.data;
    const source = await loadProtocolSource(database, resolved);

    const visibility = await resolveEditorVisibility(
      source,
      authority,
      roleIds,
      admin,
      session.userId
    );
    if (!visibility.ok) return visibility;
    const { facts, roles, bot } = visibility.value;

    const guildChannels = await fetchDiscordGuildChannels(guildId);
    const channels = visibleChannels(guildChannels, facts);
    // The editor uses visible names and duplicate-name hints. A channel change can
    // invalidate the choices on screen without changing the rule revision.
    const channelDigest = canonicalDigest([...channels].sort((a, b) => a.id.localeCompare(b.id)));
    if (expectedViewer && expectedViewer.channelDigest !== channelDigest) return failure('changed');
    const prerequisites = trapPrerequisites(source, roles, guildChannels, bot);
    const actor: ProtocolActor = {
      guildId,
      userId: session.userId,
      authority: admin ? 'admin' : 'staff',
      channels,
      trapReady: prerequisites.length === 0,
    };
    const value = await withProtocolReview(database, source, actor, async (review) => {
      if (session.expiresAt <= Date.now() || token.expiresAt <= Date.now())
        throw new ProtocolReviewError('access_denied');
      const selected = review.current.rule.advertising?.channelId;
      if (selected && !channels.some((channel) => channel.id === selected) && !admin)
        throw new ProtocolReviewError('access_denied');
      return operation(review, {
        actor,
        channelDigest,
        prerequisites,
        guildName: guild.name || 'Selected server',
        guildIcon: guild.icon,
        username: session.username,
        avatarUrl: session.avatarUrl,
        canUseWorkspace: canManageGuild(facts.permissions, facts.owner),
      });
    });
    return { ok: true, value };
  } catch (error) {
    if (error instanceof ProtocolReviewError) return failure(error.code);
    if (error instanceof DiscordApiError && error.status === 401)
      return failure('authentication_required');
    return failure('unavailable');
  }
}
