import { ChannelType, MessageFlags } from 'discord.js';
import { buildHandler, adminChannelPrivacyWarnings, adminGuild } from './commandHandlerTestHarness';
import { setupDiagnostics } from '../fakes/setupDiagnostics';
import {
  setupCommand,
  configuredVerification,
  expectConfiguredChannelSync,
  resourceHandler,
  adminTextChannel,
  configuredCaseRole,
  setupGuild,
  guildCreatingRole,
} from './setupCommandFixtures';

describe('CommandHandler setup commands (unit)', () => {
  it('handles /config setup with existing resources and paginates every warning', async () => {
    const privacyWarnings = adminChannelPrivacyWarnings(24);
    const validateSetupCandidate = jest.fn().mockResolvedValue(setupDiagnostics(privacyWarnings));
    const updateServerConfig = jest.fn().mockResolvedValue({});
    const setupVerificationChannel = jest.fn().mockResolvedValue('verification-channel-1');
    const { handler, configService, notificationManager, setupDiagnosticsService } = buildHandler({
      validateSetupCandidate,
      updateServerConfig,
      setupVerificationChannel,
    });
    const adminChannel = adminTextChannel();
    const verificationChannel = {
      id: 'verification-channel-1',
      type: ChannelType.GuildText,
    } as any;
    const caseRole = configuredCaseRole();
    const guild = setupGuild();
    const interaction = {
      ...setupCommand(guild, {
        adminChannel,
        caseRole,
        verificationChannel,
        getString: jest.fn((name: string) => (name === 'protection-mode' ? 'restrict' : null)),
      }),
      followUp: jest.fn().mockResolvedValue(undefined),
    } as any;

    await handler.handleSlashCommand(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(setupDiagnosticsService.validateSetupCandidate).toHaveBeenCalledWith(guild, {
      caseRoleId: 'role-1',
      willCreateCaseRole: false,
      adminChannelId: 'admin-channel-1',
      verificationChannelId: 'verification-channel-1',
      willCreateVerificationChannel: false,
      willSyncVerificationChannelPermissions: true,
      reportInstructionsChannelId: null,
    });
    expect(guild.roles.create).not.toHaveBeenCalled();
    expect(notificationManager.setupVerificationChannel).toHaveBeenCalledWith(
      guild,
      'role-1',
      false,
      expect.any(Function),
      'verification-channel-1'
    );
    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: 'role-1',
      adminChannelId: 'admin-channel-1',
      verificationChannelId: 'verification-channel-1',
      settingsPatch: {
        detection_response_mode: 'restrict',
        join_detection_response_mode: null,
        message_detection_response_mode: null,
      },
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Setup complete.'),
      allowedMentions: { parse: [] },
    });
    expect(interaction.followUp).toHaveBeenCalled();
    const responsePages = [
      interaction.editReply.mock.calls[0][0],
      ...interaction.followUp.mock.calls.map(([payload]: [Record<string, unknown>]) => payload),
    ];
    expect(responsePages.every((payload) => String(payload.content).length <= 1900)).toBe(true);
    const combinedContent = responsePages.map((payload) => payload.content).join('\n');
    for (let index = 0; index < privacyWarnings.length; index += 1) {
      expect(combinedContent).toContain(`<@&ordinary-role-${index}>`);
    }
  });

  it('validates /config setup against a configured verification channel when omitted', async () => {
    const { handler, setupDiagnosticsService, setupVerificationChannel } = configuredVerification();
    const adminChannel = adminTextChannel();
    const caseRole = configuredCaseRole();
    const guild = {
      ...setupGuild(),
      channels: {
        fetch: jest.fn().mockResolvedValue({
          id: 'configured-channel-1',
          type: ChannelType.GuildText,
        }),
      },
    } as any;
    const interaction = setupCommand(guild, { adminChannel, caseRole });

    await handler.handleSlashCommand(interaction);

    expect(setupDiagnosticsService.validateSetupCandidate).toHaveBeenCalledWith(guild, {
      caseRoleId: 'role-1',
      willCreateCaseRole: false,
      adminChannelId: 'admin-channel-1',
      verificationChannelId: 'configured-channel-1',
      willCreateVerificationChannel: false,
      willSyncVerificationChannelPermissions: true,
      reportInstructionsChannelId: null,
    });
    expectConfiguredChannelSync(setupVerificationChannel, guild, interaction);
  });

  it('handles /config setup by creating the default case role and verification channel', async () => {
    const setupVerificationChannel = jest.fn().mockResolvedValue('created-channel-1');
    const validateSetupCandidate = jest.fn().mockResolvedValue(setupDiagnostics());
    const updateServerConfig = jest.fn().mockResolvedValue({});
    const { handler, configService, notificationManager } = buildHandler({
      setupVerificationChannel,
      validateSetupCandidate,
      updateServerConfig,
    });
    const adminChannel = adminTextChannel();
    const createdRole = { id: 'created-role-1' } as any;
    const guild = guildCreatingRole(createdRole);
    const interaction = setupCommand(guild, { adminChannel, caseRole: null });

    await handler.handleSlashCommand(interaction);

    expect(guild.roles.create).toHaveBeenCalledWith({
      name: 'Drasil Case',
      permissions: [],
      reason: 'Drasil setup requested by Admin',
    });
    expect(notificationManager.setupVerificationChannel).toHaveBeenCalledWith(
      guild,
      'created-role-1',
      false,
      expect.any(Function)
    );
    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: 'created-role-1',
      adminChannelId: 'admin-channel-1',
      verificationChannelId: 'created-channel-1',
      settingsPatch: {
        detection_response_mode: 'notify_only',
        join_detection_response_mode: null,
        message_detection_response_mode: null,
      },
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Created case role: <@&created-role-1>'),
      allowedMentions: { parse: [] },
    });
    expect(interaction.editReply.mock.calls[0][0].content).toContain(
      'Created verification channel: <#created-channel-1>'
    );
  });

  it('reuses an existing default case role when no role is configured', async () => {
    const setupVerificationChannel = jest.fn().mockResolvedValue('created-channel-1');
    const validateSetupCandidate = jest.fn().mockResolvedValue(setupDiagnostics());
    const updateServerConfig = jest.fn().mockResolvedValue({});
    const getServerConfig = jest.fn().mockResolvedValue({
      case_role_id: 'missing-role-1',
      verification_channel_id: null,
      settings: {},
    });
    const { handler, configService, notificationManager, setupDiagnosticsService } = buildHandler({
      setupVerificationChannel,
      validateSetupCandidate,
      updateServerConfig,
      getServerConfig,
    });
    const adminChannel = adminTextChannel();
    const defaultRole = { id: 'default-role-1', name: 'Drasil Case' } as any;
    const guild = {
      ...adminGuild(),
      roles: {
        fetch: jest.fn().mockResolvedValue(null),
        cache: new Map([['default-role-1', defaultRole]]),
        create: jest.fn(),
      },
      channels: {
        cache: new Map(),
      },
    } as any;
    const interaction = setupCommand(guild, { adminChannel, caseRole: null });

    await handler.handleSlashCommand(interaction);

    expect(guild.roles.fetch).toHaveBeenCalledWith('missing-role-1');
    expect(guild.roles.create).not.toHaveBeenCalled();
    expect(setupDiagnosticsService.validateSetupCandidate).toHaveBeenCalledWith(guild, {
      caseRoleId: 'default-role-1',
      willCreateCaseRole: false,
      adminChannelId: 'admin-channel-1',
      verificationChannelId: null,
      willCreateVerificationChannel: true,
      reportInstructionsChannelId: null,
    });
    expect(notificationManager.setupVerificationChannel).toHaveBeenCalledWith(
      guild,
      'default-role-1',
      false,
      expect.any(Function)
    );
    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: 'default-role-1',
      adminChannelId: 'admin-channel-1',
      verificationChannelId: 'created-channel-1',
      settingsPatch: {
        detection_response_mode: 'notify_only',
        join_detection_response_mode: null,
        message_detection_response_mode: null,
      },
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Case role: <@&default-role-1>'),
      allowedMentions: { parse: [] },
    });
    expect(interaction.editReply.mock.calls[0][0].content).not.toContain('Created case role');
  });

  it('honors case-role-name over a differently named configured role', async () => {
    const setupVerificationChannel = jest.fn().mockResolvedValue('created-channel-1');
    const validateSetupCandidate = jest.fn().mockResolvedValue(setupDiagnostics());
    const updateServerConfig = jest.fn().mockResolvedValue({});
    const getServerConfig = jest.fn().mockResolvedValue({
      case_role_id: 'old-role-1',
      verification_channel_id: null,
      settings: {},
    });
    const { handler, configService, setupDiagnosticsService } = buildHandler({
      setupVerificationChannel,
      validateSetupCandidate,
      updateServerConfig,
      getServerConfig,
    });
    const adminChannel = adminTextChannel();
    const configuredRole = { id: 'old-role-1', name: 'Old Case' } as any;
    const namedRole = { id: 'named-role-1', name: 'New Case' } as any;
    const guild = {
      ...adminGuild(),
      roles: {
        fetch: jest.fn().mockResolvedValue(configuredRole),
        cache: new Map([
          ['old-role-1', configuredRole],
          ['named-role-1', namedRole],
        ]),
        create: jest.fn(),
      },
      channels: {
        cache: new Map(),
      },
    } as any;
    const interaction = setupCommand(guild, {
      adminChannel,
      caseRole: null,
      getString: jest.fn((name: string) => (name === 'case-role-name' ? 'New Case' : null)),
    });

    await handler.handleSlashCommand(interaction);

    expect(guild.roles.fetch).toHaveBeenCalledWith('old-role-1');
    expect(guild.roles.create).not.toHaveBeenCalled();
    expect(setupDiagnosticsService.validateSetupCandidate).toHaveBeenCalledWith(guild, {
      caseRoleId: 'named-role-1',
      willCreateCaseRole: false,
      adminChannelId: 'admin-channel-1',
      verificationChannelId: null,
      willCreateVerificationChannel: true,
      reportInstructionsChannelId: null,
    });
    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: 'named-role-1',
      adminChannelId: 'admin-channel-1',
      verificationChannelId: 'created-channel-1',
      settingsPatch: {
        detection_response_mode: 'notify_only',
        join_detection_response_mode: null,
        message_detection_response_mode: null,
      },
    });
    expect(interaction.editReply.mock.calls[0][0].content).toContain('Case role: <@&named-role-1>');
    expect(interaction.editReply.mock.calls[0][0].content).not.toContain('<@&old-role-1>');
  });

  it('blocks /config setup when multiple verification channels are ambiguous', async () => {
    const validateSetupCandidate = jest.fn().mockResolvedValue(setupDiagnostics());
    const { handler, configService, notificationManager } = resourceHandler(validateSetupCandidate);
    const adminChannel = adminTextChannel();
    const caseRole = configuredCaseRole();
    const guild = {
      ...setupGuild(),
      channels: {
        fetch: jest.fn().mockResolvedValue(null),
        cache: new Map([
          [
            'verification-channel-1',
            { id: 'verification-channel-1', name: 'verification', type: ChannelType.GuildText },
          ],
          [
            'verification-channel-2',
            { id: 'verification-channel-2', name: 'verification', type: ChannelType.GuildText },
          ],
        ]),
      },
    } as any;
    const interaction = setupCommand(guild, { adminChannel, caseRole });

    await handler.handleSlashCommand(interaction);

    expect(configService.updateSetupConfiguration).not.toHaveBeenCalled();
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
    expect(validateSetupCandidate).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Multiple #verification channels already exist'),
      allowedMentions: { parse: [] },
    });
  });

  it('keeps /config setup saved when optional report instructions fail', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const validateSetupCandidate = jest.fn().mockResolvedValue(setupDiagnostics());
    const updateServerConfig = jest.fn().mockResolvedValue({});
    const updateServerSettings = jest.fn().mockResolvedValue({});
    const getServerConfig = jest.fn().mockResolvedValue({ settings: {} });
    const setupVerificationChannel = jest.fn().mockResolvedValue('verification-channel-1');
    const { handler, configService } = buildHandler({
      validateSetupCandidate,
      updateServerConfig,
      updateServerSettings,
      getServerConfig,
      setupVerificationChannel,
    });
    const adminChannel = adminTextChannel();
    const verificationChannel = {
      id: 'verification-channel-1',
      type: ChannelType.GuildText,
    } as any;
    const reportChannel = {
      id: 'report-channel-1',
      type: ChannelType.GuildText,
      send: jest.fn().mockRejectedValue(new Error('missing embed links')),
    } as any;
    const caseRole = configuredCaseRole();
    const guild = setupGuild();
    const interaction = setupCommand(guild, {
      adminChannel,
      caseRole,
      verificationChannel,
      reportChannel,
    });

    await handler.handleSlashCommand(interaction);

    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      caseRoleId: 'role-1',
      adminChannelId: 'admin-channel-1',
      verificationChannelId: 'verification-channel-1',
      settingsPatch: {
        detection_response_mode: 'notify_only',
        join_detection_response_mode: null,
        message_detection_response_mode: null,
      },
    });
    expect(reportChannel.send).toHaveBeenCalledTimes(1);
    expect(configService.updateServerSettings).toHaveBeenCalledTimes(1);
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      report_instructions_pending_publication: {
        channel_id: 'report-channel-1',
        after_message_id: null,
      },
    });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining(
        'Core setup was saved, but report instructions were not updated'
      ),
      allowedMentions: { parse: [] },
    });
    consoleError.mockRestore();
  });
});
