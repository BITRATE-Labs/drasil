import type { Guild, Role, TextChannel } from 'discord.js';
import type { Server } from '../../repositories/types';
import { SetupProvisioningService } from '../../services/SetupProvisioningService';

type ProvisioningServices = ConstructorParameters<typeof SetupProvisioningService>;

function successfulDiagnostics(): ProvisioningServices[1] {
  return {
    validateSetupCandidate: jest
      .fn()
      .mockResolvedValue({ errorCount: 0, guildId: 'guild-1', issues: [], warningCount: 0 }),
  } as unknown as ProvisioningServices[1];
}

function successfulWorkflow() {
  return {
    completeSetup: jest.fn().mockResolvedValue({ status: 'completed' }),
  } as unknown as jest.Mocked<ProvisioningServices[2]>;
}

function roleSetupConfig(caseRoleId: string | null, overrides: Partial<Server> = {}) {
  return {
    getServerConfig: jest.fn().mockResolvedValue({
      admin_channel_id: 'admin-channel-1',
      case_role_id: caseRoleId,
      verification_channel_id: 'verification-channel-1',
      settings: {},
      ...overrides,
    }),
  } as unknown as ProvisioningServices[0];
}

function unusedSetupServices() {
  const setupDiagnosticsService = {
    validateSetupCandidate: jest.fn(),
  } as unknown as ProvisioningServices[1];
  const setupWorkflowService = { completeSetup: jest.fn() } as unknown as ProvisioningServices[2];
  return { setupDiagnosticsService, setupWorkflowService };
}

function provisionRole(
  config: ProvisioningServices[0],
  diagnostics: ProvisioningServices[1],
  workflow: ProvisioningServices[2],
  guild: Guild,
  caseRoleName?: string
) {
  const service = new SetupProvisioningService(config, diagnostics, workflow);
  return service.provision({
    actorLabel: 'web administrator admin-1',
    adminChannelId: 'admin-channel-1',
    ...(caseRoleName ? { caseRoleName } : {}),
    guild,
    verificationChannel: { id: 'verification-channel-1' } as TextChannel,
  });
}

function guildWithChannel(id: string): Guild {
  return {
    id: 'guild-1',
    channels: { fetch: jest.fn().mockResolvedValue({ id, type: 0 }) },
  } as unknown as Guild;
}

describe('SetupProvisioningService (unit)', () => {
  it('holds guild setup serialization through post-setup completion work', async () => {
    const serverConfig = {
      admin_channel_id: 'admin-channel-1',
      case_role_id: 'case-role-1',
      verification_channel_id: 'verification-channel-1',
      settings: {},
    };
    const firstConfigService = {
      getServerConfig: jest.fn().mockResolvedValue(serverConfig),
    } as any;
    const secondConfigService = {
      getServerConfig: jest.fn().mockResolvedValue(serverConfig),
    } as any;
    const setupDiagnosticsService = successfulDiagnostics();
    let markPostSetupStarted!: () => void;
    let releasePostSetup!: () => void;
    const postSetupStarted = new Promise<void>((resolve) => {
      markPostSetupStarted = resolve;
    });
    const postSetupReleased = new Promise<void>((resolve) => {
      releasePostSetup = resolve;
    });
    const firstWorkflowService = successfulWorkflow();
    const secondWorkflowService = successfulWorkflow();
    const firstService = new SetupProvisioningService(
      firstConfigService,
      setupDiagnosticsService,
      firstWorkflowService
    );
    const secondService = new SetupProvisioningService(
      secondConfigService,
      setupDiagnosticsService,
      secondWorkflowService
    );
    const input = {
      actorLabel: 'administrator admin-1',
      adminChannelId: 'admin-channel-1',
      caseRole: { id: 'case-role-1', name: 'Drasil Case' } as any,
      guild: { id: 'guild-1' } as any,
      verificationChannel: { id: 'verification-channel-1' } as any,
    };

    const firstSetup = firstService.provision({
      ...input,
      afterSetupCompleted: async () => {
        markPostSetupStarted();
        await postSetupReleased;
      },
    });
    await postSetupStarted;
    const secondSetup = secondService.provision(input);
    await Promise.resolve();

    expect(secondConfigService.getServerConfig).not.toHaveBeenCalled();
    expect(secondWorkflowService.completeSetup).not.toHaveBeenCalled();

    releasePostSetup();
    await expect(firstSetup).resolves.toEqual({ status: 'completed' });
    await expect(secondSetup).resolves.toEqual({ status: 'completed' });
    expect(secondConfigService.getServerConfig).toHaveBeenCalledTimes(1);
    expect(firstWorkflowService.completeSetup.mock.invocationCallOrder[0]).toBeLessThan(
      secondWorkflowService.completeSetup.mock.invocationCallOrder[0]
    );
  });

  it('defaults legacy first setup to notify-only without replacing surface-specific modes', async () => {
    const caseRole = { id: 'case-role', name: 'Drasil Case' };
    const verificationChannel = { id: 'verification-channel-1' };
    const configService = {
      getServerConfig: jest
        .fn()
        .mockResolvedValueOnce({
          admin_channel_id: null,
          case_role_id: caseRole.id,
          verification_channel_id: verificationChannel.id,
          settings: { detection_response_mode: 'restrict' },
        })
        .mockResolvedValueOnce({
          admin_channel_id: null,
          case_role_id: caseRole.id,
          verification_channel_id: verificationChannel.id,
          settings: {
            message_detection_response_mode: 'notify_only',
            join_detection_response_mode: 'off',
          },
        }),
    } as any;
    const setupDiagnosticsService = successfulDiagnostics();
    const setupWorkflowService = successfulWorkflow();
    const service = new SetupProvisioningService(
      configService,
      setupDiagnosticsService,
      setupWorkflowService
    );

    const provision = () =>
      service.provision({
        actorLabel: 'administrator admin-1',
        adminChannelId: 'admin-channel-1',
        caseRole: caseRole as any,
        guild: { id: 'guild-1' } as any,
        verificationChannel: verificationChannel as any,
      });
    await expect(provision()).resolves.toEqual({ status: 'completed' });
    await expect(provision()).resolves.toEqual({ status: 'completed' });

    expect(setupWorkflowService.completeSetup).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ detectionResponseMode: 'notify_only' })
    );
    expect(setupWorkflowService.completeSetup).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ detectionResponseMode: undefined })
    );
  });

  it('propagates transient configured-role fetch failures before creating artifacts', async () => {
    const configService = roleSetupConfig('configured-case-role');
    const { setupDiagnosticsService, setupWorkflowService } = unusedSetupServices();
    const guild = {
      id: 'guild-1',
      roles: {
        cache: new Map(),
        create: jest.fn(),
        fetch: jest.fn().mockRejectedValue(new Error('Discord unavailable')),
      },
    } as any;
    await expect(
      provisionRole(configService, setupDiagnosticsService, setupWorkflowService, guild)
    ).rejects.toThrow('Discord unavailable');

    expect(guild.roles.create).not.toHaveBeenCalled();
    expect(setupDiagnosticsService.validateSetupCandidate).not.toHaveBeenCalled();
    expect(setupWorkflowService.completeSetup).not.toHaveBeenCalled();
  });

  it('creates a replacement only after Discord confirms the configured role is missing', async () => {
    const createdRole = { id: 'replacement-case-role', name: 'Drasil Case' };
    const configService = roleSetupConfig('missing-case-role');
    const setupDiagnosticsService = successfulDiagnostics();
    const setupWorkflowService = successfulWorkflow();
    const guild = {
      id: 'guild-1',
      roles: {
        cache: new Map(),
        create: jest.fn().mockResolvedValue(createdRole),
        fetch: jest.fn().mockRejectedValue({ code: 10011, message: 'Unknown Role' }),
      },
    } as any;
    await expect(
      provisionRole(configService, setupDiagnosticsService, setupWorkflowService, guild)
    ).resolves.toEqual({ status: 'completed' });

    expect(guild.roles.create).toHaveBeenCalled();
    expect(setupWorkflowService.completeSetup).toHaveBeenCalledWith(
      expect.objectContaining({ caseRole: createdRole, createdCaseRole: createdRole })
    );
  });

  it('reuses a unique matching role when the wizard allows creation', async () => {
    const matchingRole = { id: 'matching-role', name: 'Drasil Case' };
    const configService = roleSetupConfig(null);
    const setupDiagnosticsService = successfulDiagnostics();
    const setupWorkflowService = successfulWorkflow();
    const guild = {
      id: 'guild-1',
      roles: {
        cache: new Map([[matchingRole.id, matchingRole]]),
        create: jest.fn(),
        fetch: jest.fn(),
      },
    } as any;
    await expect(
      provisionRole(
        configService,
        setupDiagnosticsService,
        setupWorkflowService,
        guild,
        'Drasil Case'
      )
    ).resolves.toEqual({ status: 'completed' });

    expect(guild.roles.fetch).not.toHaveBeenCalled();
    expect(guild.roles.create).not.toHaveBeenCalled();
    expect(setupWorkflowService.completeSetup).toHaveBeenCalledWith(
      expect.objectContaining({
        caseRole: matchingRole,
        createdCaseRole: null,
      })
    );
  });

  it.each([
    {
      label: 'manual-intake',
      roleId: 'manual-intake-role',
      roleName: 'Pending Investigation',
      config: (id: string) => ({
        settings: { manual_intake_enabled: true, manual_intake_role_id: id },
      }),
      detail: 'The case role must be separate from the configured manual-intake trigger role.',
    },
    {
      label: 'honeypot',
      roleId: '111111111111111111',
      roleName: 'New Member',
      config: (id: string) => ({ settings: { role_gate_enabled: true, honeypot_role_id: id } }),
      detail: 'The case role must be separate from the configured honeypot trigger role.',
    },
    {
      label: 'member-access',
      roleId: '111111111111111111',
      roleName: 'Operational',
      config: (id: string) => ({
        admin_notification_role_id: null,
        settings: { member_access_role_id: id },
      }),
      detail: 'The case role must be separate from the configured member-access role.',
    },
    {
      label: 'case-responder',
      roleId: '111111111111111111',
      roleName: 'Operational',
      config: (id: string) => ({
        admin_notification_role_id: null,
        settings: { case_responder_role_ids: [id] },
      }),
      detail: 'The case role must be separate from configured case-responder roles.',
    },
    {
      label: 'admin-notification',
      roleId: '111111111111111111',
      roleName: 'Moderators',
      config: (id: string) => ({ admin_notification_role_id: id }),
      detail: 'The case role must be separate from the configured admin-notification role.',
    },
  ])(
    'rejects the configured $label role as the case role',
    async ({ roleId, roleName, config, detail }) => {
      const caseRole = { id: roleId, name: roleName } as Role;
      const configService = roleSetupConfig('case-role-1', config(caseRole.id));
      const { setupDiagnosticsService, setupWorkflowService } = unusedSetupServices();
      const service = new SetupProvisioningService(
        configService,
        setupDiagnosticsService,
        setupWorkflowService
      );
      await expect(
        service.provision({
          actorLabel: 'web administrator admin-1',
          adminChannelId: 'admin-channel-1',
          caseRole,
          guild: { id: 'guild-1' } as Guild,
        })
      ).resolves.toEqual({ status: 'invalid_selection', detail });
      expect(setupDiagnosticsService.validateSetupCandidate).not.toHaveBeenCalled();
      expect(setupWorkflowService.completeSetup).not.toHaveBeenCalled();
    }
  );

  it('aborts before Discord mutations when the persisted configuration cannot be read', async () => {
    const configService = {
      getServerConfig: jest.fn().mockRejectedValue(new Error('database unavailable')),
    } as any;
    const { setupDiagnosticsService, setupWorkflowService } = unusedSetupServices();
    const guild = {
      id: 'guild-1',
      roles: { create: jest.fn() },
    } as any;
    const service = new SetupProvisioningService(
      configService,
      setupDiagnosticsService,
      setupWorkflowService
    );

    await expect(
      service.provision({
        actorLabel: 'web administrator admin-1',
        adminChannelId: 'admin-channel-1',
        guild,
      })
    ).rejects.toThrow('database unavailable');

    expect(configService.getServerConfig).toHaveBeenCalledWith('guild-1', {
      failOnReadError: true,
      forceRefresh: true,
    });
    expect(guild.roles.create).not.toHaveBeenCalled();
    expect(setupDiagnosticsService.validateSetupCandidate).not.toHaveBeenCalled();
    expect(setupWorkflowService.completeSetup).not.toHaveBeenCalled();
  });

  it('rejects report instructions in the resolved verification channel', async () => {
    const caseRole = { id: 'case-role-1', name: 'Drasil Case' };
    const configService = roleSetupConfig(caseRole.id);
    const { setupDiagnosticsService, setupWorkflowService } = unusedSetupServices();
    const guild = guildWithChannel('verification-channel-1');
    const service = new SetupProvisioningService(
      configService,
      setupDiagnosticsService,
      setupWorkflowService
    );

    await expect(
      service.provision({
        actorLabel: 'web administrator admin-1',
        adminChannelId: 'admin-channel-1',
        caseRole: caseRole as any,
        guild,
        reportInstructionsChannelId: 'verification-channel-1',
      })
    ).resolves.toEqual({
      status: 'invalid_selection',
      detail: 'Report instructions must use a different channel from verification.',
    });

    expect(setupDiagnosticsService.validateSetupCandidate).not.toHaveBeenCalled();
    expect(setupWorkflowService.completeSetup).not.toHaveBeenCalled();
  });

  it('rejects the admin alert channel as the verification channel', async () => {
    const caseRole = { id: 'case-role-1', name: 'Drasil Case' };
    const configService = roleSetupConfig(caseRole.id, {
      admin_channel_id: 'old-admin-channel',
      verification_channel_id: 'old-verification-channel',
    });
    const { setupDiagnosticsService, setupWorkflowService } = unusedSetupServices();
    const guild = guildWithChannel('shared-channel');
    const service = new SetupProvisioningService(
      configService,
      setupDiagnosticsService,
      setupWorkflowService
    );

    await expect(
      service.provision({
        actorLabel: 'web administrator admin-1',
        adminChannelId: 'shared-channel',
        caseRole: caseRole as any,
        guild,
        verificationChannelId: 'shared-channel',
      })
    ).resolves.toEqual({
      status: 'invalid_selection',
      detail: 'The admin alert channel must be separate from the verification channel.',
    });

    expect(setupDiagnosticsService.validateSetupCandidate).not.toHaveBeenCalled();
    expect(setupWorkflowService.completeSetup).not.toHaveBeenCalled();
  });

  it.each([
    ['moderation_queue_channel_id', 'moderation queue'],
    ['observed_detection_notification_channel_id', 'observed-alert'],
  ])('rejects the configured %s as the verification channel', async (settingKey, channelLabel) => {
    const caseRole = { id: 'case-role-1', name: 'Drasil Case' };
    const configService = roleSetupConfig(caseRole.id, {
      verification_channel_id: 'old-verification-channel',
      settings: { [settingKey]: 'operational-channel' },
    });
    const { setupDiagnosticsService, setupWorkflowService } = unusedSetupServices();
    const guild = guildWithChannel('operational-channel');
    const service = new SetupProvisioningService(
      configService,
      setupDiagnosticsService,
      setupWorkflowService
    );

    await expect(
      service.provision({
        actorLabel: 'web administrator admin-1',
        adminChannelId: 'admin-channel-1',
        caseRole: caseRole as any,
        guild,
        verificationChannelId: 'operational-channel',
      })
    ).resolves.toEqual({
      status: 'invalid_selection',
      detail: `The verification channel must be separate from the configured ${channelLabel} channel.`,
    });

    expect(setupDiagnosticsService.validateSetupCandidate).not.toHaveBeenCalled();
    expect(setupWorkflowService.completeSetup).not.toHaveBeenCalled();
  });

  it('propagates transient failures while fetching the configured verification channel', async () => {
    const caseRole = { id: 'case-role-1', name: 'Drasil Case' };
    const configService = roleSetupConfig(caseRole.id);
    const { setupDiagnosticsService, setupWorkflowService } = unusedSetupServices();
    const transientError = Object.assign(new Error('Discord unavailable'), { code: 500 });
    const guild = {
      id: 'guild-1',
      channels: { fetch: jest.fn().mockRejectedValue(transientError) },
    } as any;
    const service = new SetupProvisioningService(
      configService,
      setupDiagnosticsService,
      setupWorkflowService
    );

    await expect(
      service.provision({
        actorLabel: 'web administrator admin-1',
        adminChannelId: 'admin-channel-1',
        caseRole: caseRole as any,
        guild,
      })
    ).rejects.toThrow('Discord unavailable');

    expect(setupDiagnosticsService.validateSetupCandidate).not.toHaveBeenCalled();
    expect(setupWorkflowService.completeSetup).not.toHaveBeenCalled();
  });
});

it('checks the bound create-or-reuse choice inside serialization before diagnostics or creation', async () => {
  const { Collection } = await import('discord.js');
  const roles = new Collection<string, any>();
  const channels = new Collection<string, any>();
  const guild = {
    id: 'bound-guild',
    roles: { cache: roles, create: jest.fn() },
    channels: { cache: channels },
  } as any;
  const config = {
    getServerConfig: jest.fn().mockResolvedValue({
      case_role_id: null,
      admin_channel_id: null,
      verification_channel_id: null,
      settings: {},
    }),
  } as any;
  const diagnostics = { validateSetupCandidate: jest.fn() } as any;
  const workflow = { completeSetup: jest.fn() } as any;
  const assertSelection = jest.fn(async (selection) => {
    expect(selection.role).toEqual({ kind: 'reuse', id: 'new-match', name: 'Drasil Case' });
    throw new Error('stale_state');
  });
  await expect(
    new SetupProvisioningService(config, diagnostics, workflow).provision({
      guild,
      adminChannelId: 'admin',
      actorLabel: 'actor',
      beforeSelection: async () => {
        roles.set('new-match', { id: 'new-match', name: 'Drasil Case' });
      },
      assertSelection,
    })
  ).rejects.toThrow('stale_state');
  expect(assertSelection).toHaveBeenCalledTimes(1);
  expect(diagnostics.validateSetupCandidate).not.toHaveBeenCalled();
  expect(guild.roles.create).not.toHaveBeenCalled();
  expect(workflow.completeSetup).not.toHaveBeenCalled();
});
