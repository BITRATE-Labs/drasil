import { MessageFlags } from 'discord.js';
import { buildHandler, adminGuild } from './commandHandlerTestHarness';
import { setupDiagnostics } from '../fakes/setupDiagnostics';
import {
  setupCommand,
  createdVerificationChannel,
  channelCache,
  mockChannelCreation,
  resourceHandler,
  adminTextChannel,
  configuredCaseRole,
  setupGuild,
  guildCreatingRole,
  handlerWithFailedFinalCheck,
} from './setupCommandFixtures';

function deletableCaseRole() {
  return {
    id: 'created-role-1',
    delete: jest.fn().mockResolvedValue(undefined),
  } as any;
}

function guildWithCreatedChannel(
  createdChannel: ReturnType<typeof createdVerificationChannel>,
  createdRole: unknown
) {
  return {
    ...adminGuild(),
    roles: {
      create: jest.fn().mockResolvedValue(createdRole),
    },
    channels: channelCache(createdChannel),
  } as any;
}

function setupPreflight(validateSetupCandidate: jest.Mock) {
  const { handler, configService, notificationManager } = resourceHandler(validateSetupCandidate);
  const adminChannel = adminTextChannel();
  const caseRole = configuredCaseRole();
  const guild = setupGuild();
  const interaction = setupCommand(guild, { adminChannel, caseRole });
  return { handler, configService, notificationManager, guild, interaction };
}

describe('CommandHandler setup commands (unit)', () => {
  it('rolls back a created case role when verification channel setup fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const setupVerificationChannel = jest.fn().mockResolvedValue(null);
    const validateSetupCandidate = jest.fn().mockResolvedValue(setupDiagnostics());
    const updateServerConfig = jest.fn().mockResolvedValue({});
    const { handler, configService } = buildHandler({
      setupVerificationChannel,
      validateSetupCandidate,
      updateServerConfig,
    });
    const adminChannel = adminTextChannel();
    const createdRole = deletableCaseRole();
    const guild = guildCreatingRole(createdRole);
    const interaction = setupCommand(guild, { adminChannel, caseRole: null });

    await handler.handleSlashCommand(interaction);

    expect(configService.updateSetupConfiguration).not.toHaveBeenCalled();
    expect(createdRole.delete).toHaveBeenCalledWith(
      'Rolling back Drasil setup after verification channel setup failed'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('newly created case role was removed'),
      allowedMentions: { parse: [] },
    });
    consoleError.mockRestore();
  });

  it('rolls back created setup artifacts when config saving fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const createdChannel = createdVerificationChannel();
    const setupVerificationChannel = mockChannelCreation();
    const validateSetupCandidate = jest.fn().mockResolvedValue(setupDiagnostics());
    const updateServerConfig = jest.fn().mockRejectedValue(new Error('database unavailable'));
    const { handler, configService } = buildHandler({
      setupVerificationChannel,
      validateSetupCandidate,
      updateServerConfig,
    });
    const adminChannel = adminTextChannel();
    const createdRole = deletableCaseRole();
    const guild = guildWithCreatedChannel(createdChannel, createdRole);
    const interaction = setupCommand(guild, { adminChannel, caseRole: null });

    await handler.handleSlashCommand(interaction);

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
    expect(createdChannel.delete).toHaveBeenCalledWith(
      'Rolling back Drasil setup after config save failed'
    );
    expect(createdRole.delete).toHaveBeenCalledWith(
      'Rolling back Drasil setup after config save failed'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Configuration could not be saved.'),
      allowedMentions: { parse: [] },
    });
    expect(interaction.editReply.mock.calls[0][0].content).toContain(
      'newly created verification channel was removed'
    );
    expect(interaction.editReply.mock.calls[0][0].content).toContain(
      'newly created case role was removed'
    );
    consoleError.mockRestore();
  });

  it('rolls back created setup artifacts when final /config setup diagnostics fail', async () => {
    const { handler, configService } = handlerWithFailedFinalCheck();
    const adminChannel = adminTextChannel();
    const createdRole = deletableCaseRole();
    const createdChannel = createdVerificationChannel();
    const guild = guildWithCreatedChannel(createdChannel, createdRole);
    const interaction = setupCommand(guild, { adminChannel, caseRole: null });

    await handler.handleSlashCommand(interaction);

    expect(configService.updateSetupConfiguration).not.toHaveBeenCalled();
    expect(createdChannel.delete).toHaveBeenCalledWith(
      'Rolling back Drasil setup after final validation failed'
    );
    expect(createdRole.delete).toHaveBeenCalledWith(
      'Rolling back Drasil setup after final validation failed'
    );
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Setup not saved.'),
      allowedMentions: { parse: [] },
    });
    expect(interaction.editReply.mock.calls[0][0].content).toContain('Final validation failed.');
    expect(interaction.editReply.mock.calls[0][0].content).toContain(
      'The newly created verification channel was removed.'
    );
    expect(interaction.editReply.mock.calls[0][0].content).toContain(
      'The newly created case role was removed.'
    );
  });

  it('blocks /config setup when candidate diagnostics have hard errors', async () => {
    const validateSetupCandidate = jest.fn().mockResolvedValue(
      setupDiagnostics([
        {
          severity: 'error',
          code: 'admin-channel-send',
          message:
            'Drasil is missing Send Messages in Admin notification channel <#admin-channel-1>.',
        },
      ])
    );
    const { handler, configService, notificationManager, guild, interaction } =
      setupPreflight(validateSetupCandidate);

    await handler.handleSlashCommand(interaction);

    expect(guild.roles.create).not.toHaveBeenCalled();
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
    expect(configService.updateSetupConfiguration).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Setup not saved.'),
      allowedMentions: { parse: [] },
    });
  });

  it('reports /config setup preflight failures after deferring', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const validateSetupCandidate = jest
      .fn()
      .mockRejectedValue(new Error('diagnostics unavailable'));
    const { handler, configService, notificationManager, guild, interaction } =
      setupPreflight(validateSetupCandidate);

    await handler.handleSlashCommand(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(guild.roles.create).not.toHaveBeenCalled();
    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
    expect(configService.updateSetupConfiguration).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'Failed to complete setup. Please check permissions and try again.',
      allowedMentions: { parse: [] },
    });
    consoleError.mockRestore();
  });
});
