import { createTracingRecorder } from '../fakes/recordingTracing';
import { Client, GuildMember, Message, PermissionsBitField } from 'discord.js';
import {
  InMemoryVerificationEventRepository,
  InMemoryDetectionEventsRepository,
  InMemoryServerMemberRepository,
  InMemoryUserRepository,
  InMemoryServerRepository,
} from '../fakes/inMemoryRepositories';
import { SecurityActionService } from '../../services/SecurityActionService';
import { EventHandler } from '../../controllers/EventHandler';
import { DetectionType } from '../../repositories/types';
import {
  buildReadOnlyConfigService,
  buildHandler,
  buildMessage,
  installedGuild,
  guildWithoutInstallerLookup,
} from './eventHandlerTestHarness';
import { setupDiagnostics } from '../fakes/setupDiagnostics';

function installerAccount() {
  return {
    id: 'installer-1',
    bot: false,
    send: jest.fn().mockResolvedValue(undefined),
  };
}

function missingCaseRole() {
  return {
    severity: 'error' as const,
    code: 'case-role-missing',
    message: 'Case role is not configured.',
  };
}

function unconfiguredGuild(settings: Record<string, unknown>) {
  const configService = {
    ...buildReadOnlyConfigService({
      guild_id: 'guild-1',
      case_role_id: null,
      admin_channel_id: null,
      verification_channel_id: null,
      settings,
    }),
    updateServerSettings: jest.fn().mockResolvedValue({}),
  };
  return configService;
}

describe('EventHandler (unit)', () => {
  it('sends a detection-time setup warning when diagnostics have errors', async () => {
    const installer = installerAccount();
    const configService = unconfiguredGuild({});
    const setupDiagnosticsService = {
      validateGuildSetup: jest.fn().mockResolvedValue(setupDiagnostics([missingCaseRole()])),
    };
    const handler = buildHandler({ configService, setupDiagnosticsService });
    const guild = installedGuild(installer);

    await (handler as any).maybeSendDetectionSetupWarning(guild);

    expect(installer.send).toHaveBeenCalledWith(expect.stringContaining('/config validate'));
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      setup_nudge_last_attempt_at: expect.any(String),
      setup_nudge_last_recipient_id: 'installer-1',
      setup_nudge_last_result: 'sent',
      setup_nudge_last_source: 'audit_log_installer',
      setup_warning_last_fingerprint: 'case-role-missing',
    });
    expect(installer.send.mock.calls[0][0]).toContain('No message content is included in this DM.');
  });

  it.each(['errors', 'missing', 'exception'] as const)(
    'honors configured response despite unrelated setup errors (%s)',
    async (diagnostics) => {
      const setupDiagnosticsService =
        diagnostics === 'missing'
          ? undefined
          : {
              validateGuildSetup:
                diagnostics === 'exception'
                  ? jest.fn().mockRejectedValue(new Error('diagnostic unavailable'))
                  : jest.fn().mockResolvedValue({ errorCount: 1 }),
            };
      const securityActionService = {
        handleSuspiciousMessage: jest.fn().mockResolvedValue(true),
        handleSuspiciousJoin: jest.fn().mockResolvedValue(true),
        recordSuspiciousMessage: jest.fn().mockResolvedValue('detection-1'),
      };
      const handler = buildHandler({ setupDiagnosticsService, securityActionService });
      const member = { guild: { id: 'guild-1' }, user: { tag: 'test' } } as any;
      for (const source of [{}, undefined]) {
        await (handler as any).handleAutomaticDetection(
          member,
          {
            label: 'SUSPICIOUS',
            confidence: 0.8,
            reasons: [],
            triggerSource: DetectionType.SUSPICIOUS_CONTENT,
          },
          { mode: 'restrict', observedMinConfidenceThreshold: 95 },
          70,
          source
        );
      }
      expect(securityActionService.handleSuspiciousMessage).toHaveBeenCalledTimes(1);
      expect(securityActionService.handleSuspiciousJoin).toHaveBeenCalledTimes(1);
      expect(securityActionService.recordSuspiciousMessage).not.toHaveBeenCalled();
      if (setupDiagnosticsService)
        expect(setupDiagnosticsService.validateGuildSetup).not.toHaveBeenCalled();
    }
  );

  it.each(['message', 'join'] as const)(
    'does not invent a failure when %s enforcement is suppressed',
    async (source) => {
      const securityActionService = {
        handleSuspiciousMessage: jest.fn().mockResolvedValue(false),
        handleSuspiciousJoin: jest.fn().mockResolvedValue(false),
        recordAutomaticResponseFailure: jest.fn().mockResolvedValue(undefined),
      };
      const handler = buildHandler({ securityActionService });
      const member = { guild: { id: 'guild-1' }, user: { tag: 'test' } } as GuildMember;
      const detection: Parameters<EventHandler['handleAutomaticDetection']>[1] = {
        label: 'SUSPICIOUS',
        confidence: 0.8,
        reasons: [],
        detectionEventId: 'det-1',
        triggerSource: DetectionType.SUSPICIOUS_CONTENT,
        triggerContent: '',
      };
      await handler['handleAutomaticDetection'](
        member,
        detection,
        { mode: 'restrict', observedMinConfidenceThreshold: 95 } as Parameters<
          EventHandler['handleAutomaticDetection']
        >[2],
        70,
        source === 'message' ? ({} as Message) : undefined
      );
      expect(
        securityActionService[
          source === 'message' ? 'handleSuspiciousMessage' : 'handleSuspiciousJoin'
        ]
      ).toHaveBeenCalledTimes(1);
      expect(securityActionService.recordAutomaticResponseFailure).not.toHaveBeenCalled();
    }
  );

  it.each(['message', 'join'] as const)(
    'keeps stored outcomes unchanged through actual %s replay suppression',
    async (source) => {
      type Dependencies = ConstructorParameters<typeof SecurityActionService>;
      const detections = new InMemoryDetectionEventsRepository();
      const servers = new InMemoryServerRepository();
      await servers.upsertByGuildId('guild-replay', {
        settings: {
          message_detection_auto_kick_enabled: true,
          join_detection_auto_kick_enabled: true,
          auto_kick_min_confidence_threshold: 95,
        },
      });
      const kick = jest.fn();
      const apply = jest.fn();
      const security = new SecurityActionService(
        {
          upsertObservedDetectionNotification: jest.fn().mockResolvedValue(null),
        } as unknown as Dependencies[0],
        detections,
        new InMemoryServerMemberRepository(),
        new InMemoryVerificationEventRepository(),
        new InMemoryUserRepository(),
        servers,
        {} as Dependencies[6],
        {} as Dependencies[7],
        { kickUser: kick, applyCaseRole: apply } as unknown as Dependencies[8],
        { user: { id: 'bot' } } as Client
      );
      const handler = buildHandler({
        securityActionService: {
          handleSuspiciousMessage: jest.fn(security.handleSuspiciousMessage.bind(security)),
          handleSuspiciousJoin: jest.fn(security.handleSuspiciousJoin.bind(security)),
          recordAutomaticResponseFailure: jest.fn(
            security.recordAutomaticResponseFailure.bind(security)
          ),
        },
      });
      const member = {
        id: 'user-replay',
        guild: { id: 'guild-replay' },
        user: { id: 'user-replay', username: 'synthetic', tag: 'synthetic' },
      } as GuildMember;
      for (const [outcome, attention] of [
        ['pending', 'required'],
        ['failed', 'required'],
        ['unknown', 'required'],
        ['kicked', 'resolved'],
      ] as const) {
        const metadata = {
          observed_action: 'kick',
          automatic_response_resolved_by: '123456789012345678',
          automatic_response_resolved_at: '2026-11-12T00:00:00.000Z',
          automatic_moderation_response: {
            action: 'kick',
            outcome,
            attention,
            caseId: null,
            updatedAt: '2026-11-11T00:00:00.000Z',
            failures: [],
          },
        };
        const event = await detections.create({
          server_id: member.guild.id,
          user_id: member.id,
          detection_type: DetectionType.SUSPICIOUS_CONTENT,
          confidence: 0.99,
          metadata,
        });
        await handler['handleAutomaticDetection'](
          member,
          {
            label: 'SUSPICIOUS',
            confidence: 0.99,
            reasons: [],
            triggerSource: DetectionType.SUSPICIOUS_CONTENT,
            triggerContent: '',
            detectionEventId: event.id,
          },
          { mode: 'restrict' } as Parameters<EventHandler['handleAutomaticDetection']>[2],
          70,
          source === 'message' ? ({} as Message) : undefined
        );
        expect((await detections.findById(event.id))?.metadata).toEqual(metadata);
      }
      expect(kick).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
    }
  );

  it('skips detection-time setup validation immediately after a warning attempt', async () => {
    const configService = unconfiguredGuild({
      setup_nudge_last_attempt_at: new Date().toISOString(),
      setup_warning_last_fingerprint: 'case-role-missing',
    });
    const setupDiagnosticsService = {
      validateGuildSetup: jest.fn(),
    };
    const handler = buildHandler({ configService, setupDiagnosticsService });
    const guild = guildWithoutInstallerLookup();

    await (handler as any).maybeSendDetectionSetupWarning(guild);

    expect(setupDiagnosticsService.validateGuildSetup).not.toHaveBeenCalled();
    expect(guild.fetchAuditLogs).not.toHaveBeenCalled();
    expect(guild.fetchOwner).not.toHaveBeenCalled();
    expect(configService.updateServerSettings).not.toHaveBeenCalled();
  });

  it('dedupes detection-time setup warnings by recipient and diagnostics fingerprint', async () => {
    const installer = installerAccount();
    const configService = unconfiguredGuild({
      setup_nudge_last_attempt_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      setup_nudge_last_recipient_id: 'installer-1',
      setup_warning_last_fingerprint: 'admin-channel-missing|case-role-missing',
    });
    const setupDiagnosticsService = {
      validateGuildSetup: jest.fn().mockResolvedValue(
        setupDiagnostics([
          missingCaseRole(),
          {
            severity: 'error',
            code: 'admin-channel-missing',
            message: 'Admin channel is not configured.',
          },
        ])
      ),
    };
    const handler = buildHandler({ configService, setupDiagnosticsService });
    const guild = installedGuild(installer);

    await (handler as any).maybeSendDetectionSetupWarning(guild);

    expect(setupDiagnosticsService.validateGuildSetup).toHaveBeenCalledWith(guild);
    expect(installer.send).not.toHaveBeenCalled();
    expect(configService.updateServerSettings).not.toHaveBeenCalled();
  });

  it.each(['clean', 'record-only', 'failure'] as const)(
    'finishes the message workflow for %s with the actual outcome',
    async (mode) => {
      const recorder = createTracingRecorder();
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const detectMessage =
          mode === 'failure'
            ? jest.fn().mockRejectedValue(new Error('secret raw error'))
            : jest.fn().mockResolvedValue({
                label: mode === 'clean' ? 'OK' : 'SUSPICIOUS',
                confidence: 0.99,
                reasons: [],
                triggerSource: DetectionType.SUSPICIOUS_CONTENT,
                triggerContent: 'hello',
              });
        const record = jest.fn().mockResolvedValue('det-traced');
        const handler = buildHandler({
          detectionOrchestrator: { detectMessage },
          securityActionService: { recordSuspiciousMessage: record },
          configService: {
            initialize: jest.fn().mockResolvedValue(undefined),
            getCachedServerConfig: jest.fn().mockReturnValue({}),
            getServerConfig: jest.fn().mockResolvedValue({
              settings: { detection_response_mode: 'record_only', min_confidence_threshold: 70 },
            }),
          },
        });
        await (handler as any).handleMessage(buildMessage(new PermissionsBitField()));
        const root = recorder.spans.find((span) => span.name === 'message-moderation');
        expect(root).toBeDefined();
        if (mode === 'failure') {
          expect(root?.attributes['langfuse.observation.level']).toBe('ERROR');
          expect(JSON.stringify(root?.attributes)).not.toContain('secret raw error');
        } else {
          expect(JSON.parse(String(root?.attributes['langfuse.observation.output']))).toMatchObject(
            {
              verdict: mode === 'clean' ? 'OK' : 'SUSPICIOUS',
              actual_outcome: mode === 'clean' ? 'no_action' : 'record_only',
            }
          );
          expect(record).toHaveBeenCalledTimes(mode === 'clean' ? 0 : 1);
          const action = recorder.spans.find((span) => span.name === 'apply-outcome');
          expect(action).toBeDefined();
          expect(root!.endTime[0] * 1e9 + root!.endTime[1]).toBeGreaterThanOrEqual(
            action!.endTime[0] * 1e9 + action!.endTime[1]
          );
        }
      } finally {
        errorLog.mockRestore();
        await recorder.shutdown();
      }
    }
  );
});
