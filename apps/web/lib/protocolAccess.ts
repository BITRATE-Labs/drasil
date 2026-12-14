import {
  ADMINISTRATOR,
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
import { loadFreshGuildAuthority } from './application/adapters/authority';
import { checkDiscordVisibility } from './conversationAccess';
import {
  DiscordApiError,
  fetchDiscordGuildChannels,
  fetchDiscordUser,
  type DiscordChannel,
} from './discordApi';
import {
  computeChannelPermissions,
  DISCORD_PERMISSIONS as P,
  hasPermission,
  parsePermissions,
} from './discordPermissions';
import { createWebDelegationDatabase } from './mcp/adapters/database';
import { getCurrentAdminSession, getCurrentDiscordToken } from './session';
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
      const overwrites = channel.permission_overwrites;
      if (
        !Array.isArray(overwrites) ||
        !overwrites.every(
          (item) =>
            snowflake.safeParse(item.id).success &&
            [0, 1].includes(item.type) &&
            /^\d+$/.test(item.allow) &&
            /^\d+$/.test(item.deny)
        )
      )
        return false;
      const permissions = computeChannelPermissions({
        guildId: actor.guildId,
        userId: actor.userId,
        memberRoleIds: actor.roleIds,
        guildPermissions,
        overwrites,
      });
      return hasPermission(permissions, P.ViewChannel);
    })
    .map(({ id, name }) => ({ id, name }));
}

function trapPrerequisites(
  source: ProtocolSource,
  roles: readonly { id: string; managed?: boolean }[]
): string[] {
  const { settings, caseRoleId, adminChannelId, verificationChannelId } = source;
  const missing: string[] = [];
  const usableRole = (id: unknown) =>
    id !== source.scope.guildId &&
    snowflake.safeParse(id).success &&
    roles.some((role) => role.id === id && role.managed === false);
  if (!usableRole(caseRoleId) || !adminChannelId || !verificationChannelId)
    missing.push('Configure a case role, staff channel and verification channel.');
  if (settings.role_gate_enabled !== true) missing.push('Enable the trap-role guard.');
  if (!usableRole(settings.honeypot_role_id) || settings.honeypot_role_id === caseRoleId)
    missing.push('Select an existing trap role separate from the case role.');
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

interface EditorAccess {
  readonly actor: ProtocolActor;
  readonly prerequisites: string[];
}

/** Only this gateway accepts a responder role. It grants no general workspace access. */
export async function runProtocolAction<T>(
  target: ProtocolScope,
  operation: (review: ProtocolReview, access: EditorAccess) => Promise<T>,
  suggestionId?: string
): Promise<ProtocolResult<T>> {
  const scope = scopeSchema.safeParse(target);
  if (!scope.success) return failure('invalid');
  const { guildId } = scope.data;
  try {
    const [session, token] = await Promise.all([
      getCurrentAdminSession(),
      getCurrentDiscordToken(),
    ]);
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
    const { actor: facts, guild, memberId, roles } = authority.value;
    const roleIds = new Set(roles.map((role) => role.id));
    if (
      guild.id !== guildId ||
      facts.guildId !== guildId ||
      memberId !== session.userId ||
      facts.userId !== session.userId ||
      !facts.present ||
      !roleIds.has(guildId) ||
      facts.roleIds.some((id) => !roleIds.has(id))
    )
      return failure('access_denied');
    // Setup writes require the owner or Administrator. Manage Guild grants
    // dashboard visibility and staff suggestions, never publication.
    const admin = hasAuthority(facts, ADMINISTRATOR);
    if (suggestionId && !admin) return failure('access_denied');

    const database = createWebDelegationDatabase();
    const resolved = suggestionId
      ? await loadProtocolSuggestionScope(database, scope.data, suggestionId)
      : scope.data;
    const source = await loadProtocolSource(database, resolved);
    const responders = (source.settings.case_responder_role_ids ?? []).filter(
      (id) => id !== guildId && roleIds.has(id)
    );
    if (!admin && !hasStaffAuthority(facts, responders)) return failure('access_denied');
    if (source.threadId) {
      const access = await checkDiscordVisibility(session.userId, guildId, source.threadId, {
        kind: 'allowed',
      });
      if (access.kind === 'denied')
        return failure(access.reason === 'unavailable' ? 'unavailable' : 'access_denied');
    }
    const channels = visibleChannels(await fetchDiscordGuildChannels(guildId), facts);
    const prerequisites = trapPrerequisites(source, roles);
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
      return operation(review, { actor, prerequisites });
    });
    return { ok: true, value };
  } catch (error) {
    if (error instanceof ProtocolReviewError) return failure(error.code);
    if (error instanceof DiscordApiError && error.status === 401)
      return failure('authentication_required');
    return failure('unavailable');
  }
}
