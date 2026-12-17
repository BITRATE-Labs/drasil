import { ChannelType, Collection, Guild, PermissionFlagsBits } from 'discord.js';
import {
  setupNotifications,
  verificationGuild,
  pausePersistence,
  preservedAttachmentPermissions,
} from './notificationManagerTestHarness';

function guildWithVerificationChannel(existingChannel: unknown) {
  return verificationGuild({
    fetch: jest.fn().mockResolvedValue(existingChannel),
    create: jest.fn(),
  });
}

describe('NotificationManager (unit)', () => {
  const { getContext, createManager } = setupNotifications();

  it('restores preexisting managed bits when retiring the previous case role', async () => {
    const { configService } = getContext();

    const overwriteSet = jest.fn().mockResolvedValue(undefined);
    const existingChannel = {
      id: 'verification-channel-1',
      type: ChannelType.GuildText,
      permissionOverwrites: {
        cache: new Map([
          [
            'old-case-role',
            {
              id: 'old-case-role',
              type: 0,
              allow: {
                bitfield:
                  PermissionFlagsBits.ViewChannel |
                  PermissionFlagsBits.ReadMessageHistory |
                  PermissionFlagsBits.AttachFiles,
              },
              deny: {
                bitfield:
                  PermissionFlagsBits.SendMessages |
                  PermissionFlagsBits.CreatePrivateThreads |
                  PermissionFlagsBits.MentionEveryone,
              },
            },
          ],
        ]),
        set: overwriteSet,
      },
    };
    configService.getServerConfig = jest.fn().mockResolvedValue({
      case_role_id: 'old-case-role',
      verification_channel_id: 'verification-channel-1',
      settings: {
        verification_channel_permission_sync: {
          channel_id: 'verification-channel-1',
          managed_overwrites: [
            {
              id: 'old-case-role',
              type: 0,
              managed_bits: (
                PermissionFlagsBits.ViewChannel |
                PermissionFlagsBits.ReadMessageHistory |
                PermissionFlagsBits.SendMessagesInThreads |
                PermissionFlagsBits.SendMessages |
                PermissionFlagsBits.CreatePublicThreads |
                PermissionFlagsBits.CreatePrivateThreads
              ).toString(),
              original_overwrite: {
                existed: true,
                allow: PermissionFlagsBits.ViewChannel.toString(),
                deny: PermissionFlagsBits.SendMessages.toString(),
              },
            },
          ],
        },
      },
    } as any);
    const guild = guildWithVerificationChannel(existingChannel);
    const manager = createManager();

    const { persistenceStarted, releasePersistence, recordPersistence } = pausePersistence();
    const onPermissionsUpdated = recordPersistence;
    const setupPromise = manager.setupVerificationChannel(
      guild,
      'new-case-role',
      false,
      undefined,
      'verification-channel-1',
      onPermissionsUpdated
    );
    await persistenceStarted;
    expect(overwriteSet).not.toHaveBeenCalled();
    releasePersistence();
    await setupPromise;

    const previousRoleOverwrite = overwriteSet.mock.calls[0][0].find(
      (overwrite: { id: string }) => overwrite.id === 'old-case-role'
    );
    expect(previousRoleOverwrite.allow).toBe(
      PermissionFlagsBits.ViewChannel | PermissionFlagsBits.AttachFiles
    );
    expect(previousRoleOverwrite.deny).toBe(
      PermissionFlagsBits.SendMessages | PermissionFlagsBits.MentionEveryone
    );
    expect(onPermissionsUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'verification-channel-1' }),
      expect.objectContaining({
        channel_id: 'verification-channel-1',
        managed_overwrites: expect.arrayContaining([
          expect.objectContaining({
            id: 'new-case-role',
            type: 0,
            original_overwrite: {
              existed: false,
              allow: '0',
              deny: '0',
            },
          }),
        ]),
      })
    );
  });

  it('restores Drasil-managed permissions when an administrator role is retired', async () => {
    const { configService } = getContext();

    const managedBits =
      PermissionFlagsBits.ViewChannel |
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.ReadMessageHistory;
    const overwriteSet = jest.fn().mockResolvedValue(undefined);
    const existingChannel = {
      id: 'verification-channel-1',
      type: ChannelType.GuildText,
      permissionOverwrites: {
        cache: new Map([
          [
            'retired-admin-role',
            {
              id: 'retired-admin-role',
              type: 0,
              allow: { bitfield: managedBits | PermissionFlagsBits.AttachFiles },
              deny: { bitfield: PermissionFlagsBits.MentionEveryone },
            },
          ],
        ]),
        set: overwriteSet,
      },
    };
    configService.getServerConfig = jest.fn().mockResolvedValue({
      case_role_id: 'case-role-1',
      verification_channel_id: 'verification-channel-1',
      settings: {
        verification_channel_permission_sync: {
          channel_id: 'verification-channel-1',
          managed_overwrites: [
            {
              id: 'retired-admin-role',
              type: 0,
              managed_bits: managedBits.toString(),
              original_overwrite: preservedAttachmentPermissions(),
            },
          ],
        },
      },
    } as any);
    const guild = guildWithVerificationChannel(existingChannel);
    const manager = createManager();

    await manager.setupVerificationChannel(
      guild,
      'case-role-1',
      false,
      undefined,
      'verification-channel-1'
    );

    const retiredAdminOverwrite = overwriteSet.mock.calls[0][0].find(
      (overwrite: { id: string }) => overwrite.id === 'retired-admin-role'
    );
    expect(retiredAdminOverwrite).toEqual({
      id: 'retired-admin-role',
      type: 0,
      allow: PermissionFlagsBits.AttachFiles,
      deny: PermissionFlagsBits.MentionEveryone,
    });
  });

  it('preserves a previous case-role overwrite when no Drasil provenance exists', async () => {
    const { configService } = getContext();

    const overwriteSet = jest.fn().mockResolvedValue(undefined);
    const originalAllow = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.AttachFiles;
    const originalDeny = PermissionFlagsBits.SendMessages | PermissionFlagsBits.MentionEveryone;
    const existingChannel = {
      id: 'verification-channel-1',
      type: ChannelType.GuildText,
      permissionOverwrites: {
        cache: new Map([
          [
            'old-case-role',
            {
              id: 'old-case-role',
              type: 0,
              allow: { bitfield: originalAllow },
              deny: { bitfield: originalDeny },
            },
          ],
        ]),
        set: overwriteSet,
      },
    };
    configService.getServerConfig = jest.fn().mockResolvedValue({
      case_role_id: 'old-case-role',
      verification_channel_id: 'verification-channel-1',
      settings: {},
    } as any);
    const guild = guildWithVerificationChannel(existingChannel);
    const manager = createManager();

    await manager.setupVerificationChannel(
      guild,
      'new-case-role',
      false,
      undefined,
      'verification-channel-1'
    );

    const previousRoleOverwrite = overwriteSet.mock.calls[0][0].find(
      (overwrite: { id: string }) => overwrite.id === 'old-case-role'
    );
    expect(previousRoleOverwrite).toEqual({
      id: 'old-case-role',
      type: 0,
      allow: originalAllow,
      deny: originalDeny,
    });
  });

  it('treats a deleted previous verification channel as already restored', async () => {
    const guild = {
      channels: {
        fetch: jest.fn().mockRejectedValue({ code: 10003, message: 'Unknown Channel' }),
      },
    } as unknown as Guild;
    const manager = createManager();

    await expect(
      manager.restoreVerificationChannelManagedPermissions(guild, {
        channel_id: 'deleted-channel',
        managed_overwrites: [],
      })
    ).resolves.toBe(true);
  });

  it('removes shipped legacy verification overwrites while preserving unrelated access', async () => {
    const overwriteSet = jest.fn().mockResolvedValue(undefined);
    const legacyEveryoneDeny =
      PermissionFlagsBits.ViewChannel |
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.ReadMessageHistory |
      PermissionFlagsBits.CreatePublicThreads |
      PermissionFlagsBits.CreatePrivateThreads;
    const legacyCaseAllow =
      PermissionFlagsBits.ViewChannel |
      PermissionFlagsBits.ReadMessageHistory |
      PermissionFlagsBits.SendMessagesInThreads;
    const legacyCaseDeny =
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.CreatePublicThreads |
      PermissionFlagsBits.CreatePrivateThreads;
    const legacyBotAllow =
      PermissionFlagsBits.ViewChannel |
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.ReadMessageHistory |
      PermissionFlagsBits.ManageChannels |
      PermissionFlagsBits.ManageThreads |
      PermissionFlagsBits.CreatePublicThreads |
      PermissionFlagsBits.CreatePrivateThreads |
      PermissionFlagsBits.SendMessagesInThreads |
      PermissionFlagsBits.ModerateMembers;
    const currentAdminAllow =
      PermissionFlagsBits.ViewChannel |
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.ReadMessageHistory;
    const channel = {
      id: 'legacy-channel',
      type: ChannelType.GuildText,
      permissionOverwrites: {
        cache: new Map([
          [
            'guild-1',
            {
              id: 'guild-1',
              type: 0,
              allow: { bitfield: 0n },
              deny: { bitfield: legacyEveryoneDeny },
            },
          ],
          [
            'old-case-role',
            {
              id: 'old-case-role',
              type: 0,
              allow: { bitfield: legacyCaseAllow },
              deny: { bitfield: legacyCaseDeny },
            },
          ],
          [
            'bot-1',
            {
              id: 'bot-1',
              type: 1,
              allow: { bitfield: legacyBotAllow },
              deny: { bitfield: 0n },
            },
          ],
          [
            'current-admin-role',
            {
              id: 'current-admin-role',
              type: 0,
              allow: { bitfield: currentAdminAllow },
              deny: { bitfield: 0n },
            },
          ],
          [
            'unrelated-role',
            {
              id: 'unrelated-role',
              type: 0,
              allow: { bitfield: PermissionFlagsBits.AttachFiles },
              deny: { bitfield: 0n },
            },
          ],
        ]),
        set: overwriteSet,
      },
    };
    const guild = {
      roles: {
        everyone: { id: 'guild-1' },
        cache: {
          filter: jest.fn().mockReturnValue(
            new Collection([
              [
                'current-admin-role',
                {
                  id: 'current-admin-role',
                  permissions: { has: jest.fn().mockReturnValue(true) },
                },
              ],
            ])
          ),
        },
      },
      channels: { fetch: jest.fn().mockResolvedValue(channel) },
    } as unknown as Guild;
    const manager = createManager({ user: { id: 'bot-1' } } as any);

    await expect(
      manager.restoreLegacyVerificationChannelPermissions(guild, 'legacy-channel', 'old-case-role')
    ).resolves.toBe(true);

    expect(overwriteSet).toHaveBeenCalledWith(
      [
        {
          id: 'current-admin-role',
          type: 0,
          allow: currentAdminAllow,
          deny: 0n,
        },
        {
          id: 'unrelated-role',
          type: 0,
          allow: PermissionFlagsBits.AttachFiles,
          deny: 0n,
        },
      ],
      'Restore retired Drasil verification channel permissions'
    );
  });
});
