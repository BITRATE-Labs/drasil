import {
  Guild,
  ChannelType,
  GuildChannelCreateOptions,
  GuildBasedChannel,
  TextChannel,
} from 'discord.js';
import { type VerificationChannelPermissionSyncState } from '../../repositories/types';
import type { NotificationDependencies } from './dependencies';
import type { VerificationPermissionSnapshot, VerificationChannelSetup } from './contracts';
import {
  buildVerificationChannelPermissionOverwrites,
  snapshotPermissionOverwrites,
  buildVerificationPermissionSyncState,
  mergeVerificationChannelPermissionOverwrites,
  restoreManagedPermissionOverwrites,
  buildLegacyVerificationChannelPermissionOverwrites,
  combinePermissionBits,
} from './permissions';

const VERIFICATION_CHANNEL_NAME = 'verification';

const DISCORD_UNKNOWN_CHANNEL_ERROR_CODE = 10003;

async function resolveVerificationChannel(
  deps: NotificationDependencies,
  guild: Guild,
  options: VerificationChannelSetup
): Promise<TextChannel | null | undefined> {
  const { binding, configuredVerificationChannelId } = options;
  if (!binding)
    return findConfiguredVerificationChannel(deps, guild, configuredVerificationChannelId);
  const channel =
    binding.choice.kind === 'reuse'
      ? await guild.channels.fetch(binding.choice.id, { force: true })
      : null;
  if (
    binding.choice.kind === 'reuse' &&
    (!channel || channel.type !== ChannelType.GuildText || channel.guildId !== guild.id)
  )
    return undefined; // A failed bound reuse must not create a replacement.
  return channel?.type === ChannelType.GuildText ? channel : null;
}

async function syncExistingChannel(
  deps: NotificationDependencies,
  guild: Guild,
  configuredVerificationChannel: TextChannel,
  options: VerificationChannelSetup,
  previousSyncState: VerificationChannelPermissionSyncState | undefined,
  permissionOverwrites: ReturnType<typeof buildVerificationChannelPermissionOverwrites>
): Promise<string> {
  const { onPermissionsUpdated, persistConfig } = options;
  const snapshot = snapshotPermissionOverwrites(configuredVerificationChannel);
  const nextSyncState = buildVerificationPermissionSyncState(
    snapshot,
    previousSyncState,
    permissionOverwrites
  );
  await onPermissionsUpdated?.(snapshot, nextSyncState);
  if (persistConfig) {
    await persistVerificationChannelConfiguration(
      deps,
      guild.id,
      configuredVerificationChannel.id,
      nextSyncState
    );
  }
  await configuredVerificationChannel.permissionOverwrites.set(
    mergeVerificationChannelPermissionOverwrites(snapshot, permissionOverwrites, previousSyncState),
    'Sync Drasil verification channel permissions'
  );

  return configuredVerificationChannel.id;
}

async function priorVerificationSyncState(
  deps: NotificationDependencies,
  guild: Guild,
  options: VerificationChannelSetup
): Promise<VerificationChannelPermissionSyncState | undefined> {
  const { binding, persistConfig, previousSyncStateOverride } = options;
  if (binding && persistConfig)
    throw new Error('Bound verification setup must persist through its scoped workflow.');
  const serverConfig = binding ? null : await deps.configService.getServerConfig(guild.id);
  const previousSyncState = binding
    ? (binding.previousSyncState ?? undefined)
    : (previousSyncStateOverride ?? serverConfig?.settings.verification_channel_permission_sync);
  return previousSyncState;
}

/**
 * Sets up a verification channel with appropriate permissions
 * @param guild The Discord guild to set up the channel in
 * @param caseRoleId The ID of the case role
 * @returns The ID of the created channel or null if creation failed
 */
export async function setupVerificationChannel(
  deps: NotificationDependencies,
  guild: Guild,
  caseRoleId: string,
  options: VerificationChannelSetup
): Promise<string | null> {
  if (!caseRoleId) {
    console.error('Case role ID is required to set up verification channel');
    return null;
  }

  const { persistConfig, onChannelCreated } = options;
  let createdVerificationChannel: GuildBasedChannel | null = null;
  try {
    const previousSyncState = await priorVerificationSyncState(deps, guild, options);
    const permissionOverwrites = buildVerificationChannelPermissionOverwrites(
      deps,
      guild,
      caseRoleId
    );
    const configuredVerificationChannel = await resolveVerificationChannel(deps, guild, options);
    if (configuredVerificationChannel === undefined) return null;
    if (configuredVerificationChannel)
      return await syncExistingChannel(
        deps,
        guild,
        configuredVerificationChannel,
        options,
        previousSyncState,
        permissionOverwrites
      );

    // Create the verification channel
    const channelOptions: GuildChannelCreateOptions = {
      name: VERIFICATION_CHANNEL_NAME,
      type: ChannelType.GuildText,
      permissionOverwrites: permissionOverwrites,
      topic:
        'This channel is for verifying users flagged by the anti-spam system. Only admins and flagged users can see this channel.',
    };

    const verificationChannel = await guild.channels.create(channelOptions);
    createdVerificationChannel = verificationChannel;
    const nextSyncState = buildVerificationPermissionSyncState(
      { channelId: verificationChannel.id, entries: [] },
      undefined,
      permissionOverwrites
    );
    await onChannelCreated?.(verificationChannel.id, nextSyncState);

    if (persistConfig) {
      await persistVerificationChannelConfiguration(
        deps,
        guild.id,
        verificationChannel.id,
        nextSyncState
      );
    }

    return verificationChannel.id;
  } catch (error) {
    if (createdVerificationChannel) {
      try {
        await createdVerificationChannel.delete(
          'Rolling back Drasil verification channel after setup persistence failed'
        );
      } catch (rollbackError) {
        console.error('Failed to roll back created verification channel:', rollbackError);
      }
    }
    console.error('Failed to set up verification channel:', error);
    return null;
  }
}

async function persistVerificationChannelConfiguration(
  deps: NotificationDependencies,
  guildId: string,
  channelId: string,
  state: VerificationChannelPermissionSyncState
): Promise<void> {
  await deps.configService.updateServerSettings(guildId, {
    verification_channel_permission_sync: state,
  });
  await deps.configService.updateServerConfig(guildId, {
    verification_channel_id: channelId,
  });
}

export async function restoreVerificationChannelPermissions(
  guild: Guild,
  snapshot: VerificationPermissionSnapshot
): Promise<boolean> {
  try {
    const channel = await guild.channels.fetch(snapshot.channelId).catch(() => null);
    if (channel?.type !== ChannelType.GuildText) {
      return false;
    }
    await channel.permissionOverwrites.set(
      snapshot.entries.map((entry) => ({
        id: entry.id,
        type: entry.type,
        allow: entry.allow,
        deny: entry.deny,
      })),
      'Roll back Drasil verification channel permission sync'
    );
    return true;
  } catch (error) {
    console.error(`Failed to restore verification permissions for ${snapshot.channelId}:`, error);
    return false;
  }
}

export async function restoreVerificationChannelManagedPermissions(
  guild: Guild,
  state: VerificationChannelPermissionSyncState,
  onPermissionsUpdated?: (snapshot: VerificationPermissionSnapshot) => void
): Promise<boolean> {
  try {
    const channel = await guild.channels.fetch(state.channel_id).catch((error: unknown) => {
      if (isUnknownChannelError(error)) {
        return null;
      }
      throw error;
    });
    if (!channel) {
      return true;
    }
    if (channel.type !== ChannelType.GuildText) {
      return false;
    }
    const snapshot = snapshotPermissionOverwrites(channel);
    onPermissionsUpdated?.(snapshot);
    await channel.permissionOverwrites.set(
      restoreManagedPermissionOverwrites(snapshot, state),
      'Restore retired Drasil verification channel permissions'
    );
    return true;
  } catch (error) {
    console.error(
      `Failed to restore Drasil-managed verification permissions for ${state.channel_id}:`,
      error
    );
    return false;
  }
}

export async function restoreLegacyVerificationChannelPermissions(
  deps: NotificationDependencies,
  guild: Guild,
  channelId: string,
  caseRoleId: string,
  onPermissionsUpdated?: (snapshot: VerificationPermissionSnapshot) => void
): Promise<boolean> {
  // The shipped pre-provenance path replaced the complete overwrite set, so no prior values
  // can be reconstructed. Only stable identities can safely be treated as Drasil-managed:
  // current admin-role permissions may not match the roles setup originally selected.
  const legacyState: VerificationChannelPermissionSyncState = {
    channel_id: channelId,
    managed_overwrites: buildLegacyVerificationChannelPermissionOverwrites(
      deps,
      guild,
      caseRoleId
    ).map((overwrite) => ({
      id: overwrite.id,
      type: overwrite.type,
      managed_bits: (
        combinePermissionBits(overwrite.allow) | combinePermissionBits(overwrite.deny)
      ).toString(),
      original_overwrite: {
        existed: false,
        allow: '0',
        deny: '0',
      },
    })),
  };
  return deps.actions.restoreVerificationChannelManagedPermissions(
    guild,
    legacyState,
    onPermissionsUpdated
  );
}

function isUnknownChannelError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === DISCORD_UNKNOWN_CHANNEL_ERROR_CODE
  );
}

async function findConfiguredVerificationChannel(
  deps: NotificationDependencies,
  guild: Guild,
  resolvedVerificationChannelId?: string
): Promise<TextChannel | null> {
  let verificationChannelId = resolvedVerificationChannelId ?? null;
  if (!verificationChannelId) {
    const serverConfig = await deps.configService.getServerConfig(guild.id).catch((error) => {
      console.warn(
        'Failed to load server config while checking for an existing verification channel:',
        error
      );
      return null;
    });
    verificationChannelId = serverConfig?.verification_channel_id ?? null;
  }

  if (!verificationChannelId) {
    const matchingChannels = findMatchingVerificationChannels(guild);
    if (matchingChannels.length === 1) {
      return matchingChannels[0];
    }
    if (matchingChannels.length > 1) {
      console.warn(
        `Multiple #${VERIFICATION_CHANNEL_NAME} channels found in guild ${guild.id}; require an explicit verification channel.`
      );
    }
    return null;
  }

  const cachedChannel = guild.channels.cache.find(
    (channel) => channel.id === verificationChannelId
  );
  if (isTextChannel(cachedChannel)) {
    return cachedChannel;
  }

  const fetchedChannel = await guild.channels.fetch(verificationChannelId).catch((error) => {
    console.warn(
      'Failed to fetch configured verification channel while setting up permissions:',
      error
    );
    return null;
  });

  return isTextChannel(fetchedChannel) ? fetchedChannel : null;
}

function findMatchingVerificationChannels(guild: Guild): TextChannel[] {
  const guildLike = guild as { channels?: { cache?: unknown } };
  const values = getCachedChannelValues(guildLike.channels?.cache);

  return values.filter(
    (channel): channel is TextChannel =>
      isTextChannel(channel as GuildBasedChannel | null | undefined) &&
      (channel as TextChannel).name === VERIFICATION_CHANNEL_NAME
  );
}

function getCachedChannelValues(cache: unknown): unknown[] {
  const cacheWithValues = cache as { values?: unknown } | null;
  if (typeof cacheWithValues?.values === 'function') {
    return [...(cacheWithValues.values as () => Iterable<unknown>)()];
  }

  const iterableCache = cache as { [Symbol.iterator]?: unknown } | null;
  if (typeof iterableCache?.[Symbol.iterator] === 'function') {
    return [...(cache as Iterable<unknown>)];
  }

  return [];
}

function isTextChannel(channel: GuildBasedChannel | null | undefined): channel is TextChannel {
  return channel?.type === ChannelType.GuildText;
}
