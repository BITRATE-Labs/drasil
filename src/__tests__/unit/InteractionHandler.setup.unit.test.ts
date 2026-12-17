import { ChannelType, MessageFlags, ModalSubmitInteraction, User } from 'discord.js';
import {
  SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID,
  SETUP_VERIFICATION_CHANNEL_FIELD_ID,
  SETUP_VERIFICATION_MODAL_ID,
  SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID,
} from '../../constants/setupVerificationWizard';
import {
  buildNoIssueSetupDiagnosticsService,
  buildSetupInteraction,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';

function setupWithRoleAndAdminChannel() {
  return buildSetupInteraction(
    jest.fn((id: string) => {
      if (id === SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID) {
        return '123456789012345678';
      }
      if (id === SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID) {
        return '123456789012345679';
      }
      return '';
    })
  );
}

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler } = setupInteractions();

  function mockSetupGuild(channelFetch: jest.Mock) {
    const { client } = getContext();
    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest
          .fn()
          .mockResolvedValue({ permissions: { has: jest.fn().mockReturnValue(true) } }),
      },
      roles: { fetch: jest.fn().mockResolvedValue({ id: '123456789012345678' }) },
      channels: { fetch: channelFetch },
    });
  }

  it('handles setup verification modal and updates config', async () => {
    const { configService, notificationManager } = getContext();

    const channelFetch = jest.fn().mockImplementation(async (id: string) => {
      if (id === '123456789012345679' || id === '123456789012345680') {
        return { id, type: 0 };
      }
      return null;
    });

    mockSetupGuild(channelFetch);

    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });

    const interaction = buildSetupInteraction(
      jest.fn((id: string) => {
        if (id === SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID) {
          return '123456789012345678';
        }
        if (id === SETUP_VERIFICATION_ADMIN_CHANNEL_FIELD_ID) {
          return '123456789012345679';
        }
        if (id === SETUP_VERIFICATION_CHANNEL_FIELD_ID) {
          return '123456789012345680';
        }
        return '';
      })
    );

    await handler.handleModalSubmit(interaction);

    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: '123456789012345678',
      adminChannelId: '123456789012345679',
      verificationChannelId: '123456789012345680',
      settingsPatch: {},
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Setup complete.\nCase role: <@&123456789012345678>\nAdmin channel: <#123456789012345679>\nVerification channel: <#123456789012345680>',
      allowedMentions: { parse: [] },
    });
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
  });

  it('auto-creates verification channel when field is blank', async () => {
    const { notificationManager, configService } = getContext();

    (notificationManager.setupVerificationChannel as jest.Mock).mockImplementation(
      async (_guild, _roleId, _persist, onChannelCreated) => {
        onChannelCreated?.('123456789012345681');
        return '123456789012345681';
      }
    );

    mockSetupGuild(
      jest.fn().mockResolvedValue({ id: '123456789012345679', type: ChannelType.GuildText })
    );

    const handler = createHandler({
      setupDiagnosticsService: buildNoIssueSetupDiagnosticsService(),
    });

    const interaction = setupWithRoleAndAdminChannel();

    await handler.handleModalSubmit(interaction);

    expect(notificationManager.setupVerificationChannel).toHaveBeenCalledWith(
      expect.anything(),
      '123456789012345678',
      false,
      expect.any(Function)
    );
    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: '123456789012345678',
      adminChannelId: '123456789012345679',
      verificationChannelId: '123456789012345681',
      settingsPatch: {},
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Setup complete.\nCase role: <@&123456789012345678>\nAdmin channel: <#123456789012345679>\nCreated verification channel: <#123456789012345681>',
      allowedMentions: { parse: [] },
    });
  });

  it.each([
    {
      name: 'rejects setup verification modal when diagnostics are unavailable',
      admin: true,
      expected: 'Setup diagnostics are not available in this runtime.',
    },
    {
      name: 'rejects setup verification modal when submitter is not admin',
      admin: false,
      expected: 'You need administrator permissions to complete setup.',
    },
  ] as const)('$name', async ({ admin, expected }) => {
    const { client, configService, notificationManager } = getContext();

    (client.guilds.fetch as jest.Mock).mockResolvedValue({
      members: {
        fetch: jest.fn().mockResolvedValue({
          permissions: {
            has: jest.fn().mockReturnValue(admin),
          },
        }),
      },
    });

    const handler = createHandler();

    const interaction = setupWithRoleAndAdminChannel();

    await handler.handleModalSubmit(interaction);

    expect(configService.updateServerConfig).not.toHaveBeenCalled();
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expected,
    });
  });

  it('rolls back an auto-created verification channel when final setup diagnostics fail', async () => {
    const { notificationManager, configService } = getContext();

    const createdChannel = {
      id: '123456789012345681',
      type: ChannelType.GuildText,
      delete: jest.fn().mockResolvedValue(undefined),
    };
    (notificationManager.setupVerificationChannel as jest.Mock).mockImplementation(
      async (_guild, _roleId, _persist, onChannelCreated) => {
        onChannelCreated?.('123456789012345681');
        return '123456789012345681';
      }
    );
    const setupDiagnosticsService = {
      validateSetupCandidate: jest
        .fn()
        .mockResolvedValueOnce({
          guildId: 'guild-1',
          checkedAt: new Date('2026-01-01T00:00:00.000Z'),
          issues: [],
          errorCount: 0,
          warningCount: 0,
        })
        .mockResolvedValueOnce({
          guildId: 'guild-1',
          checkedAt: new Date('2026-01-01T00:00:00.000Z'),
          issues: [
            {
              severity: 'error',
              code: 'verification-channel-send',
              message: 'Drasil is missing Send Messages in the verification channel.',
            },
          ],
          errorCount: 1,
          warningCount: 0,
        }),
    } as any;

    mockSetupGuild(
      jest.fn((id: string) => {
        if (id === '123456789012345679') {
          return Promise.resolve({ id, type: ChannelType.GuildText });
        }
        if (id === '123456789012345681') {
          return Promise.resolve(createdChannel);
        }
        return Promise.resolve(null);
      })
    );

    const handler = createHandler({ setupDiagnosticsService });
    const interaction = setupWithRoleAndAdminChannel();

    await handler.handleModalSubmit(interaction);

    expect(configService.updateServerConfig).not.toHaveBeenCalled();
    expect(createdChannel.delete).toHaveBeenCalledWith(
      'Rolling back Drasil setup after final validation failed'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining(
        'Created verification channel <#123456789012345681> was removed.'
      ),
      allowedMentions: { parse: [] },
    });
  });

  it('rejects setup verification modal when role is invalid', async () => {
    const { configService } = getContext();

    const handler = createHandler();

    const interaction = {
      customId: SETUP_VERIFICATION_MODAL_ID,
      guildId: 'guild-1',
      user: { id: 'admin-1' } as User,
      fields: {
        getTextInputValue: jest.fn((id: string) => {
          if (id === SETUP_VERIFICATION_RESTRICTED_ROLE_FIELD_ID) {
            return 'not-a-role';
          }
          return '123456789012345678';
        }),
      },
      reply: jest.fn().mockResolvedValue(undefined),
    } as unknown as ModalSubmitInteraction;

    await handler.handleModalSubmit(interaction);

    expect(configService.updateServerConfig).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Please provide a valid case role ID or role mention (for example `<@&123...>`).',
      flags: MessageFlags.Ephemeral,
    });
  });
});
