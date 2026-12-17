import { createTracingRecorder } from '../fakes/recordingTracing';
import { withObservation } from '../../observability/langfuse';
import { Client } from 'discord.js';

import { DetectionResult } from '../../services/DetectionOrchestrator';
import {
  CaseAttentionState,
  CaptchaChallengeRequestSource,
  DetectionType,
  ModerationOutcomeSource,
  ModerationOutcomeType,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { getVerificationActionFailures } from '../../utils/verificationActionFailures';
import type { IModerationQueueService } from '../../services/ModerationQueueService';
import type { ICaptchaChallengeService } from '../../services/CaptchaChallengeService';
import {
  buildMember,
  buildMessage,
  buildDetection,
  setupSecurityActions,
  suspiciousMessage,
} from './securityActionServiceTestHarness';
import { initialSuspiciousDetection } from '../fakes/detectionEvents';

describe('SecurityActionService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    buildWithoutGpt,
    expectOnlyPendingCase,
    enableAutomaticKicks,
  } = setupSecurityActions();

  it('records deterministic rejoin-after-kick detections with prior kick metadata', async () => {
    const { detectionEventsRepository, serverRepository, userRepository } = getContext();

    const guildId = 'guild-rejoin-kick';
    const userId = 'user-rejoin-kick';
    const member = buildMember(guildId, userId);
    const priorKick = {
      id: 'out-kick-1',
      server_id: guildId,
      user_id: userId,
      detection_event_id: null,
      verification_event_id: 'ver-kick-1',
      outcome_type: ModerationOutcomeType.KICKED,
      source: ModerationOutcomeSource.NATIVE_DISCORD,
      actor_id: 'native-mod',
      reason: 'prior kick reason',
      occurred_at: new Date('2026-06-01T00:00:00.000Z'),
      created_at: new Date('2026-06-01T00:00:00.000Z'),
      metadata: null,
    };
    const service = buildService();

    const result = await service.recordRejoinAfterKickDetection(member, priorKick);

    expect(result).toEqual(
      expect.objectContaining({
        label: 'SUSPICIOUS',
        confidence: 1,
        triggerSource: DetectionType.REJOIN_AFTER_KICK,
        triggerContent: 'Rejoined after prior kick',
      })
    );
    expect(result.reasons).toEqual(
      expect.arrayContaining([
        'Previously kicked from this server; review required on rejoin.',
        'Prior kick reason: prior kick reason',
      ])
    );
    const detectionEvent = await detectionEventsRepository.findById(result.detectionEventId ?? '');
    expect(detectionEvent).toEqual(
      expect.objectContaining({
        server_id: guildId,
        user_id: userId,
        detection_type: DetectionType.REJOIN_AFTER_KICK,
        confidence: 1,
      })
    );
    expect(detectionEvent?.metadata).toEqual(
      expect.objectContaining({
        rejoin_after_kick: true,
        prior_kick_outcome_id: priorKick.id,
        prior_kick_source: priorKick.source,
        prior_kick_actor_id: priorKick.actor_id,
        prior_kick_at: priorKick.occurred_at.toISOString(),
      })
    );
    await expect(serverRepository.findByGuildId(guildId)).resolves.toEqual(
      expect.objectContaining({ guild_id: guildId })
    );
    await expect(userRepository.findById(userId)).resolves.toEqual(
      expect.objectContaining({ discord_id: userId })
    );
  });

  it('creates detection and verification when none exists', async () => {
    const { notificationManager, detectionEventsRepository, threadManager, userModerationService } =
      getContext();

    const guildId = 'guild-1';
    const userId = 'user-1';
    const channelId = 'channel-1';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, channelId);

    const detectionResult: DetectionResult = suspiciousMessage(message);

    const service = buildWithoutGpt();

    await service.handleSuspiciousMessage(member, detectionResult, message);

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(1);
    expect(detectionEvents[0].detection_type).toBe(DetectionType.SUSPICIOUS_CONTENT);

    const pendingCase = await expectOnlyPendingCase(guildId, userId);
    expect(pendingCase.notification_message_id).toBe('notif-1');
    expect(pendingCase.metadata).toEqual(
      expect.objectContaining({
        user_snapshot: expect.objectContaining({
          id: userId,
          username: 'test-user',
          global_name: 'Test Global',
          nickname: 'Test Nick',
          display_name: 'Test Display',
          avatar_url: 'https://cdn.discordapp.com/embed/avatars/4.png',
        }),
      })
    );
    expect(detectionEvents[0].latest_verification_event_id).toBe(pendingCase.id);

    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(2);
  });

  it.each([null, 1])(
    'only offers a new restrictive trap case to rule revision %s',
    async (revision) => {
      const member = buildMember('guild-trap', 'user-trap');
      const service = buildService();
      const captcha = {
        findByCaseId: jest.fn().mockResolvedValue(null),
        trapProtocolRevision: jest.fn().mockResolvedValue(revision),
        requestTrapCheck: jest.fn().mockResolvedValue(undefined),
        requestChallenge: jest.fn(),
      };
      Object.assign(service, { captchaChallengeService: captcha });
      const trap = { roleId: 'role-1', roleName: null, responseMode: 'restrict' } as const;
      await service.handleHoneypotRoleAssignment(member, { ...trap, responseMode: 'record_only' });
      expect(captcha.requestTrapCheck).not.toHaveBeenCalled();
      await service.handleHoneypotRoleAssignment(member, trap);
      captcha.trapProtocolRevision.mockResolvedValue(2);
      await service.handleHoneypotRoleAssignment(member, trap);
      expect(captcha.requestTrapCheck).toHaveBeenCalledTimes(revision ? 1 : 0);
      if (revision)
        expect(captcha.requestTrapCheck).toHaveBeenCalledWith(
          member,
          expect.objectContaining({
            metadata: expect.objectContaining({ trap_protocol_revision: revision }),
          })
        );
      expect(captcha.requestChallenge).not.toHaveBeenCalled();
    }
  );

  it.each(['case_mirror', 'observed_cleanup', 'both'] as const)(
    'continues automatic CAPTCHA after saved live-case %s projection fails',
    async (operation) => {
      const {
        serverRepository,
        userModerationService,
        verificationEventRepository,
        detectionEventsRepository,
      } = getContext();

      const member = buildMember('projection-guild', 'projection-user');
      await serverRepository.upsertByGuildId(member.guild.id, {
        settings: { captcha_mode: 'suspicious_join' },
      });
      userModerationService.applyCaseRole.mockRejectedValueOnce(new Error('PRIVATE_ROLE_SENTINEL'));
      const queue = {
        upsertCaseMirror: jest.fn().mockResolvedValue(undefined),
        upsertObservedAlertMirrorById: jest.fn().mockResolvedValue(undefined),
      };
      if (operation !== 'observed_cleanup')
        queue.upsertCaseMirror.mockRejectedValue(new Error('PRIVATE_QUEUE_SENTINEL'));
      if (operation !== 'case_mirror')
        queue.upsertObservedAlertMirrorById.mockRejectedValue(new Error('PRIVATE_QUEUE_SENTINEL'));
      const captcha = {
        findByCaseId: jest.fn().mockResolvedValue(null),
        requestChallenge: jest.fn().mockResolvedValue({ delivered: true }),
      };
      const service = buildService();
      Object.assign(service, { moderationQueueService: queue, captchaChallengeService: captcha });
      const recordFailure = jest.spyOn(service, 'recordAutomaticResponseFailure');
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const detection: DetectionResult = buildDetection({
        confidence: 0.9,
        triggerSource: DetectionType.NEW_ACCOUNT,
      });
      try {
        await expect(service.handleSuspiciousJoin(member, detection)).resolves.toBe(true);
        const owner = await verificationEventRepository.findActiveByUserAndServer(
          member.id,
          member.guild.id
        );
        expect(captcha.requestChallenge).toHaveBeenCalledWith(
          expect.objectContaining({ verificationEventId: owner?.id })
        );
        expect(queue.upsertCaseMirror).toHaveBeenCalledTimes(1);
        expect(queue.upsertObservedAlertMirrorById).toHaveBeenCalledTimes(1);
        expect(getVerificationActionFailures(owner?.metadata)).toEqual([
          expect.objectContaining({ action: 'case_role', message: 'role_assignment_failed' }),
        ]);
        const expected = {
          automatic_moderation_response: {
            action: 'restrict',
            outcome: 'case_opened',
            caseId: owner?.id,
            attention: 'required',
            failures: [{ step: 'role', code: 'role_assignment_failed' }],
          },
        };
        expect(owner?.metadata).toMatchObject(expected);
        expect(
          (await detectionEventsRepository.findById(detection.detectionEventId!))?.metadata
        ).toMatchObject(expected);
        expect(recordFailure).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith(
          'Automatic response queue projection failed',
          expect.objectContaining({
            code: 'queue_projection_failed',
            operation: operation === 'both' ? 'case_mirror' : operation,
            case_id: owner?.id,
            detection_event_id: detection.detectionEventId,
          })
        );
        expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_');
        expect(JSON.stringify(owner?.metadata)).not.toContain('PRIVATE_');
        expect(userModerationService.kickUser).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    }
  );

  it.each(['case_write', 'detection_write', 'orphan_attention'] as const)(
    'keeps required %s persistence failure fatal before automatic CAPTCHA',
    async (operation) => {
      const {
        serverRepository,
        userModerationService,
        verificationEventRepository,
        detectionEventsRepository,
      } = getContext();

      const member = buildMember('required-guild', 'required-user');
      await serverRepository.upsertByGuildId(member.guild.id, {
        settings: { captcha_mode: 'suspicious_join' },
      });
      userModerationService.applyCaseRole.mockImplementationOnce(async () => {
        if (operation === 'orphan_attention') {
          const owner = await verificationEventRepository.findActiveByUserAndServer(
            member.id,
            member.guild.id
          );
          await verificationEventRepository.update(owner!.id, {
            attention_state: CaseAttentionState.PARKED,
          });
        }
        throw new Error('role failure');
      });
      const failure = new Error('PRIVATE_REQUIRED_SENTINEL');
      if (operation === 'case_write') {
        const patch = verificationEventRepository.patchMetadata.bind(verificationEventRepository);
        jest
          .spyOn(verificationEventRepository, 'patchMetadata')
          .mockImplementation(async (id, metadata, options) => {
            if ('automatic_moderation_response' in metadata) throw failure;
            return patch(id, metadata, options);
          });
      }
      if (operation === 'detection_write') {
        const patch = detectionEventsRepository.patchMetadata.bind(detectionEventsRepository);
        jest
          .spyOn(detectionEventsRepository, 'patchMetadata')
          .mockImplementation(async (id, metadata, expected) => {
            if ('automatic_moderation_response' in metadata) throw failure;
            return patch(id, metadata, expected);
          });
      }
      const queue = {
        upsertCaseMirror: jest.fn().mockResolvedValue(undefined),
        upsertObservedAlertMirrorById: jest.fn().mockRejectedValue(failure),
      };
      const captcha = {
        findByCaseId: jest.fn().mockResolvedValue(null),
        requestChallenge: jest.fn().mockResolvedValue({ delivered: true }),
      };
      const service = buildService();
      Object.assign(service, { moderationQueueService: queue, captchaChallengeService: captcha });
      const detection: DetectionResult = buildDetection({
        confidence: 0.9,
        triggerSource: DetectionType.NEW_ACCOUNT,
      });
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await expect(service.handleSuspiciousJoin(member, detection)).rejects.toBe(failure);
        expect(captcha.requestChallenge).not.toHaveBeenCalled();
        expect(userModerationService.kickUser).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    }
  );

  it.each(['message', 'join'] as const)(
    'reports a missing detection precondition before %s automatic kick without enforcement',
    async (source) => {
      const { userModerationService, detectionEventsRepository } = getContext();

      const recorder = createTracingRecorder();
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const member = buildMember('missing-detection-guild', 'missing-detection-user');
        await enableAutomaticKicks(member.guild.id);
        const service = buildService({ user: { id: 'bot' } } as Client);
        const recordFailure = jest.spyOn(service, 'recordAutomaticResponseFailure');
        const detection: DetectionResult = buildDetection({
          detectionEventId: '11111111-1111-4111-8111-111111111111',
          confidence: 0.99,
          triggerContent: 'PRIVATE_CONTENT_SENTINEL',
        });
        await expect(
          withObservation('missing-detection-test', 'chain', () =>
            source === 'message'
              ? service.handleSuspiciousMessage(member, detection)
              : service.handleSuspiciousJoin(member, detection)
          )
        ).resolves.toBe(false);
        expect(userModerationService.kickUser).not.toHaveBeenCalled();
        expect(recordFailure).not.toHaveBeenCalled();
        expect(await detectionEventsRepository.findById(detection.detectionEventId!)).toBeNull();
        const root = recorder.spans.find((span) => span.name === 'missing-detection-test');
        expect(root?.attributes['langfuse.observation.level']).toBe('ERROR');
        expect(JSON.parse(String(root?.attributes['langfuse.observation.output']))).toMatchObject({
          actual_outcome: 'not_attempted',
          detection_event_id: detection.detectionEventId,
        });
        expect(log).toHaveBeenCalledWith(
          'Automatic kick detection precondition failed',
          expect.objectContaining({
            code: 'detection_record_unavailable',
            detection_event_id: detection.detectionEventId,
          })
        );
        expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_CONTENT_SENTINEL');
      } finally {
        log.mockRestore();
        await recorder.shutdown();
      }
    }
  );

  it('does not duplicate durable CAPTCHA attention when automatic issuance fails', async () => {
    const { serverRepository, verificationEventRepository, notificationManager } = getContext();

    const guildId = 'guild-automatic-captcha-failure';
    const userId = 'user-automatic-captcha-failure';
    await serverRepository.upsertByGuildId(guildId, {
      settings: { captcha_mode: 'suspicious_join' },
    });
    const member = buildMember(guildId, userId);
    const detectionResult: DetectionResult = buildDetection({
      confidence: 0.92,
      reasons: ['New account requires review'],
      triggerSource: DetectionType.NEW_ACCOUNT,
      triggerContent: 'Suspicious new join',
    });
    const captchaChallengeService = {
      findByCaseId: jest.fn().mockResolvedValue(null),
      requestChallenge: jest.fn().mockRejectedValue(new Error('Database unavailable')),
    } as unknown as jest.Mocked<ICaptchaChallengeService>;
    const service = buildService({} as Client, { captchaChallengeService });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(service.handleSuspiciousJoin(member, detectionResult)).rejects.toThrow(
      'Database unavailable'
    );

    const [verificationEvent] = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );

    expect(captchaChallengeService.requestChallenge).toHaveBeenCalledWith({
      verificationEventId: verificationEvent.id,
      requestSource: CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN,
      caseWasCreatedBySuspiciousJoin: true,
    });
    expect(notificationManager.notifyCaptchaAttention).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('preserves the existing CAPTCHA notification when the challenge lookup fails', async () => {
    const { notificationManager } = getContext();

    const member = buildMember('guild-captcha-lookup', 'user-captcha-lookup');
    const captchaChallengeService = {
      findByCaseId: jest.fn().mockRejectedValue(new Error('CAPTCHA lookup unavailable')),
    } as unknown as jest.Mocked<ICaptchaChallengeService>;
    const service = buildService({} as Client, { captchaChallengeService });
    const verificationEvent = { id: 'verification-captcha-lookup' } as VerificationEvent;
    const detectionResult: DetectionResult = buildDetection({
      confidence: 0.9,
      reasons: ['Suspicious join'],
      triggerSource: DetectionType.NEW_ACCOUNT,
      triggerContent: 'New join',
    });

    await expect(
      (service as any).upsertNotification(member, detectionResult, verificationEvent)
    ).rejects.toMatchObject({
      operation: 'captcha_read',
      message: 'Case notification data could not be loaded.',
    });

    expect(notificationManager.upsertSuspiciousUserNotification).not.toHaveBeenCalled();
  });

  it('continues case creation when live queue mirroring fails', async () => {
    const guildId = 'guild-queue-fails';
    const userId = 'user-queue-fails';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, 'channel-1');
    const detectionResult: DetectionResult = suspiciousMessage(message);
    const moderationQueueService = {
      upsertCaseMirror: jest.fn().mockRejectedValue(new Error('queue unavailable')),
    } as unknown as IModerationQueueService;
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const service = buildService({} as Client, { moderationQueueService });

    try {
      await expect(service.handleSuspiciousMessage(member, detectionResult, message)).resolves.toBe(
        true
      );
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to mirror case'),
        expect.any(Error)
      );
    } finally {
      consoleWarn.mockRestore();
    }

    const pendingCase = await expectOnlyPendingCase(guildId, userId);
    expect(moderationQueueService.upsertCaseMirror).toHaveBeenCalledWith(
      expect.objectContaining({ id: pendingCase.id })
    );
  });

  it('updates notification without creating a new verification', async () => {
    const {
      detectionEventsRepository,
      serverMemberRepository,
      notificationManager,
      verificationEventRepository,
      threadManager,
      userModerationService,
    } = getContext();

    const guildId = 'guild-2';
    const userId = 'user-2';
    const member = buildMember(guildId, userId);

    const detectionEvent = await detectionEventsRepository.create(
      initialSuspiciousDetection(guildId, userId)
    );

    const activeCase = await createPendingCase(guildId, userId, detectionEvent.id);
    await serverMemberRepository.upsertMember(guildId, userId, {
      case_role_active: true,
      verification_status: VerificationStatus.PENDING,
    });

    const detectionResult: DetectionResult = buildDetection({
      confidence: 0.85,
      reasons: ['Follow-up detection'],
      triggerContent: 'suspicious follow-up',
    });

    const service = buildWithoutGpt();

    await service.handleSuspiciousMessage(member, detectionResult);

    const verificationEvents = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );
    expect(verificationEvents).toHaveLength(1);

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(2);
    const followUpDetection = detectionEvents.find((event) => event.id !== detectionEvent.id);
    expect(followUpDetection?.latest_verification_event_id).toBe(activeCase.id);

    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(2);
  });

  it('opens a case and applies the case role when requested by detection policy', async () => {
    const { notificationManager, threadManager, userModerationService } = getContext();

    const guildId = 'guild-open-case';
    const userId = 'user-open-case';
    const member = buildMember(guildId, userId);
    const detectionResult: DetectionResult = buildDetection({
      confidence: 0.9,
      reasons: ['Suspicious content'],
      triggerContent: 'free discord nitro',
    });

    const service = buildWithoutGpt();

    await service.openCaseForSuspiciousMessage(member, detectionResult);

    await expectOnlyPendingCase(guildId, userId);
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(2);
  });
});
