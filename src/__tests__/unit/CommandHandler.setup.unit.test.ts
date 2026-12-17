import { ChannelType, MessageFlags } from 'discord.js';
import { buildHandler, commandReplies } from './commandHandlerTestHarness';
import { setupDiagnostics } from '../fakes/setupDiagnostics';
import {
  verificationOptions,
  verificationCommand,
  createdVerificationChannel,
  channelCache,
  configuredVerification,
  expectConfiguredChannelSync,
  mockChannelCreation,
  handlerWithFailedFinalCheck,
} from './setupCommandFixtures';

describe('CommandHandler setup commands (unit)', () => {
  it('configures verification from typed command options for admins', async () => {
    const updateServerConfig = jest.fn().mockResolvedValue({});
    const { handler, configService, notificationManager } = buildHandler({ updateServerConfig });

    const guild = {
      id: 'guild-1',
    } as any;

    const interaction = verificationCommand(guild, verificationOptions('role-1', 'channel-2'));

    await handler.handleSlashCommand(interaction);

    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: 'role-1',
      adminChannelId: 'channel-1',
      verificationChannelId: 'channel-2',
      settingsPatch: {
        detection_response_mode: 'notify_only',
        join_detection_response_mode: null,
        message_detection_response_mode: null,
      },
    });
    expect(notificationManager.setupVerificationChannel).toHaveBeenCalledWith(
      guild,
      'role-1',
      false,
      expect.any(Function),
      'channel-2'
    );
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect((interaction.deferReply as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      updateServerConfig.mock.invocationCallOrder[0]
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Setup complete.\nCase role: <@&role-1>\nAdmin channel: <#channel-1>\nSynced verification channel permissions: <#channel-2>',
      allowedMentions: { parse: [] },
    });
  });

  it('auto-creates verification channel when setupverification omits it', async () => {
    const setupVerificationChannel = jest.fn().mockResolvedValue('created-channel-1');
    const { handler, configService } = buildHandler({ setupVerificationChannel });

    const guild = {
      id: 'guild-1',
    } as any;

    const interaction = verificationCommand(guild, verificationOptions('role-1'));

    await handler.handleSlashCommand(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect((interaction.deferReply as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      setupVerificationChannel.mock.invocationCallOrder[0]
    );
    expect(setupVerificationChannel).toHaveBeenCalledWith(
      guild,
      'role-1',
      false,
      expect.any(Function)
    );
    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: 'role-1',
      adminChannelId: 'channel-1',
      verificationChannelId: 'created-channel-1',
      settingsPatch: {
        detection_response_mode: 'notify_only',
        join_detection_response_mode: null,
        message_detection_response_mode: null,
      },
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Setup complete.\nCase role: <@&role-1>\nAdmin channel: <#channel-1>\nCreated verification channel: <#created-channel-1>',
      allowedMentions: { parse: [] },
    });
  });

  it('validates setupverification against a configured verification channel when omitted', async () => {
    const { handler, setupDiagnosticsService, setupVerificationChannel } = configuredVerification();
    const guild = {
      id: 'guild-1',
      channels: {
        fetch: jest.fn().mockResolvedValue({
          id: 'configured-channel-1',
          type: ChannelType.GuildText,
        }),
      },
    } as any;
    const interaction = verificationCommand(guild, verificationOptions('role-1'));

    await handler.handleSlashCommand(interaction);

    expect(setupDiagnosticsService.validateSetupCandidate).toHaveBeenCalledWith(guild, {
      caseRoleId: 'role-1',
      willCreateCaseRole: false,
      adminChannelId: 'channel-1',
      verificationChannelId: 'configured-channel-1',
      willCreateVerificationChannel: false,
      willSyncVerificationChannelPermissions: true,
      reportInstructionsChannelId: null,
    });
    expectConfiguredChannelSync(setupVerificationChannel, guild, interaction);
  });

  it('blocks setupverification when setup diagnostics are unavailable', async () => {
    const { handler, configService, notificationManager } = buildHandler({
      setupDiagnosticsService: null,
    });
    const guild = {
      id: 'guild-1',
    } as any;
    const interaction = verificationCommand(guild, verificationOptions('role-1'));

    await handler.handleSlashCommand(interaction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Setup diagnostics are not available in this runtime.',
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
    expect(configService.updateSetupConfiguration).not.toHaveBeenCalled();
  });

  it('blocks setupverification when the case role is an operational trigger role', async () => {
    const { handler, configService, notificationManager } = buildHandler({
      getServerConfig: jest.fn().mockResolvedValue({
        settings: {
          role_gate_enabled: true,
          honeypot_role_id: '111111111111111111',
        },
      }),
    });
    const guild = { id: 'guild-1' } as any;
    const interaction = verificationCommand(guild, verificationOptions('111111111111111111'));

    await handler.handleSlashCommand(interaction);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Setup not saved. The case role must be separate from the configured honeypot trigger role.',
    });
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
    expect(configService.updateSetupConfiguration).not.toHaveBeenCalled();
  });

  it('rolls back a created setupverification channel when config saving fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const createdChannel = createdVerificationChannel();
    const setupVerificationChannel = mockChannelCreation();
    const updateServerConfig = jest.fn().mockRejectedValue(new Error('database unavailable'));
    const { handler, configService } = buildHandler({
      setupVerificationChannel,
      updateServerConfig,
    });
    const guild = {
      id: 'guild-1',
      channels: channelCache(createdChannel),
    } as any;
    const interaction: any = {
      commandName: 'setupverification',
      user: { id: 'admin-1', username: 'Admin' },
      guild,
      memberPermissions: {
        has: jest.fn().mockReturnValue(true),
      },
      options: verificationOptions('role-1'),
      reply: jest.fn().mockResolvedValue(undefined),
      deferReply: jest.fn().mockImplementation(async () => {
        interaction.deferred = true;
      }),
      editReply: jest.fn().mockResolvedValue(undefined),
      replied: false,
      deferred: false,
    };

    await handler.handleSlashCommand(interaction);

    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: 'role-1',
      adminChannelId: 'channel-1',
      verificationChannelId: 'created-channel-1',
      settingsPatch: {
        detection_response_mode: 'notify_only',
        join_detection_response_mode: null,
        message_detection_response_mode: null,
      },
    });
    expect(createdChannel.delete).toHaveBeenCalledWith(
      'Rolling back Drasil setup after config save failed'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('newly created verification channel was removed'),
    });
    consoleError.mockRestore();
  });

  it('falls back to member fetch when setupverification memberPermissions is null', async () => {
    const permissionsIn = jest.fn().mockReturnValue({
      has: jest.fn().mockReturnValue(true),
    });
    const guild = {
      id: 'guild-1',
      members: {
        fetch: jest.fn().mockResolvedValue({
          permissionsIn,
          permissions: {
            has: jest.fn().mockReturnValue(true),
          },
        }),
      },
    } as any;

    const { handler } = buildHandler();
    const interaction = {
      commandName: 'setupverification',
      guild,
      channelId: 'channel-1',
      user: { id: 'admin-1', username: 'Admin' },
      memberPermissions: null,
      options: verificationOptions('role-1', 'channel-2'),
      ...commandReplies(),
    } as any;

    await handler.handleSlashCommand(interaction);

    expect(guild.members.fetch).toHaveBeenCalledWith('admin-1');
    expect(permissionsIn).toHaveBeenCalledWith('channel-1');
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        'Setup complete.\nCase role: <@&role-1>\nAdmin channel: <#channel-1>\nSynced verification channel permissions: <#channel-2>',
      allowedMentions: { parse: [] },
    });
  });

  it('blocks setupverification when candidate diagnostics have hard errors', async () => {
    const validateSetupCandidate = jest.fn().mockResolvedValue(
      setupDiagnostics([
        {
          severity: 'error',
          code: 'case-role-hierarchy',
          message: "Drasil's highest role must be above case role <@&role-1>.",
        },
      ])
    );
    const updateServerConfig = jest.fn().mockResolvedValue({});
    const { handler, configService, notificationManager } = buildHandler({
      validateSetupCandidate,
      updateServerConfig,
    });
    const guild = {
      id: 'guild-1',
    } as any;
    const interaction = verificationCommand(guild, verificationOptions('role-1', 'channel-2'));

    await handler.handleSlashCommand(interaction);

    expect(configService.updateSetupConfiguration).not.toHaveBeenCalled();
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Setup not saved.'),
      allowedMentions: { parse: [] },
    });
  });

  it('surfaces rollback details when final setupverification diagnostics fail', async () => {
    const { handler, configService } = handlerWithFailedFinalCheck();
    const createdChannel = createdVerificationChannel();
    const guild = {
      id: 'guild-1',
      channels: channelCache(createdChannel),
    } as any;
    const interaction = verificationCommand(guild, verificationOptions('role-1'));

    await handler.handleSlashCommand(interaction);

    expect(configService.updateSetupConfiguration).not.toHaveBeenCalled();
    expect(createdChannel.delete).toHaveBeenCalledWith(
      'Rolling back Drasil setup after final validation failed'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Setup not saved.'),
      allowedMentions: { parse: [] },
    });
    expect(interaction.editReply.mock.calls[0][0].content).toContain(
      'Final validation failed. The newly created verification channel was removed.'
    );
  });
});
