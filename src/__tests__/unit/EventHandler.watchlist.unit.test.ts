import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { DetectionType } from '../../repositories/types';
import {
  buildCleanMessageDetection,
  GLOBAL_WATCHLIST_MESSAGE,
  buildHandler,
  buildMessage,
  buildReadOnlyConfigService,
  buildGlobalWatchlistRepository,
  GLOBAL_WATCHLIST_ENTRY,
  buildReadySetupDiagnosticsService,
  idleDetection,
} from './eventHandlerTestHarness';

function watchlistActions() {
  return {
    handleSuspiciousMessage: jest.fn().mockResolvedValue(true),
    observeSuspiciousMessage: jest.fn().mockResolvedValue(true),
    recordSuspiciousMessage: jest.fn().mockResolvedValue('detection-1'),
  };
}

function configuredChannels() {
  return {
    case_role_id: 'case-role-1',
    admin_channel_id: 'admin-channel-1',
    verification_channel_id: 'verification-channel-1',
  };
}

function watchlistMessage(permissions?: bigint) {
  const message = buildMessage(new PermissionsBitField(permissions)) as any;
  message.content = GLOBAL_WATCHLIST_MESSAGE;
  return message;
}

function staffWatchlistHandler(settings: { automatic_detection_exempt_moderators?: boolean } = {}) {
  const detectionOrchestrator = idleDetection();
  const configService = buildReadOnlyConfigService({
    guild_id: 'guild-1',
    ...configuredChannels(),
    is_active: true,
    settings: { ...settings, detection_response_mode: 'restrict', min_confidence_threshold: 70 },
  });
  const securityActionService = watchlistActions();
  const handler = buildHandler({
    detectionOrchestrator,
    configService,
    securityActionService,
    setupDiagnosticsService: buildReadySetupDiagnosticsService(),
    globalMessageWatchlistRepository: buildGlobalWatchlistRepository(),
  });
  return { detectionOrchestrator, configService, securityActionService, handler };
}

describe('EventHandler (unit)', () => {
  it('uses normal detection when no global watchlist rows are loaded', async () => {
    const detectionOrchestrator = buildCleanMessageDetection(GLOBAL_WATCHLIST_MESSAGE);
    const handler = buildHandler({ detectionOrchestrator });
    const message = watchlistMessage();

    await (handler as any).handleMessage(message);

    expect(detectionOrchestrator.detectMessage).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      GLOBAL_WATCHLIST_MESSAGE,
      expect.any(Object)
    );
  });

  it.each([
    ['message deletion is disabled', { message_deletion_enabled: false }],
    ['message watchlist is disabled', { message_deletion_watchlist_enabled: false }],
  ])('does not load global watchlist rows when %s', async (_label, settings) => {
    const detectionOrchestrator = buildCleanMessageDetection(GLOBAL_WATCHLIST_MESSAGE);
    const configService = buildReadOnlyConfigService({
      settings: {
        detection_response_mode: 'notify_only',
        min_confidence_threshold: 70,
        ...settings,
      },
    });
    const globalMessageWatchlistRepository = buildGlobalWatchlistRepository();
    const handler = buildHandler({
      detectionOrchestrator,
      configService,
      globalMessageWatchlistRepository,
    });
    const message = watchlistMessage();

    await (handler as any).handleMessage(message);

    expect(globalMessageWatchlistRepository.findEnabled).not.toHaveBeenCalled();
    expect(detectionOrchestrator.detectMessage).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      GLOBAL_WATCHLIST_MESSAGE,
      expect.any(Object)
    );
  });

  it('briefly backs off after an initial global watchlist database failure', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const detectionOrchestrator = buildCleanMessageDetection(GLOBAL_WATCHLIST_MESSAGE);
      const configService = buildReadOnlyConfigService({
        ...configuredChannels(),
        settings: {
          detection_response_mode: 'restrict',
          min_confidence_threshold: 70,
        },
      });
      const securityActionService = watchlistActions();
      const globalMessageWatchlistRepository = {
        findEnabled: jest
          .fn()
          .mockRejectedValueOnce(new Error('DB down'))
          .mockResolvedValueOnce([GLOBAL_WATCHLIST_ENTRY]),
      };
      const handler = buildHandler({
        detectionOrchestrator,
        configService,
        securityActionService,
        setupDiagnosticsService: buildReadySetupDiagnosticsService(),
        globalMessageWatchlistRepository,
      });
      const firstMessage = buildMessage(new PermissionsBitField()) as any;
      firstMessage.content = GLOBAL_WATCHLIST_MESSAGE;
      const secondMessage = buildMessage(new PermissionsBitField()) as any;
      secondMessage.content = GLOBAL_WATCHLIST_MESSAGE;
      const thirdMessage = buildMessage(new PermissionsBitField()) as any;
      thirdMessage.content = GLOBAL_WATCHLIST_MESSAGE;

      await (handler as any).handleMessage(firstMessage);
      await (handler as any).handleMessage(secondMessage);
      jest.advanceTimersByTime(5_001);
      await (handler as any).handleMessage(thirdMessage);

      expect(globalMessageWatchlistRepository.findEnabled).toHaveBeenCalledTimes(2);
      expect(detectionOrchestrator.detectMessage).toHaveBeenCalledTimes(2);
      expect(securityActionService.handleSuspiciousMessage).toHaveBeenCalledWith(
        thirdMessage.member,
        expect.objectContaining({ triggerSource: DetectionType.PATTERN_MATCH }),
        thirdMessage
      );
    } finally {
      warnSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('keeps restricted automatic protection active when setup has privacy warnings', async () => {
    const detectionOrchestrator = idleDetection();
    const configService = buildReadOnlyConfigService({
      ...configuredChannels(),
      settings: {
        detection_response_mode: 'restrict',
        min_confidence_threshold: 70,
      },
    });
    const securityActionService = watchlistActions();
    const handler = buildHandler({
      detectionOrchestrator,
      configService,
      securityActionService,
      setupDiagnosticsService: buildReadySetupDiagnosticsService([
        {
          severity: 'warning',
          code: 'admin-channel-non-moderator-view',
          message:
            'Privacy: Admin notification channel <#admin-channel-1> grants View Channel to <@&ordinary-role>.',
        },
      ]),
      globalMessageWatchlistRepository: buildGlobalWatchlistRepository(),
    });
    const message = watchlistMessage();

    await (handler as any).handleMessage(message);

    expect(detectionOrchestrator.detectMessage).not.toHaveBeenCalled();
    expect(securityActionService.handleSuspiciousMessage).toHaveBeenCalledWith(
      message.member,
      expect.objectContaining({
        label: 'SUSPICIOUS',
        confidence: 1,
        triggerSource: DetectionType.PATTERN_MATCH,
        messageAction: expect.objectContaining({
          kind: 'delete_source_message',
          source: 'watchlist',
          watchlistEntryId: GLOBAL_WATCHLIST_ENTRY.id,
          matchedTerm: GLOBAL_WATCHLIST_ENTRY.label,
        }),
      }),
      message
    );
    expect(securityActionService.observeSuspiciousMessage).not.toHaveBeenCalled();
  });

  it('records non-staff watchlist matches before record-only response routing', async () => {
    const detectionOrchestrator = idleDetection();
    const configService = buildReadOnlyConfigService({
      settings: {
        detection_response_mode: 'record_only',
        min_confidence_threshold: 70,
      },
    });
    const securityActionService = watchlistActions();
    const handler = buildHandler({
      detectionOrchestrator,
      configService,
      securityActionService,
      globalMessageWatchlistRepository: buildGlobalWatchlistRepository(),
    });
    const message = watchlistMessage();

    await (handler as any).handleMessage(message);

    expect(detectionOrchestrator.detectMessage).not.toHaveBeenCalled();
    expect(securityActionService.recordSuspiciousMessage).toHaveBeenCalledWith(
      message.member,
      expect.objectContaining({
        triggerSource: DetectionType.PATTERN_MATCH,
        messageAction: expect.objectContaining({ kind: 'review_only' }),
      }),
      message
    );
    expect(securityActionService.handleSuspiciousMessage).not.toHaveBeenCalled();
    expect(securityActionService.observeSuspiciousMessage).not.toHaveBeenCalled();
  });

  it('notifies non-staff watchlist matches without deletion intent in notify-only mode', async () => {
    const detectionOrchestrator = idleDetection();
    const configService = buildReadOnlyConfigService({
      ...configuredChannels(),
      settings: {
        detection_response_mode: 'notify_only',
        min_confidence_threshold: 70,
      },
    });
    const notificationManager = {
      upsertObservedDetectionNotification: jest.fn().mockResolvedValue(null),
      setupVerificationChannel: jest.fn(),
    };
    const securityActionService = watchlistActions();
    const handler = buildHandler({
      detectionOrchestrator,
      configService,
      notificationManager,
      securityActionService,
      setupDiagnosticsService: buildReadySetupDiagnosticsService(),
      globalMessageWatchlistRepository: buildGlobalWatchlistRepository(),
    });
    const message = watchlistMessage();

    await (handler as any).handleMessage(message);

    expect(securityActionService.recordSuspiciousMessage).toHaveBeenCalledWith(
      message.member,
      expect.objectContaining({
        triggerSource: DetectionType.PATTERN_MATCH,
        messageAction: expect.objectContaining({ kind: 'review_only' }),
      }),
      message
    );
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalled();
    expect(securityActionService.handleSuspiciousMessage).not.toHaveBeenCalled();
    expect(securityActionService.observeSuspiciousMessage).not.toHaveBeenCalled();
  });

  it('routes staff watchlist matches to observed review without source-message deletion', async () => {
    const { detectionOrchestrator, securityActionService, handler } = staffWatchlistHandler();
    const message = watchlistMessage(PermissionFlagsBits.KickMembers);

    await (handler as any).handleMessage(message);

    expect(detectionOrchestrator.detectMessage).not.toHaveBeenCalled();
    expect(securityActionService.handleSuspiciousMessage).not.toHaveBeenCalled();
    expect(securityActionService.observeSuspiciousMessage).toHaveBeenCalledWith(
      message.member,
      expect.objectContaining({
        label: 'SUSPICIOUS',
        confidence: 1,
        triggerSource: DetectionType.PATTERN_MATCH,
        reasons: expect.arrayContaining([
          'Poster has moderation or administration permissions; automatic deletion and restriction skipped.',
        ]),
        messageAction: expect.objectContaining({
          kind: 'review_only',
          source: 'watchlist',
          watchlistEntryId: GLOBAL_WATCHLIST_ENTRY.id,
          matchedTerm: GLOBAL_WATCHLIST_ENTRY.label,
        }),
      }),
      message
    );
  });

  it('routes staff watchlist matches to review even when moderator exemptions are disabled', async () => {
    const { securityActionService, handler } = staffWatchlistHandler({
      automatic_detection_exempt_moderators: false,
    });
    const message = watchlistMessage(PermissionFlagsBits.KickMembers);

    await (handler as any).handleMessage(message);

    expect(securityActionService.handleSuspiciousMessage).not.toHaveBeenCalled();
    expect(securityActionService.observeSuspiciousMessage).toHaveBeenCalledWith(
      message.member,
      expect.objectContaining({
        messageAction: expect.objectContaining({ kind: 'review_only' }),
      }),
      message
    );
  });

  it('observes staff watchlist matches when setup is incomplete', async () => {
    const detectionOrchestrator = idleDetection();
    const configService = buildReadOnlyConfigService({
      guild_id: 'guild-1',
      case_role_id: null,
      admin_channel_id: null,
      verification_channel_id: null,
      is_active: false,
      settings: {
        detection_response_mode: 'restrict',
        min_confidence_threshold: 70,
      },
    });
    const securityActionService = watchlistActions();
    const handler = buildHandler({
      detectionOrchestrator,
      configService,
      securityActionService,
      globalMessageWatchlistRepository: buildGlobalWatchlistRepository(),
    });
    const message = watchlistMessage(PermissionFlagsBits.KickMembers);

    await (handler as any).handleMessage(message);

    expect(securityActionService.observeSuspiciousMessage).toHaveBeenCalledWith(
      message.member,
      expect.objectContaining({
        messageAction: expect.objectContaining({ kind: 'review_only' }),
      }),
      message
    );
    expect(securityActionService.recordSuspiciousMessage).not.toHaveBeenCalled();
    expect(securityActionService.handleSuspiciousMessage).not.toHaveBeenCalled();
  });
});
