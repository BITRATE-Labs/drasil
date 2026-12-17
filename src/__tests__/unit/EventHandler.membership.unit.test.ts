import { mock } from 'jest-mock-extended';
import { WelcomeMessageCleanupService } from '../../services/WelcomeMessageCleanupService';
import {
  AuditLogEvent,
  Events,
  type GuildBan,
  PermissionFlagsBits,
  PermissionsBitField,
} from 'discord.js';
import {
  DetectionType,
  ModerationOutcomeSource,
  ModerationOutcomeType,
} from '../../repositories/types';
import {
  buildHandler,
  DISCORD_UNKNOWN_BAN_ERROR_CODE,
  buildMember,
  buildWritableConfigService,
  buildReadySetupDiagnosticsService,
  cleanJoinDetection,
} from './eventHandlerTestHarness';

function cleanJoinOrchestrator() {
  return {
    detectMessage: jest.fn(),
    detectNewJoin: jest.fn(),
  };
}

async function memberRemovalListener(
  client: { on: jest.Mock },
  userModerationService: Record<string, jest.Mock>
) {
  const handler = buildHandler({ client, userModerationService });
  await handler.setupEventHandlers();
  const removeHandler = client.on.mock.calls.find(
    ([event]) => event === Events.GuildMemberRemove
  )?.[1];
  return removeHandler;
}

function screeningActions(
  recordDiscordPendingMemberState: jest.Mock,
  repairActiveCase = jest.fn()
) {
  return {
    handleSuspiciousMessage: jest.fn(),
    handleSuspiciousJoin: jest.fn(),
    handleHoneypotRoleAssignment: jest.fn(),
    openCaseForSuspiciousMessage: jest.fn(),
    openCaseForSuspiciousJoin: jest.fn(),
    openAdminCase: jest.fn(),
    recordRejoinAfterKickDetection: jest.fn(),
    recordDiscordPendingMemberState,
    repairActiveCase,
  };
}

function guildWithoutBan() {
  return {
    id: 'guild-1',
    bans: { fetch: jest.fn().mockRejectedValue({ code: DISCORD_UNKNOWN_BAN_ERROR_CODE }) },
  };
}

describe('EventHandler (unit)', () => {
  it('starts welcome cleanup on confirmed bans without blocking case reconciliation', async () => {
    const welcomeCleanup = mock<WelcomeMessageCleanupService>();
    welcomeCleanup.cleanupAfterBan.mockReturnValue(new Promise<void>(() => undefined));
    const moderation = { recordObservedDiscordBan: jest.fn().mockResolvedValue(0) };
    const handler = buildHandler({ welcomeCleanup, userModerationService: moderation });
    const ban = {
      guild: { id: 'guild', fetchAuditLogs: jest.fn().mockResolvedValue({ entries: new Map() }) },
      user: { id: 'user' },
    };
    await handler['handleGuildBanAdd'](ban as unknown as GuildBan);
    expect(welcomeCleanup.cleanupAfterBan).toHaveBeenCalledWith(ban.guild, ban.user);
    expect(moderation.recordObservedDiscordBan).toHaveBeenCalled();
  });

  it('reconciles observed bans even if starting welcome cleanup throws synchronously', async () => {
    const welcomeCleanup = mock<WelcomeMessageCleanupService>();
    welcomeCleanup.cleanupAfterBan.mockImplementation(() => {
      throw new Error('Cannot start');
    });
    const moderation = { recordObservedDiscordBan: jest.fn().mockResolvedValue(0) };
    const handler = buildHandler({ welcomeCleanup, userModerationService: moderation });
    const ban = {
      guild: { id: 'guild', fetchAuditLogs: jest.fn().mockResolvedValue({ entries: new Map() }) },
      user: { id: 'user' },
    };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await handler['handleGuildBanAdd'](ban as unknown as GuildBan);
    expect(moderation.recordObservedDiscordBan).toHaveBeenCalled();
  });

  it('delegates observed Discord bans with native audit-log source attribution', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const userModerationService = {
      recordObservedDiscordBan: jest.fn().mockResolvedValue(1),
      recordMemberLeftGuild: jest.fn(),
    };
    const handler = buildHandler({ client, userModerationService });
    await handler.setupEventHandlers();
    const banHandler = client.on.mock.calls.find(([event]) => event === Events.GuildBanAdd)?.[1];

    await banHandler?.({
      guild: {
        id: 'guild-1',
        fetchAuditLogs: jest.fn().mockResolvedValue({
          entries: [
            {
              id: 'audit-1',
              target: { id: 'user-1' },
              executor: { id: 'mod-1', bot: false },
            },
          ],
        }),
      },
      user: { id: 'user-1', tag: 'test-user#0001', username: 'test-user' },
      reason: 'native ban reason',
    } as any);

    expect(userModerationService.recordObservedDiscordBan).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'guild-1' }),
      expect.objectContaining({ id: 'user-1' }),
      expect.objectContaining({
        source: ModerationOutcomeSource.NATIVE_DISCORD,
        actorId: 'mod-1',
        reason: 'native ban reason',
        auditLogEntryId: 'audit-1',
      })
    );
  });

  it('delegates member removals that are definitely not already bans', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const userModerationService = {
      recordObservedDiscordBan: jest.fn(),
      recordMemberLeftGuild: jest.fn().mockResolvedValue(1),
    };
    const removeHandler = await memberRemovalListener(client, userModerationService);
    const member = {
      id: 'user-1',
      user: { id: 'user-1', tag: 'test-user#0001' },
      guild: guildWithoutBan(),
    };

    await removeHandler?.(member as any);

    expect(userModerationService.recordMemberLeftGuild).toHaveBeenCalledWith(member);
  });

  it('records observed kicks from recent member-kick audit logs instead of member-left', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const userModerationService = {
      recordObservedDiscordBan: jest.fn(),
      recordObservedDiscordKick: jest.fn().mockResolvedValue(1),
      recordMemberLeftGuild: jest.fn(),
    };
    const removeHandler = await memberRemovalListener(client, userModerationService);
    const member = {
      id: 'user-1',
      user: { id: 'user-1', tag: 'test-user#0001' },
      guild: {
        ...guildWithoutBan(),
        fetchAuditLogs: jest.fn().mockResolvedValue({
          entries: [
            {
              id: 'kick-audit-1',
              target: { id: 'user-1' },
              executor: { id: 'native-mod', bot: false },
              reason: 'native kick reason',
              createdTimestamp: Date.now(),
            },
          ],
        }),
      },
    };

    await removeHandler?.(member as any);

    expect(member.guild.fetchAuditLogs).toHaveBeenCalledWith({
      type: AuditLogEvent.MemberKick,
      limit: 5,
    });
    expect(userModerationService.recordObservedDiscordKick).toHaveBeenCalledWith(
      member,
      expect.objectContaining({
        source: ModerationOutcomeSource.NATIVE_DISCORD,
        actorId: 'native-mod',
        reason: 'native kick reason',
        sourceDetail: 'guildMemberRemove:memberKickAuditLog',
        auditLogEntryId: 'kick-audit-1',
        occurredAt: expect.any(Date),
      })
    );
    expect(userModerationService.recordMemberLeftGuild).not.toHaveBeenCalled();
  });

  it('does not mark member removals when ban state cannot be confirmed', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const userModerationService = {
      recordObservedDiscordBan: jest.fn(),
      recordMemberLeftGuild: jest.fn(),
    };
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const removeHandler = await memberRemovalListener(client, userModerationService);
    const member = {
      id: 'user-1',
      user: { id: 'user-1', tag: 'test-user#0001' },
      guild: {
        id: 'guild-1',
        bans: {
          fetch: jest.fn().mockRejectedValue({ code: 50013, message: 'Missing Permissions' }),
        },
      },
    };

    await removeHandler?.(member as any);

    expect(userModerationService.recordMemberLeftGuild).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('Could not confirm ban state for user-1 in guild guild-1:'),
      expect.objectContaining({ code: 50013 })
    );
    consoleWarn.mockRestore();
  });

  it('skips automatic join detection for moderation members before config lookup', async () => {
    const detectionOrchestrator = cleanJoinOrchestrator();
    const configService = {
      initialize: jest.fn(),
      getCachedServerConfig: jest.fn().mockReturnValue({
        settings: { automatic_detection_exempt_moderators: true },
      }),
      getServerConfig: jest.fn(),
    };
    const handler = buildHandler({ detectionOrchestrator, configService });

    await (handler as any).handleGuildMemberAdd(
      buildMember(new PermissionsBitField(PermissionFlagsBits.ModerateMembers))
    );

    expect(configService.initialize).not.toHaveBeenCalled();
    expect(configService.getServerConfig).not.toHaveBeenCalled();
    expect(detectionOrchestrator.detectNewJoin).not.toHaveBeenCalled();
  });

  it('runs automatic join detection for regular members', async () => {
    const detectionOrchestrator = {
      detectMessage: jest.fn(),
      detectNewJoin: jest.fn().mockResolvedValue(cleanJoinDetection()),
    };
    const handler = buildHandler({ detectionOrchestrator });

    await (handler as any).handleGuildMemberAdd(buildMember(new PermissionsBitField()));

    expect(detectionOrchestrator.detectNewJoin).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      expect.objectContaining({
        serverId: 'guild-1',
        userId: 'user-1',
        username: 'test-user',
      })
    );
  });

  it('records pending screening members and skips join detection until screening clears', async () => {
    const detectionOrchestrator = cleanJoinOrchestrator();
    const recordDiscordPendingMemberState = jest.fn().mockResolvedValue({
      wasPending: false,
      isPending: true,
      pendingChanged: true,
    });
    const securityActionService = screeningActions(recordDiscordPendingMemberState);
    const handler = buildHandler({ detectionOrchestrator, securityActionService });
    const member = buildMember(new PermissionsBitField(), true);

    await (handler as any).handleGuildMemberAdd(member);

    expect(recordDiscordPendingMemberState).toHaveBeenCalledWith(member, true);
    expect(detectionOrchestrator.detectNewJoin).not.toHaveBeenCalled();
  });

  it('runs join detection and repairs active cases when pending screening clears', async () => {
    const client = { on: jest.fn(), user: { id: 'bot-1' } };
    const detectionOrchestrator = {
      detectMessage: jest.fn(),
      detectNewJoin: jest.fn().mockResolvedValue(cleanJoinDetection()),
    };
    const recordDiscordPendingMemberState = jest.fn().mockResolvedValue({
      wasPending: true,
      isPending: false,
      pendingChanged: true,
    });
    const repairActiveCase = jest.fn().mockResolvedValue({
      repaired: true,
      message: 'Repaired active verification case.',
      verificationEventId: 'ver-1',
      threadId: 'thread-1',
      threadCreated: false,
      userAdded: true,
      promptSent: false,
      promptAlreadyPresent: true,
    });
    const securityActionService = screeningActions(
      recordDiscordPendingMemberState,
      repairActiveCase
    );
    const handler = buildHandler({ client, detectionOrchestrator, securityActionService });
    await handler.setupEventHandlers();
    const updateHandler = client.on.mock.calls.find(
      ([event]) => event === Events.GuildMemberUpdate
    )?.[1];
    const oldMember = buildMember(new PermissionsBitField(), true);
    const newMember = buildMember(new PermissionsBitField(), false);

    await updateHandler?.(oldMember, newMember);

    expect(recordDiscordPendingMemberState).toHaveBeenCalledWith(newMember, false);
    expect(detectionOrchestrator.detectNewJoin).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      expect.objectContaining({ serverId: 'guild-1', userId: 'user-1' })
    );
    expect(repairActiveCase).toHaveBeenCalledWith(newMember);
  });

  it('routes rejoin-after-kick through join response without normal profile scan', async () => {
    const priorKick = {
      id: 'out-kick-1',
      server_id: 'guild-1',
      user_id: 'user-1',
      detection_event_id: null,
      verification_event_id: 'ver-kick-1',
      outcome_type: ModerationOutcomeType.KICKED,
      source: ModerationOutcomeSource.NATIVE_DISCORD,
      actor_id: 'native-mod',
      reason: 'prior unresolved legitimacy',
      occurred_at: new Date('2026-06-01T00:00:00.000Z'),
      created_at: new Date('2026-06-01T00:00:00.000Z'),
      metadata: null,
    };
    const detectionResult = {
      label: 'SUSPICIOUS',
      confidence: 1,
      reasons: ['Previously kicked from this server; review required on rejoin.'],
      triggerSource: DetectionType.REJOIN_AFTER_KICK,
      triggerContent: 'Rejoined after prior kick',
      detectionEventId: 'det-rejoin-1',
    };
    const detectionOrchestrator = cleanJoinOrchestrator();
    const securityActionService = {
      recordRejoinAfterKickDetection: jest.fn().mockResolvedValue(detectionResult),
      openCaseForSuspiciousJoin: jest.fn().mockResolvedValue(true),
      handleSuspiciousJoin: jest.fn().mockResolvedValue(true),
      handleSuspiciousMessage: jest.fn(),
      openCaseForSuspiciousMessage: jest.fn(),
      recordDiscordPendingMemberState: jest.fn().mockResolvedValue(null),
      repairActiveCase: jest.fn(),
    };
    const notificationManager = {
      upsertObservedDetectionNotification: jest.fn().mockResolvedValue(null),
      setupVerificationChannel: jest.fn(),
    };
    const userModerationService = {
      findLatestKickOutcome: jest.fn().mockResolvedValue(priorKick),
    };
    const serverConfig = {
      case_role_id: 'case-role-1',
      admin_channel_id: 'admin-channel-1',
      verification_channel_id: 'verification-channel-1',
      settings: { detection_response_mode: 'notify_only' },
    };
    const configService = buildWritableConfigService(serverConfig, serverConfig);
    const handler = buildHandler({
      configService,
      detectionOrchestrator,
      securityActionService,
      notificationManager,
      setupDiagnosticsService: buildReadySetupDiagnosticsService(),
      userModerationService,
    });
    const member = buildMember(new PermissionsBitField());

    await (handler as any).handleGuildMemberAdd(member);

    expect(userModerationService.findLatestKickOutcome).toHaveBeenCalledWith('guild-1', 'user-1');
    expect(securityActionService.recordRejoinAfterKickDetection).toHaveBeenCalledWith(
      member,
      priorKick
    );
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledWith(
      member,
      detectionResult,
      undefined
    );
    expect(securityActionService.openCaseForSuspiciousJoin).not.toHaveBeenCalled();
    expect(detectionOrchestrator.detectNewJoin).not.toHaveBeenCalled();
  });
});
