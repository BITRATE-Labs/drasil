import { Client, User } from 'discord.js';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import { AdminActionType, DetectionType, VerificationStatus } from '../../repositories/types';
import { KickExecutionError } from '../../services/UserModerationService';
import {
  buildMember,
  buildMessage,
  buildDetection,
  setupSecurityActions,
} from './securityActionServiceTestHarness';

function failedNotifyResponse() {
  return {
    action: 'notify',
    outcome: 'failed',
    attention: 'required',
    caseId: null,
    updatedAt: '2026-11-11T00:00:00.000Z',
    failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
  };
}

describe('SecurityActionService (unit)', () => {
  const { getContext, buildService, expectKickWithLifecycle } = setupSecurityActions();

  it.each(['pending', 'failed', 'unknown', 'kicked'] as const)(
    'closes orphan %s kick attention without a target member or changing the kick fence',
    async (outcome) => {
      const { detectionEventsRepository, userModerationService } = getContext();

      const response = {
        action: 'kick',
        outcome,
        attention: 'required',
        caseId: null,
        updatedAt: '2026-11-11T00:00:00.000Z',
        failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
      };
      const event = await detectionEventsRepository.create({
        server_id: 'guild-close',
        user_id: 'absent-user',
        detection_type: DetectionType.SUSPICIOUS_CONTENT,
        confidence: 0.9,
        metadata: {
          observed_action: 'kick',
          observed_action_by: 'bot',
          automatic_moderation_response: response,
        },
      });
      const service = buildService();
      expect(
        await service.dismissObservedDetection(
          'guild-close',
          'absent-user',
          event.id,
          { id: 'moderator' } as User,
          AdminActionType.DISMISS
        )
      ).toBe(true);
      const saved = await detectionEventsRepository.findById(event.id);
      expect(saved?.metadata).toMatchObject({
        observed_action: 'kick',
        observed_action_by: 'bot',
        automatic_response_resolved_by: 'moderator',
        automatic_response_resolved_at: expect.any(String),
        automatic_moderation_response: {
          ...response,
          attention: 'resolved',
          updatedAt: expect.any(String),
        },
      });
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
      expect(
        await service.dismissObservedDetection(
          'guild-close',
          'absent-user',
          event.id,
          { id: 'moderator' } as User,
          AdminActionType.DISMISS
        )
      ).toBe(false);
    }
  );

  it('terminal dismissal resolves a failed notify response', async () => {
    const { detectionEventsRepository } = getContext();

    const event = await detectionEventsRepository.create({
      server_id: 'guild-close',
      user_id: 'absent-user',
      detection_type: DetectionType.SUSPICIOUS_CONTENT,
      confidence: 0.9,
      metadata: {
        automatic_moderation_response: failedNotifyResponse(),
      },
    });
    expect(
      await buildService().dismissObservedDetection(
        'guild-close',
        'absent-user',
        event.id,
        { id: 'moderator' } as User,
        AdminActionType.DISMISS
      )
    ).toBe(true);
    expect((await detectionEventsRepository.findById(event.id))?.metadata).toMatchObject({
      automatic_moderation_response: { attention: 'resolved', outcome: 'failed' },
    });
  });

  it('rejects stale observed enforcement and case controls after response completion', async () => {
    const { serverRepository, detectionEventsRepository, userModerationService } = getContext();

    const member = buildMember('guild-closed-controls', 'user-closed-controls');
    const moderator = { id: 'moderator' } as User;
    await serverRepository.getOrCreateServer(member.guild.id);
    await serverRepository.updateSettings(member.guild.id, { observed_action_kick_enabled: true });
    const detection = await detectionEventsRepository.create({
      server_id: member.guild.id,
      user_id: member.id,
      detection_type: DetectionType.SUSPICIOUS_CONTENT,
      confidence: 0.9,
      metadata: {
        automatic_moderation_response: {
          action: 'notify',
          outcome: 'failed',
          attention: 'resolved',
          caseId: null,
          updatedAt: '2026-11-11T00:00:00.000Z',
          failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
        },
      },
    });
    const service = buildService();
    expect(await service.kickObservedDetection(member, detection.id, moderator, 'Review')).toBe(
      false
    );
    expect(await service.openObservedDetectionCase(member, detection.id, moderator)).toBe(false);
    expect(
      await service.dismissObservedDetection(
        member.guild.id,
        member.id,
        detection.id,
        moderator,
        AdminActionType.FALSE_POSITIVE
      )
    ).toBe(false);
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    expect((await detectionEventsRepository.findById(detection.id))?.metadata).not.toHaveProperty(
      'observed_action'
    );
  });

  it.each([false, true])(
    'opening a response alert transfers to its live case and preserves incomplete steps (failed=%s)',
    async (failed) => {
      const {
        verificationEventRepository,
        detectionEventsRepository,
        userModerationService,
        threadManager,
      } = getContext();

      const member = buildMember('guild-response-open', 'user-response-open');
      const moderator = { id: 'moderator' } as User;
      Object.defineProperty(verificationEventRepository, 'nextId', {
        value: () => 'c339ae64-cf09-4874-8174-0b0fb2490f4b',
      });
      const event = await detectionEventsRepository.create({
        server_id: member.guild.id,
        user_id: member.id,
        detection_type: DetectionType.SUSPICIOUS_CONTENT,
        confidence: 0.9,
        metadata: {
          automatic_moderation_response: failedNotifyResponse(),
        },
      });
      if (failed) {
        userModerationService.applyCaseRole.mockResolvedValue(false);
        threadManager.createVerificationThread.mockResolvedValue(null);
      }
      expect(await buildService().openObservedDetectionCase(member, event.id, moderator)).toBe(
        true
      );
      const owner = await verificationEventRepository.findActiveByUserAndServer(
        member.id,
        member.guild.id
      );
      expect(owner?.id).toBe('c339ae64-cf09-4874-8174-0b0fb2490f4b');
      expect((await detectionEventsRepository.findById(event.id))?.metadata).toMatchObject({
        automatic_moderation_response: { caseId: owner?.id, attention: 'required' },
      });
      if (!failed) {
        await buildService().openCaseForSuspiciousMessage(member, {
          label: 'SUSPICIOUS',
          confidence: 0.9,
          reasons: [],
          triggerSource: DetectionType.SUSPICIOUS_CONTENT,
          triggerContent: '',
          detectionEventId: event.id,
        });
        expect((await verificationEventRepository.findById(owner!.id))?.metadata).toMatchObject({
          automatic_moderation_response: { failures: [], attention: 'resolved' },
          action_failures: [],
        });
      }
      if (failed)
        expect(owner?.metadata).toMatchObject({
          automatic_moderation_response: {
            failures: expect.arrayContaining([
              { step: 'role', code: 'role_assignment_failed' },
              { step: 'thread', code: 'thread_creation_failed' },
            ]),
          },
        });
    }
  );

  it('auto-kicks high-confidence message detections only when message policy allows it', async () => {
    const {
      serverRepository,
      userModerationService,
      detectionEventsRepository,
      threadManager,
      adminActionService,
    } = getContext();

    const guildId = 'guild-auto-kick-message';
    const userId = 'user-auto-kick-message';
    const channelId = 'channel-1';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, channelId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        message_detection_auto_kick_enabled: true,
        auto_kick_min_confidence_threshold: 95,
      },
    });
    const botUser = { id: 'bot-1' } as User;
    const detectionResult: DetectionResult = buildDetection({
      confidence: 0.99,
      reasons: ['High-confidence scam content'],
      triggerContent: message.content,
    });

    userModerationService.kickUser.mockImplementationOnce(
      async (_member, _reason, _moderator, _id, lifecycle) => {
        await lifecycle?.beforeSend();
        const events = await detectionEventsRepository.findByServerAndUser(guildId, userId);
        expect(events[0].metadata?.automatic_moderation_response).toMatchObject({
          action: 'kick',
          outcome: 'pending',
        });
        await lifecycle?.acknowledged();
        return true;
      }
    );
    await expect(
      buildService({ user: botUser } as Client).handleSuspiciousMessage(
        member,
        detectionResult,
        message
      )
    ).resolves.toBe(true);

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expectKickWithLifecycle(member, botUser, detectionEvents[0].id);
    expect(detectionEvents[0].metadata?.automatic_moderation_response).toMatchObject({
      action: 'kick',
      outcome: 'kicked',
      attention: 'resolved',
    });
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
    expect(adminActionService.recordAction).toHaveBeenCalledWith(
      expect.objectContaining({
        server_id: guildId,
        user_id: userId,
        admin_id: 'bot-1',
        detection_event_id: detectionEvents[0].id,
        action_type: AdminActionType.KICK,
        new_status: VerificationStatus.KICKED,
      })
    );
  });

  it.each(['failed', 'unknown', 'kicked'] as const)(
    'does not replay automatic kick outcome %s',
    async (outcome) => {
      const { serverRepository, userModerationService, detectionEventsRepository } = getContext();

      const member = buildMember('guild-auto-replay', 'user-auto-replay');
      const message = buildMessage(member.guild.id, 'channel-1');
      await serverRepository.upsertByGuildId(member.guild.id, {
        settings: {
          message_detection_auto_kick_enabled: true,
          auto_kick_min_confidence_threshold: 95,
        },
      });
      const result: DetectionResult = buildDetection({
        confidence: 0.99,
        reasons: ['Suspicious content'],
        triggerContent: message.content,
      });
      userModerationService.kickUser.mockRejectedValueOnce(
        new KickExecutionError(
          outcome,
          outcome === 'kicked' ? 'persistence' : 'kick',
          new Error('interrupted')
        )
      );
      const service = buildService({ user: { id: 'bot-1' } } as Client);
      await expect(service.handleSuspiciousMessage(member, result, message)).rejects.toMatchObject({
        outcome,
      });
      const events = await detectionEventsRepository.findByServerAndUser(
        member.guild.id,
        member.id
      );
      expect(events[0].metadata?.automatic_moderation_response).toMatchObject({
        action: 'kick',
        outcome,
        attention: 'required',
      });
      await expect(service.handleSuspiciousMessage(member, result, message)).resolves.toBe(false);
      expect(userModerationService.kickUser).toHaveBeenCalledTimes(1);
    }
  );

  it('preserves acknowledged kick evidence when two outcome writes fail before recovery', async () => {
    const { serverRepository, userModerationService, detectionEventsRepository } = getContext();

    const member = buildMember('recovered-kick-guild', 'recovered-kick-user');
    await serverRepository.upsertByGuildId(member.guild.id, {
      settings: {
        message_detection_auto_kick_enabled: true,
        auto_kick_min_confidence_threshold: 95,
      },
    });
    const result: DetectionResult = buildDetection({ confidence: 0.99 });
    userModerationService.kickUser.mockImplementationOnce(
      async (_member, _reason, _actor, _id, lifecycle) => {
        await lifecycle?.beforeSend();
        await lifecycle?.acknowledged();
        return true;
      }
    );
    jest
      .spyOn(detectionEventsRepository, 'patchMetadata')
      .mockRejectedValueOnce(new Error('first outcome write unavailable'))
      .mockRejectedValueOnce(new Error('second outcome write unavailable'));
    const service = buildService({ user: { id: 'bot-1' } } as Client);
    await expect(service.handleSuspiciousMessage(member, result)).rejects.toMatchObject({
      outcome: 'kicked',
      step: 'persistence',
    });
    expect(
      (await detectionEventsRepository.findById(result.detectionEventId!))?.metadata
    ).toMatchObject({
      automatic_moderation_response: {
        action: 'kick',
        outcome: 'kicked',
        attention: 'required',
        failures: [{ step: 'persistence', code: 'persistence_failed' }],
      },
    });
    await expect(service.handleSuspiciousMessage(member, result)).resolves.toBe(false);
    expect(userModerationService.kickUser).toHaveBeenCalledTimes(1);
  });

  it('falls back to restriction when auto-kick confidence is below threshold', async () => {
    const { serverRepository, userModerationService, threadManager } = getContext();

    const guildId = 'guild-auto-kick-under-threshold';
    const userId = 'user-auto-kick-under-threshold';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, 'channel-1');
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        message_detection_auto_kick_enabled: true,
        auto_kick_min_confidence_threshold: 99,
      },
    });
    const detectionResult: DetectionResult = buildDetection({
      confidence: 0.98,
      reasons: ['Suspicious content'],
      triggerContent: message.content,
    });

    await buildService({ user: { id: 'bot-1' } } as Client).handleSuspiciousMessage(
      member,
      detectionResult,
      message
    );

    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
  });

  it('does not auto-kick on rejoin-after-kick context alone', async () => {
    const { serverRepository, userModerationService } = getContext();

    const guildId = 'guild-auto-kick-rejoin';
    const userId = 'user-auto-kick-rejoin';
    const member = buildMember(guildId, userId);
    await serverRepository.upsertByGuildId(guildId, {
      settings: {
        join_detection_auto_kick_enabled: true,
        auto_kick_min_confidence_threshold: 95,
      },
    });
    const detectionResult: DetectionResult = buildDetection({
      confidence: 1,
      reasons: ['Previously kicked from this server; review required on rejoin.'],
      triggerSource: DetectionType.REJOIN_AFTER_KICK,
      triggerContent: 'Rejoined after prior kick',
    });

    await buildService({ user: { id: 'bot-1' } } as Client).handleSuspiciousJoin(
      member,
      detectionResult
    );

    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
  });
});
