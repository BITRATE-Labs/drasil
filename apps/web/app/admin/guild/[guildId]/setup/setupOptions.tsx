import { type SetupDashboardContext } from '@/lib/setupDashboardService';
import type { DiscordChannel, DiscordRole } from '@/lib/discordApi';

const DISCORD_CATEGORY_CHANNEL_TYPE = 4;

export function channelOptions(
  channels: readonly DiscordChannel[],
  savedChannelId: string | null | undefined
) {
  const savedChannel = savedChannelId
    ? channels.find((channel) => channel.id === savedChannelId)
    : null;
  return [
    savedChannelId && !savedChannel ? (
      <option key={`saved-channel-${savedChannelId}`} value={savedChannelId}>
        Saved channel ({savedChannelId})
      </option>
    ) : null,
    ...channels.map((channel) => (
      <option key={channel.id} value={channel.id}>
        #{channel.name}
      </option>
    )),
  ];
}

export function channelMultiOptions(
  channels: readonly DiscordChannel[],
  savedChannelIds: readonly string[],
  kind: 'channel' | 'category'
) {
  const selectableChannels = channels
    .filter((channel) =>
      kind === 'category'
        ? channel.type === DISCORD_CATEGORY_CHANNEL_TYPE
        : channel.type !== DISCORD_CATEGORY_CHANNEL_TYPE
    )
    .sort((left, right) => left.name.localeCompare(right.name));
  const selectableChannelIds = new Set(selectableChannels.map((channel) => channel.id));
  const missingSavedChannelIds = savedChannelIds.filter(
    (channelId) => !selectableChannelIds.has(channelId)
  );
  return [
    ...missingSavedChannelIds.map((channelId) => (
      <option key={`saved-channel-${channelId}`} value={channelId}>
        Saved {kind} ({channelId})
      </option>
    )),
    ...selectableChannels.map((channel) => (
      <option key={channel.id} value={channel.id}>
        {kind === 'category' ? channel.name : `#${channel.name}`}
      </option>
    )),
  ];
}

export function roleOptions(roles: readonly DiscordRole[], savedRoleId: string | null | undefined) {
  const selectableRoles = roles
    .filter((role) => !role.managed)
    .sort((left, right) => right.position - left.position);
  const savedRole = savedRoleId ? selectableRoles.find((role) => role.id === savedRoleId) : null;
  return [
    savedRoleId && !savedRole ? (
      <option key={`saved-role-${savedRoleId}`} value={savedRoleId}>
        Saved role ({savedRoleId})
      </option>
    ) : null,
    ...selectableRoles.map((role) => (
      <option key={role.id} value={role.id}>
        @{role.name}
      </option>
    )),
  ];
}

export function roleMultiOptions(
  guildId: string,
  roles: readonly DiscordRole[],
  savedRoleIds: readonly string[]
) {
  const selectableRoles = roles
    .filter((role) => !role.managed && role.id !== guildId)
    .sort((left, right) => right.position - left.position);
  const selectableRoleIds = new Set(selectableRoles.map((role) => role.id));
  const missingSavedRoleIds = savedRoleIds.filter((roleId) => !selectableRoleIds.has(roleId));
  return [
    ...missingSavedRoleIds.map((roleId) => (
      <option key={`saved-role-${roleId}`} value={roleId}>
        Saved role ({roleId})
      </option>
    )),
    ...selectableRoles.map((role) => (
      <option key={role.id} value={role.id}>
        @{role.name}
      </option>
    )),
  ];
}

export type ServerProps = { readonly server: SetupDashboardContext['dashboard']['server'] };

type ServerSettings = NonNullable<ServerProps['server']>['settings'];

export function formSettings(server: ServerProps['server']): Partial<ServerSettings> {
  return server?.settings ?? {};
}
