import { ChannelType } from 'discord.js';

import { commandReplies, adminGuild, buildHandler } from './commandHandlerTestHarness';
import { setupDiagnostics } from '../fakes/setupDiagnostics';

export function setupCommand(
  guild: unknown,
  input: {
    adminChannel: unknown;
    caseRole: unknown;
    verificationChannel?: unknown;
    reportChannel?: unknown;
    getString?: jest.Mock;
  }
) {
  return {
    commandName: 'config',
    user: { id: 'admin-1', username: 'Admin', tag: 'Admin#0001' },
    guild,
    options: {
      getSubcommandGroup: jest.fn().mockReturnValue(null),
      getSubcommand: jest.fn().mockReturnValue('setup'),
      getChannel: jest.fn((name: string) => {
        if (name === 'admin-channel') return input.adminChannel;
        if (name === 'verification-channel') return input.verificationChannel ?? null;
        if (name === 'report-channel') return input.reportChannel ?? null;
        return null;
      }),
      getRole: jest.fn().mockReturnValue(input.caseRole),
      getString: input.getString ?? jest.fn().mockReturnValue(null),
    },
    ...commandReplies(),
  } as any;
}

export function validateCommand(guild: unknown) {
  return {
    commandName: 'config',
    user: { id: 'admin-1' },
    guild,
    options: {
      getSubcommandGroup: jest.fn().mockReturnValue(null),
      getSubcommand: jest.fn().mockReturnValue('validate'),
    },
    ...commandReplies(),
  } as any;
}

export function verificationOptions(caseRoleId: string, verificationChannelId?: string) {
  return {
    getRole: jest.fn().mockReturnValue({ id: caseRoleId }),
    getChannel: jest.fn((name: string) => {
      if (name === 'admin-channel') return { id: 'channel-1', type: ChannelType.GuildText };
      if (name === 'verification-channel' && verificationChannelId)
        return { id: verificationChannelId, type: ChannelType.GuildText };
      return null;
    }),
  };
}

export function verificationCommand(
  guild: unknown,
  options: ReturnType<typeof verificationOptions>
) {
  return {
    commandName: 'setupverification',
    user: { id: 'admin-1', username: 'Admin' },
    guild,
    memberPermissions: { has: jest.fn().mockReturnValue(true) },
    options,
    ...commandReplies(),
  } as any;
}

export function createdVerificationChannel() {
  return {
    id: 'created-channel-1',
    type: ChannelType.GuildText,
    delete: jest.fn().mockResolvedValue(undefined),
  } as any;
}

export function channelCache(createdChannel: unknown) {
  return { cache: { get: jest.fn().mockReturnValue(createdChannel) }, fetch: jest.fn() };
}

export function configuredVerification() {
  const setupVerificationChannel = jest.fn().mockResolvedValue('configured-channel-1');
  const validateSetupCandidate = jest.fn().mockResolvedValue(setupDiagnostics());
  const getServerConfig = jest
    .fn()
    .mockResolvedValue({ verification_channel_id: 'configured-channel-1', settings: {} });
  const { handler, setupDiagnosticsService } = buildHandler({
    setupVerificationChannel,
    validateSetupCandidate,
    getServerConfig,
  });
  return { handler, setupDiagnosticsService, setupVerificationChannel };
}

export function expectedSetupWrite(
  resources: { caseRoleId: string; adminChannelId: string; verificationChannelId: string },
  mode: 'notify_only' | 'restrict'
) {
  return {
    ...resources,
    settingsPatch: {
      detection_response_mode: mode,
      join_detection_response_mode: null,
      message_detection_response_mode: null,
    },
  };
}

export function expectedChannelSync(adminChannelId: string, verificationChannelId: string) {
  return {
    caseRoleId: 'role-1',
    willCreateCaseRole: false,
    adminChannelId,
    verificationChannelId,
    willCreateVerificationChannel: false,
    willSyncVerificationChannelPermissions: true,
    reportInstructionsChannelId: null,
  };
}

export function expectConfiguredChannelSync(
  setupVerificationChannel: jest.Mock,
  guild: unknown,
  interaction: ReturnType<typeof setupCommand>
) {
  expect(setupVerificationChannel).toHaveBeenCalledWith(
    guild,
    'role-1',
    false,
    expect.any(Function),
    'configured-channel-1'
  );
  expect(interaction.editReply.mock.calls[0][0].content).toContain(
    'Synced verification channel permissions: <#configured-channel-1>'
  );
}

export function mockChannelCreation() {
  return jest.fn().mockImplementation(async (_guild, _roleId, _persistConfig, onChannelCreated) => {
    onChannelCreated?.('created-channel-1');
    return 'created-channel-1';
  });
}

function failFinalVerificationCheck() {
  return jest
    .fn()
    .mockResolvedValueOnce(setupDiagnostics())
    .mockResolvedValueOnce(
      setupDiagnostics([
        {
          severity: 'error',
          code: 'verification-channel-send',
          message: 'Drasil is missing Send Messages in verification channel <#created-channel-1>.',
        },
      ])
    );
}

export function resourceHandler(validateSetupCandidate: jest.Mock) {
  const updateServerConfig = jest.fn().mockResolvedValue({});
  return buildHandler({ validateSetupCandidate, updateServerConfig });
}

export function adminTextChannel() {
  return { id: 'admin-channel-1', type: ChannelType.GuildText } as any;
}

export function configuredCaseRole() {
  return { id: 'role-1' } as any;
}

export function setupGuild() {
  return {
    ...adminGuild(),
    roles: {
      create: jest.fn(),
    },
  } as any;
}

export function guildCreatingRole(createdRole: unknown) {
  return {
    ...adminGuild(),
    roles: {
      create: jest.fn().mockResolvedValue(createdRole),
    },
  } as any;
}

export function handlerWithFailedFinalCheck() {
  const setupVerificationChannel = mockChannelCreation();
  const validateSetupCandidate = failFinalVerificationCheck();
  const updateServerConfig = jest.fn().mockResolvedValue({});
  const { handler, configService } = buildHandler({
    setupVerificationChannel,
    validateSetupCandidate,
    updateServerConfig,
  });
  return { handler, configService };
}
