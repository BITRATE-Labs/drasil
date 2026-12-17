import { globalConfig } from '../../config/GlobalConfig';
import { runSerializedGuildSetup } from '../../services/SetupProvisioningService';
import {
  buildWritableConfigService,
  buildHandler,
  installedGuild,
  guildWithoutInstallerLookup,
} from './eventHandlerTestHarness';

function guildWithOwnerFallback(ownerUser: unknown) {
  return {
    id: 'guild-1',
    name: 'Test Guild',
    fetchAuditLogs: jest.fn().mockRejectedValue(new Error('missing permission')),
    fetchOwner: jest.fn().mockResolvedValue({ user: ownerUser }),
  } as any;
}

function unconfiguredServer() {
  return buildWritableConfigService({
    guild_id: 'guild-1',
    case_role_id: null,
    admin_channel_id: null,
    verification_channel_id: null,
    settings: {},
  });
}

function guildInstaller() {
  return {
    id: 'installer-1',
    bot: false,
    send: jest.fn().mockResolvedValue(undefined),
  };
}

function guildWithInstallationAudit(installer: ReturnType<typeof guildInstaller>) {
  const auditEntries = [
    {
      target: { id: 'bot-1' },
      executor: installer,
    },
  ];
  const guild = {
    id: 'guild-1',
    name: 'Test Guild',
    fetchAuditLogs: jest.fn().mockResolvedValue({
      entries: {
        find: jest.fn((predicate: NonNullable<Parameters<typeof auditEntries.find>[0]>) =>
          auditEntries.find(predicate)
        ),
      },
    }),
    fetchOwner: jest.fn(),
  } as any;
  return guild;
}

async function installWithOwnerFallback(ownerUser: Parameters<typeof guildWithOwnerFallback>[0]) {
  const configService = unconfiguredServer();
  const handler = buildHandler({ configService });
  const guild = guildWithOwnerFallback(ownerUser);
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await (handler as any).handleGuildCreate(guild);
  } finally {
    warnSpy.mockRestore();
  }
  return configService;
}

describe('EventHandler (unit)', () => {
  it('sends a setup nudge to the audit-log installer on guild create', async () => {
    const installer = guildInstaller();
    const configService = buildWritableConfigService({
      guild_id: 'guild-1',
      case_role_id: null,
      admin_channel_id: 'admin-channel-1',
      verification_channel_id: null,
      settings: {},
    });
    const notificationManager = {
      upsertObservedDetectionNotification: jest.fn(),
      setupVerificationChannel: jest.fn(),
    };
    const handler = buildHandler({ configService, notificationManager });
    const guild = guildWithInstallationAudit(installer);

    const originalPublicUrl = process.env.DRASIL_WEB_PUBLIC_URL;
    process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasil.example';
    try {
      await (handler as any).handleGuildCreate(guild);
    } finally {
      if (originalPublicUrl === undefined) {
        delete process.env.DRASIL_WEB_PUBLIC_URL;
      } else {
        process.env.DRASIL_WEB_PUBLIC_URL = originalPublicUrl;
      }
    }

    expect(installer.send).toHaveBeenCalledWith(
      expect.objectContaining({ components: [expect.anything()], embeds: [expect.anything()] })
    );
    const setupDm = installer.send.mock.calls[0][0];
    expect(setupDm.components[0].toJSON().components[0].url).toBe(
      'https://drasil.example/admin/guild/guild-1/onboarding'
    );
    expect(setupDm.embeds[0].data.footer?.text).toBe(
      'Setup incomplete - 1 of 3 required steps complete'
    );
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      setup_nudge_last_attempt_at: expect.any(String),
      setup_nudge_last_recipient_id: 'installer-1',
      setup_nudge_last_result: 'sent',
      setup_nudge_last_source: 'audit_log_installer',
    });
    expect(guild.fetchOwner).not.toHaveBeenCalled();
  });

  it('waits for in-flight setup before guild-create auto setup reads configuration', async () => {
    const previousAutoSetup = globalConfig.getSettings().autoSetupVerificationChannels;
    globalConfig.updateSettings({ autoSetupVerificationChannels: true });
    const serverConfig = {
      guild_id: 'guild-1',
      case_role_id: 'case-role-1',
      admin_channel_id: 'admin-channel-1',
      verification_channel_id: 'verification-channel-1',
      settings: {},
    };
    const configService = buildWritableConfigService(serverConfig, serverConfig);
    const notificationManager = {
      upsertObservedDetectionNotification: jest.fn(),
      setupVerificationChannel: jest.fn().mockResolvedValue('verification-channel-1'),
    };
    const handler = buildHandler({ configService, notificationManager });
    const guild = { id: 'guild-1', name: 'Test Guild' } as any;
    let markLockAcquired!: () => void;
    let releaseLock!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      markLockAcquired = resolve;
    });
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const heldSetup = runSerializedGuildSetup('guild-1', async () => {
      markLockAcquired();
      await lockReleased;
    });

    try {
      await lockAcquired;
      const guildCreate = (handler as any).handleGuildCreate(guild);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(configService.getServerConfig).not.toHaveBeenCalled();
      expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();

      releaseLock();
      await heldSetup;
      await guildCreate;

      expect(configService.getServerConfig).toHaveBeenCalledTimes(2);
      expect(notificationManager.setupVerificationChannel).toHaveBeenCalledWith(
        guild,
        'case-role-1',
        true,
        expect.any(Function)
      );
    } finally {
      releaseLock();
      await heldSetup;
      globalConfig.updateSettings({ autoSetupVerificationChannels: previousAutoSetup });
    }
  });

  it('reactivates a configured server record when the bot rejoins', async () => {
    const previousAutoSetup = globalConfig.getSettings().autoSetupVerificationChannels;
    globalConfig.updateSettings({ autoSetupVerificationChannels: true });
    let serverConfig = {
      guild_id: 'guild-1',
      case_role_id: 'case-role-1',
      admin_channel_id: 'admin-channel-1',
      verification_channel_id: 'verification-channel-1',
      settings: {},
      is_active: false,
    };
    const configService = {
      initialize: jest.fn().mockResolvedValue(undefined),
      getCachedServerConfig: jest.fn(() => serverConfig),
      getServerConfig: jest.fn(async () => serverConfig),
      updateServerConfig: jest.fn(async (_guildId: string, patch: { is_active?: boolean }) => {
        serverConfig = { ...serverConfig, ...patch };
        return serverConfig;
      }),
      updateServerSettings: jest.fn().mockResolvedValue({}),
    };
    const notificationManager = {
      upsertObservedDetectionNotification: jest.fn(),
      setupVerificationChannel: jest.fn().mockResolvedValue('verification-channel-1'),
    };
    const productAnalyticsService = { captureGuildEvent: jest.fn().mockResolvedValue(undefined) };
    const handler = buildHandler({
      configService,
      notificationManager,
      productAnalyticsService,
    });
    const guild = { id: 'guild-1', name: 'Test Guild' } as any;

    try {
      await (handler as any).handleGuildCreate(guild);
    } finally {
      globalConfig.updateSettings({ autoSetupVerificationChannels: previousAutoSetup });
    }

    expect(notificationManager.setupVerificationChannel).toHaveBeenCalledWith(
      guild,
      'case-role-1',
      true,
      expect.any(Function)
    );
    expect(configService.updateServerConfig).toHaveBeenCalledWith('guild-1', {
      is_active: true,
    });
    expect(serverConfig.is_active).toBe(true);
    expect(productAnalyticsService.captureGuildEvent).toHaveBeenCalledWith(
      'guild-1',
      'guild installed',
      expect.objectContaining({ verification_channel_auto_created: false })
    );
  });

  it('falls back to the guild owner when installer attribution is unavailable', async () => {
    const ownerUser = {
      id: 'owner-1',
      send: jest.fn().mockResolvedValue(undefined),
    };
    const configService = await installWithOwnerFallback(ownerUser);

    expect(ownerUser.send).toHaveBeenCalledWith(
      expect.objectContaining({ embeds: [expect.anything()] })
    );
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      setup_nudge_last_attempt_at: expect.any(String),
      setup_nudge_last_recipient_id: 'owner-1',
      setup_nudge_last_result: 'sent',
      setup_nudge_last_source: 'owner',
    });
  });

  it('skips setup nudge when the fallback owner is a bot', async () => {
    const ownerUser = {
      id: 'owner-bot-1',
      bot: true,
      send: jest.fn().mockResolvedValue(undefined),
    };
    const configService = await installWithOwnerFallback(ownerUser);

    expect(ownerUser.send).not.toHaveBeenCalled();
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      setup_nudge_last_attempt_at: expect.any(String),
      setup_nudge_last_recipient_id: null,
      setup_nudge_last_result: 'no_recipient',
      setup_nudge_last_source: null,
    });
  });

  it('does not fail guild create when setup nudge metadata cannot be saved', async () => {
    const installer = guildInstaller();
    const configService = {
      initialize: jest.fn().mockResolvedValue(undefined),
      getCachedServerConfig: jest.fn().mockReturnValue({}),
      getServerConfig: jest.fn().mockResolvedValue({
        guild_id: 'guild-1',
        case_role_id: null,
        admin_channel_id: null,
        verification_channel_id: null,
        settings: {},
      }),
      updateServerConfig: jest.fn().mockResolvedValue({}),
      updateServerSettings: jest.fn().mockRejectedValue(new Error('database unavailable')),
    };
    const handler = buildHandler({ configService });
    const guild = guildWithInstallationAudit(installer);

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await (handler as any).handleGuildCreate(guild);
    } finally {
      warnSpy.mockRestore();
    }

    expect(installer.send).toHaveBeenCalledWith(
      expect.objectContaining({ embeds: [expect.anything()] })
    );
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      setup_nudge_last_attempt_at: expect.any(String),
      setup_nudge_last_recipient_id: 'installer-1',
      setup_nudge_last_result: 'sent',
      setup_nudge_last_source: 'audit_log_installer',
    });
  });

  it('suppresses repeated setup nudges after a recent attempt', async () => {
    const configService = buildWritableConfigService({
      guild_id: 'guild-1',
      case_role_id: null,
      admin_channel_id: null,
      verification_channel_id: null,
      settings: {
        setup_nudge_last_attempt_at: new Date().toISOString(),
      },
    });
    const handler = buildHandler({ configService });
    const guild = guildWithoutInstallerLookup();

    await (handler as any).handleGuildCreate(guild);

    expect(guild.fetchAuditLogs).not.toHaveBeenCalled();
    expect(guild.fetchOwner).not.toHaveBeenCalled();
    expect(configService.updateServerSettings).not.toHaveBeenCalled();
  });

  it('allows a setup nudge when the resolved recipient changed during suppression window', async () => {
    const installer = {
      id: 'installer-2',
      bot: false,
      send: jest.fn().mockResolvedValue(undefined),
    };
    const configService = buildWritableConfigService({
      guild_id: 'guild-1',
      case_role_id: null,
      admin_channel_id: null,
      verification_channel_id: null,
      settings: {
        setup_nudge_last_attempt_at: new Date().toISOString(),
        setup_nudge_last_recipient_id: 'installer-1',
      },
    });
    const handler = buildHandler({ configService });
    const guild = installedGuild(installer);

    await (handler as any).handleGuildCreate(guild);

    expect(installer.send).toHaveBeenCalledWith(
      expect.objectContaining({ embeds: [expect.anything()] })
    );
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      setup_nudge_last_attempt_at: expect.any(String),
      setup_nudge_last_recipient_id: 'installer-2',
      setup_nudge_last_result: 'sent',
      setup_nudge_last_source: 'audit_log_installer',
    });
  });
});
