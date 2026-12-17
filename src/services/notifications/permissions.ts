import { Guild, PermissionFlagsBits, OverwriteResolvable, TextChannel } from 'discord.js';
import {
  type VerificationChannelManagedOverwriteState,
  type VerificationChannelPermissionSyncState,
} from '../../repositories/types';
import {
  CASE_ROLE_VERIFICATION_ALLOW_PERMISSIONS,
  CASE_ROLE_VERIFICATION_DENY_PERMISSIONS,
} from '../../utils/verificationChannelPermissions';
import type { VerificationPermissionSnapshot, VerificationPermissionOverwrite } from './contracts';
import type { NotificationDependencies } from './dependencies';

export function snapshotPermissionOverwrites(channel: TextChannel): VerificationPermissionSnapshot {
  type ExistingOverwrite = {
    readonly id: string;
    readonly type: 0 | 1;
    readonly allow: { readonly bitfield: bigint };
    readonly deny: { readonly bitfield: bigint };
  };
  const cache = channel.permissionOverwrites.cache as
    { values?: () => IterableIterator<ExistingOverwrite> } | undefined;
  const existingOverwrites = typeof cache?.values === 'function' ? [...cache.values()] : [];
  return {
    channelId: channel.id,
    entries: existingOverwrites.map((existing) => ({
      id: existing.id,
      type: existing.type,
      allow: existing.allow.bitfield,
      deny: existing.deny.bitfield,
    })),
  };
}

export function buildVerificationChannelPermissionOverwrites(
  deps: NotificationDependencies,
  guild: Guild,
  caseRoleId: string
): VerificationPermissionOverwrite[] {
  const permissionOverwrites = buildLegacyVerificationChannelPermissionOverwrites(
    deps,
    guild,
    caseRoleId
  );

  // Find admin roles by checking for manage channels permission
  const adminRoles = guild.roles.cache.filter((role) =>
    role.permissions.has(PermissionFlagsBits.ManageChannels)
  );

  // Add admin roles to permission overwrites
  adminRoles.forEach((role) => {
    permissionOverwrites.push({
      id: role.id,
      type: 0,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  });

  return permissionOverwrites;
}

export function buildLegacyVerificationChannelPermissionOverwrites(
  deps: NotificationDependencies,
  guild: Guild,
  caseRoleId: string
): VerificationPermissionOverwrite[] {
  const permissionOverwrites: VerificationPermissionOverwrite[] = [
    // Default role (everyone) - deny access
    {
      id: guild.roles.everyone.id,
      type: 0,
      deny: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.CreatePrivateThreads,
      ],
    },
    // Case role - can use its private thread without posting in the shared parent channel.
    {
      id: caseRoleId,
      type: 0,
      allow: CASE_ROLE_VERIFICATION_ALLOW_PERMISSIONS,
      deny: CASE_ROLE_VERIFICATION_DENY_PERMISSIONS,
    },
  ];

  if (deps.client.user?.id) {
    permissionOverwrites.push({
      id: deps.client.user.id,
      type: 1,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ManageThreads,
        PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.CreatePrivateThreads,
        PermissionFlagsBits.SendMessagesInThreads,
        PermissionFlagsBits.ModerateMembers,
      ],
    });
  }

  return permissionOverwrites;
}

export function mergeVerificationChannelPermissionOverwrites(
  snapshot: VerificationPermissionSnapshot,
  desired: readonly VerificationPermissionOverwrite[],
  previousSyncState: VerificationChannelPermissionSyncState | undefined
): OverwriteResolvable[] {
  const desiredIds = new Set(desired.map((overwrite) => overwrite.id));
  const existingById = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
  const preserved = snapshot.entries
    .filter((entry) => !desiredIds.has(entry.id))
    .flatMap((entry) => {
      const previousManagedOverwrite = findManagedOverwriteState(
        previousSyncState,
        snapshot.channelId,
        entry.id,
        entry.type
      );
      if (!previousManagedOverwrite) {
        return [{ id: entry.id, type: entry.type, allow: entry.allow, deny: entry.deny }];
      }

      const managedBits = BigInt(previousManagedOverwrite.managed_bits);
      const original = previousManagedOverwrite.original_overwrite;
      const allow = (entry.allow & ~managedBits) | (BigInt(original.allow) & managedBits);
      const deny = (entry.deny & ~managedBits) | (BigInt(original.deny) & managedBits);
      return !original.existed && allow === 0n && deny === 0n
        ? []
        : [{ id: entry.id, type: entry.type, allow, deny }];
    });
  const merged = desired.map((overwrite) => {
    const existing = existingById.get(overwrite.id);
    if (!existing) {
      return overwrite;
    }

    const desiredAllow = combinePermissionBits(overwrite.allow);
    const desiredDeny = combinePermissionBits(overwrite.deny);
    const desiredManagedBits = desiredAllow | desiredDeny;
    const previousManagedOverwrite = findManagedOverwriteState(
      previousSyncState,
      snapshot.channelId,
      overwrite.id,
      existing.type
    );
    const previousManagedBits = previousManagedOverwrite
      ? BigInt(previousManagedOverwrite.managed_bits)
      : 0n;
    const managedBits = desiredManagedBits | previousManagedBits;
    const original = previousManagedOverwrite?.original_overwrite;
    const restoredPreviousAllow = original
      ? BigInt(original.allow) & (previousManagedBits & ~desiredManagedBits)
      : 0n;
    const restoredPreviousDeny = original
      ? BigInt(original.deny) & (previousManagedBits & ~desiredManagedBits)
      : 0n;
    return {
      id: overwrite.id,
      type: existing.type,
      allow: (existing.allow & ~managedBits) | restoredPreviousAllow | desiredAllow,
      deny: (existing.deny & ~managedBits) | restoredPreviousDeny | desiredDeny,
    };
  });

  return [...preserved, ...merged];
}

export function buildVerificationPermissionSyncState(
  snapshot: VerificationPermissionSnapshot,
  previousSyncState: VerificationChannelPermissionSyncState | undefined,
  desired: readonly VerificationPermissionOverwrite[]
): VerificationChannelPermissionSyncState {
  return {
    channel_id: snapshot.channelId,
    managed_overwrites: desired.map((overwrite) => {
      const previous = findManagedOverwriteState(
        previousSyncState,
        snapshot.channelId,
        overwrite.id,
        overwrite.type
      );
      if (previous) {
        return {
          ...previous,
          managed_bits: (
            combinePermissionBits(overwrite.allow) | combinePermissionBits(overwrite.deny)
          ).toString(),
        };
      }
      const original = snapshot.entries.find(
        (entry) => entry.id === overwrite.id && entry.type === overwrite.type
      );
      return {
        id: overwrite.id,
        type: overwrite.type,
        managed_bits: (
          combinePermissionBits(overwrite.allow) | combinePermissionBits(overwrite.deny)
        ).toString(),
        original_overwrite: {
          existed: Boolean(original),
          allow: (original?.allow ?? 0n).toString(),
          deny: (original?.deny ?? 0n).toString(),
        },
      };
    }),
  };
}

function findManagedOverwriteState(
  state: VerificationChannelPermissionSyncState | undefined,
  channelId: string,
  id: string,
  type: 0 | 1
): VerificationChannelManagedOverwriteState | undefined {
  return state?.channel_id === channelId
    ? state.managed_overwrites.find((entry) => entry.id === id && entry.type === type)
    : undefined;
}

export function restoreManagedPermissionOverwrites(
  snapshot: VerificationPermissionSnapshot,
  state: VerificationChannelPermissionSyncState
): OverwriteResolvable[] {
  const managedIds = new Set(state.managed_overwrites.map((entry) => `${entry.type}:${entry.id}`));
  const preserved = snapshot.entries
    .filter((entry) => !managedIds.has(`${entry.type}:${entry.id}`))
    .map((entry) => ({
      id: entry.id,
      type: entry.type,
      allow: entry.allow,
      deny: entry.deny,
    }));
  const currentById = new Map(
    snapshot.entries.map((entry) => [`${entry.type}:${entry.id}`, entry])
  );
  const restored = state.managed_overwrites.flatMap((managed) => {
    const current = currentById.get(`${managed.type}:${managed.id}`);
    const managedBits = BigInt(managed.managed_bits);
    const original = managed.original_overwrite;
    const allow = ((current?.allow ?? 0n) & ~managedBits) | (BigInt(original.allow) & managedBits);
    const deny = ((current?.deny ?? 0n) & ~managedBits) | (BigInt(original.deny) & managedBits);
    return !original.existed && allow === 0n && deny === 0n
      ? []
      : [{ id: managed.id, type: managed.type, allow, deny }];
  });
  return [...preserved, ...restored];
}

export function combinePermissionBits(bits: readonly bigint[] | undefined): bigint {
  return bits?.reduce((combined, bit) => combined | bit, 0n) ?? 0n;
}
