import { ChannelType, Collection, Guild, PermissionFlagsBits } from 'discord.js';
import {
  setupNotifications,
  verificationGuild,
  pausePersistence,
  preservedAttachmentPermissions,
} from './notificationManagerTestHarness';

describe('NotificationManager (unit)', () => {
  const { getContext, createManager } = setupNotifications();

  it('reuses the configured verification text channel instead of creating a duplicate', async () => {
    const { configService } = getContext();

    const overwriteSet = jest.fn().mockResolvedValue(undefined);
    const existingChannel = {
      id: 'verification-channel-1',
      name: 'verification',
      type: ChannelType.GuildText,
      permissionOverwrites: {
        cache: new Map([
          [
            'staff-role-1',
            {
              id: 'staff-role-1',
              type: 0,
              allow: { bitfield: PermissionFlagsBits.ViewChannel },
              deny: { bitfield: 0n },
            },
          ],
          [
            'case-role-1',
            {
              id: 'case-role-1',
              type: 0,
              allow: {
                bitfield: PermissionFlagsBits.AttachFiles | PermissionFlagsBits.SendMessages,
              },
              deny: {
                bitfield: PermissionFlagsBits.MentionEveryone | PermissionFlagsBits.ViewChannel,
              },
            },
          ],
        ]),
        set: overwriteSet,
      },
    };
    const createChannel = jest.fn();
    const fetchChannel = jest.fn().mockResolvedValue(existingChannel);
    configService.getServerConfig = jest.fn().mockResolvedValue({
      case_role_id: 'case-role-1',
      verification_channel_id: 'verification-channel-1',
      settings: {
        verification_channel_permission_sync: {
          channel_id: 'verification-channel-1',
          managed_overwrites: [
            {
              id: 'case-role-1',
              type: 0,
              managed_bits: (
                PermissionFlagsBits.ViewChannel |
                PermissionFlagsBits.ReadMessageHistory |
                PermissionFlagsBits.SendMessagesInThreads |
                PermissionFlagsBits.SendMessages |
                PermissionFlagsBits.CreatePublicThreads |
                PermissionFlagsBits.CreatePrivateThreads
              ).toString(),
              original_overwrite: preservedAttachmentPermissions(),
            },
          ],
        },
      },
    } as any);
    const guild = verificationGuild({ fetch: fetchChannel, create: createChannel });

    const manager = createManager();

    const channelId = await manager.setupVerificationChannel(guild, 'case-role-1');

    expect(channelId).toBe('verification-channel-1');
    expect(fetchChannel).toHaveBeenCalledWith('verification-channel-1');
    expect(overwriteSet).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: 'guild-1' }),
        expect.objectContaining({ id: 'case-role-1' }),
        expect.objectContaining({
          id: 'staff-role-1',
          allow: PermissionFlagsBits.ViewChannel,
        }),
      ]),
      'Sync Drasil verification channel permissions'
    );
    const caseRoleOverwrite = overwriteSet.mock.calls[0][0].find(
      (overwrite: { id: string }) => overwrite.id === 'case-role-1'
    );
    expect(caseRoleOverwrite.allow & PermissionFlagsBits.AttachFiles).toBe(
      PermissionFlagsBits.AttachFiles
    );
    expect(caseRoleOverwrite.allow & PermissionFlagsBits.ViewChannel).toBe(
      PermissionFlagsBits.ViewChannel
    );
    expect(caseRoleOverwrite.allow & PermissionFlagsBits.SendMessages).toBe(0n);
    expect(caseRoleOverwrite.deny & PermissionFlagsBits.MentionEveryone).toBe(
      PermissionFlagsBits.MentionEveryone
    );
    expect(caseRoleOverwrite.deny & PermissionFlagsBits.SendMessages).toBe(
      PermissionFlagsBits.SendMessages
    );
    expect(caseRoleOverwrite.deny & PermissionFlagsBits.ViewChannel).toBe(0n);
    expect(createChannel).not.toHaveBeenCalled();
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      verification_channel_permission_sync: {
        channel_id: 'verification-channel-1',
        managed_overwrites: expect.arrayContaining([
          expect.objectContaining({
            id: 'case-role-1',
            type: 0,
            original_overwrite: preservedAttachmentPermissions(),
          }),
        ]),
      },
    });
    expect(configService.updateServerConfig).toHaveBeenCalledWith('guild-1', {
      verification_channel_id: 'verification-channel-1',
    });
    expect(
      (configService.updateServerSettings as jest.Mock).mock.invocationCallOrder[0]
    ).toBeLessThan((configService.updateServerConfig as jest.Mock).mock.invocationCallOrder[0]);
    expect(
      (configService.updateServerConfig as jest.Mock).mock.invocationCallOrder[0]
    ).toBeLessThan(overwriteSet.mock.invocationCallOrder[0]);
  });

  it('waits for created-channel provenance persistence before returning', async () => {
    const { configService } = getContext();

    configService.getServerConfig = jest.fn().mockResolvedValue({
      verification_channel_id: null,
      settings: {},
    } as any);
    const createChannel = jest.fn().mockResolvedValue({ id: 'created-verification-channel' });
    const guild = verificationGuild({ fetch: jest.fn(), create: createChannel });
    const manager = createManager();

    const { persistenceStarted, releasePersistence, recordPersistence } = pausePersistence();
    const onChannelCreated = recordPersistence;
    let setupFinished = false;
    const setupPromise = manager
      .setupVerificationChannel(guild, 'case-role-1', false, onChannelCreated)
      .then((channelId) => {
        setupFinished = true;
        return channelId;
      });

    await persistenceStarted;
    expect(setupFinished).toBe(false);
    releasePersistence();

    await expect(setupPromise).resolves.toBe('created-verification-channel');
    expect(onChannelCreated).toHaveBeenCalledWith(
      'created-verification-channel',
      expect.objectContaining({ channel_id: 'created-verification-channel' })
    );
  });

  it('deletes a created verification channel when its initial config persistence fails', async () => {
    const { configService } = getContext();

    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    configService.getServerConfig = jest.fn().mockResolvedValue({
      verification_channel_id: null,
      settings: {},
    } as any);
    configService.updateServerSettings = jest.fn().mockRejectedValue(new Error('save failed'));
    const deleteChannel = jest.fn().mockResolvedValue(undefined);
    const createChannel = jest.fn().mockResolvedValue({
      id: 'created-verification-channel',
      delete: deleteChannel,
    });
    const guild = verificationGuild({ fetch: jest.fn(), create: createChannel });
    const manager = createManager();

    await expect(manager.setupVerificationChannel(guild, 'case-role-1')).resolves.toBeNull();

    expect(deleteChannel).toHaveBeenCalledWith(
      'Rolling back Drasil verification channel after setup persistence failed'
    );
    expect(configService.updateServerConfig).not.toHaveBeenCalled();
  });

  it('syncs an already resolved verification channel and checks the prior case role', async () => {
    const { configService } = getContext();

    const overwriteSet = jest.fn().mockResolvedValue(undefined);
    const existingChannel = {
      id: 'verification-channel-1',
      type: ChannelType.GuildText,
      permissionOverwrites: {
        set: overwriteSet,
      },
    };
    const createChannel = jest.fn();
    const fetchChannel = jest.fn().mockResolvedValue(existingChannel);
    configService.getServerConfig = jest.fn().mockResolvedValue({
      case_role_id: 'case-role-1',
      settings: {},
    } as any);
    const guild = verificationGuild({ fetch: fetchChannel, create: createChannel });

    const manager = createManager();

    const channelId = await manager.setupVerificationChannel(
      guild,
      'case-role-1',
      false,
      undefined,
      'verification-channel-1'
    );

    expect(channelId).toBe('verification-channel-1');
    expect(configService.getServerConfig).toHaveBeenCalledWith('guild-1');
    expect(fetchChannel).toHaveBeenCalledWith('verification-channel-1');
    expect(overwriteSet).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'case-role-1' })]),
      'Sync Drasil verification channel permissions'
    );
    expect(createChannel).not.toHaveBeenCalled();
    expect(configService.updateServerConfig).not.toHaveBeenCalled();
  });

  it('reuses a single existing verification channel when no channel is configured', async () => {
    const { configService } = getContext();

    const overwriteSet = jest.fn().mockResolvedValue(undefined);
    const existingChannel = {
      id: 'unrelated-verification-channel',
      name: 'verification',
      type: ChannelType.GuildText,
      permissionOverwrites: {
        set: overwriteSet,
      },
    };
    const createChannel = jest.fn();
    const fetchChannel = jest.fn();
    configService.getServerConfig = jest.fn().mockResolvedValue({
      verification_channel_id: null,
      settings: {},
    } as any);
    const guild = verificationGuild({
      fetch: fetchChannel,
      create: createChannel,
      cached: [existingChannel],
    });

    const manager = createManager();

    const channelId = await manager.setupVerificationChannel(guild, 'case-role-1');

    expect(channelId).toBe('unrelated-verification-channel');
    expect(fetchChannel).not.toHaveBeenCalled();
    expect(overwriteSet).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'case-role-1' })]),
      'Sync Drasil verification channel permissions'
    );
    expect(createChannel).not.toHaveBeenCalled();
  });

  it('blocks replacement when fetching the previous verification channel fails', async () => {
    const guild = {
      channels: { fetch: jest.fn().mockRejectedValue(new Error('Discord unavailable')) },
    } as unknown as Guild;
    const manager = createManager();

    await expect(
      manager.restoreVerificationChannelManagedPermissions(guild, {
        channel_id: 'old-channel',
        managed_overwrites: [],
      })
    ).resolves.toBe(false);
  });

  it.each(['create', 'missing', 'wrong_guild', 'wrong_type', 'reuse'] as const)(
    'does not escape bound verification %s through native config reads or fallback selection',
    async (mode) => {
      const { configService } = getContext();

      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      configService.getServerConfig = jest
        .fn()
        .mockRejectedValue(new Error('unguarded config read'));
      const create = jest.fn().mockResolvedValue({ id: 'created-channel', delete: jest.fn() });
      const selected =
        mode === 'missing'
          ? null
          : {
              id: 'approved',
              guildId: mode === 'wrong_guild' ? 'foreign' : 'guild-1',
              type: mode === 'wrong_type' ? ChannelType.GuildCategory : ChannelType.GuildText,
              permissionOverwrites: { cache: new Collection(), set: jest.fn() },
            };
      const guild = verificationGuild({
        fetch: jest.fn().mockResolvedValue(selected),
        create: create,
        cached: [{ id: 'unapproved-match', name: 'verification', type: ChannelType.GuildText }],
      });
      const manager = createManager();
      const choice =
        mode === 'create'
          ? { kind: 'create' as const }
          : { kind: 'reuse' as const, id: 'approved' };
      await expect(
        manager.setupVerificationChannel(
          guild,
          'case-role',
          false,
          undefined,
          undefined,
          undefined,
          undefined,
          { choice, previousSyncState: null }
        )
      ).resolves.toBe(mode === 'create' ? 'created-channel' : mode === 'reuse' ? 'approved' : null);
      expect(configService.getServerConfig).not.toHaveBeenCalled();
      expect(configService.updateServerSettings).not.toHaveBeenCalled();
      expect(configService.updateServerConfig).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(mode === 'create' ? 1 : 0);
    }
  );
});
