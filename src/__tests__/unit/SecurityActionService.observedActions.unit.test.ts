import { Message, User } from 'discord.js';
import { AdminActionType, DetectionType } from '../../repositories/types';
import {
  REPORT_REVIEW_THREAD_TYPE,
  VERIFICATION_THREAD_TYPE_METADATA_KEY,
} from '../../services/ThreadManager';
import { KickExecutionError } from '../../services/UserModerationService';
import { getVerificationActionFailures } from '../../utils/verificationActionFailures';
import { buildMember, setupSecurityActions } from './securityActionServiceTestHarness';

function observedReport(guildId: string, userId: string) {
  return {
    server_id: guildId,
    user_id: userId,
    detection_type: DetectionType.USER_REPORT,
    confidence: 1.0,
    reasons: ['Reported by user reporter-observed. Reason: suspicious DM'],
    detected_at: new Date(),
    metadata: { type: 'user_report', reporterId: 'reporter-observed', content: 'suspicious DM' },
  };
}

describe('SecurityActionService (unit)', () => {
  const {
    getContext,
    buildService,
    createSuspiciousDetection,
    createPendingCase,
    expectOnlyPendingCase,
  } = setupSecurityActions();

  it('opens and audits a case from an observed detection', async () => {
    const { serverRepository, userModerationService, adminActionService, notificationManager } =
      getContext();

    const guildId = 'guild-observed-open';
    const userId = 'user-observed-open';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    await serverRepository.getOrCreateServer(guildId);
    await serverRepository.updateSettings(guildId, { observed_action_kick_enabled: true });
    const detectionEvent = await createSuspiciousDetection(guildId, userId, {
      confidence: 0.88,
      metadata: { content: 'free discord nitro' },
    });

    await buildService().openObservedDetectionCase(member, detectionEvent.id, moderator);

    const pendingCase = await expectOnlyPendingCase(guildId, userId);
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expect(adminActionService.recordAction).toHaveBeenCalledWith(
      expect.objectContaining({
        detection_event_id: detectionEvent.id,
        verification_event_id: pendingCase.id,
        action_type: AdminActionType.OPEN_CASE,
      })
    );
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledWith(
      detectionEvent.id,
      'opened a verification case',
      moderator,
      AdminActionType.OPEN_CASE
    );
  });

  it('converts an observed alert notification into the case notification when opening a case', async () => {
    const { notificationManager, verificationEventRepository } = getContext();

    const guildId = 'guild-observed-adopt';
    const userId = 'user-observed-adopt';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    const detectionEvent = await createSuspiciousDetection(guildId, userId, {
      confidence: 0.88,
      metadata: {
        content: 'free discord nitro',
        gpt: {
          result: 'OK',
          confidence: 0.8,
          summary: 'No suspicious content found.',
          reason_codes: [],
          is_fallback: false,
        },
        jev: {
          result: 'SUSPICIOUS',
          suspicious_probability: 0.92,
          reason_codes: ['impersonation'],
          model: 'jev-test',
        },
        observed_notification_channel_id: 'alerts-channel',
        observed_notification_message_id: 'observed-message',
        observed_evidence_thread_id: 'observed-evidence-thread',
      },
    });
    notificationManager.upsertSuspiciousUserNotification.mockImplementation(
      async (_member, _detectionResult, verificationEvent) =>
        ({
          id: verificationEvent.notification_message_id ?? 'new-message',
          channelId: verificationEvent.notification_channel_id ?? 'new-channel',
        }) as Message
    );

    await buildService().openObservedDetectionCase(member, detectionEvent.id, moderator);

    const [verificationEvent] = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );
    expect(verificationEvent).toEqual(
      expect.objectContaining({
        notification_channel_id: 'alerts-channel',
        notification_message_id: 'observed-message',
        private_evidence_thread_id: 'observed-evidence-thread',
        metadata: expect.objectContaining({
          case_origin: 'observed_alert',
          observed_detection_event_id: detectionEvent.id,
        }),
      })
    );
    expect(notificationManager.markObservedDetectionActionTaken).not.toHaveBeenCalled();
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledWith(
      member,
      expect.objectContaining({
        gptAnalysis: expect.objectContaining({ result: 'OK' }),
        jevAnalysis: expect.objectContaining({
          result: 'SUSPICIOUS',
          reasonCodes: ['impersonation'],
        }),
      }),
      expect.anything(),
      undefined,
      null
    );
    expect(notificationManager.logActionToMessage).toHaveBeenCalledWith(
      expect.objectContaining({ notification_message_id: 'observed-message' }),
      AdminActionType.OPEN_CASE,
      moderator
    );
  });

  it('recreates missing threads for observed user reports as user-facing case threads', async () => {
    const { detectionEventsRepository, threadManager } = getContext();

    const guildId = 'guild-observed-report-open';
    const userId = 'user-observed-report-open';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    const detectionEvent = await detectionEventsRepository.create(observedReport(guildId, userId));
    const existingCase = await createPendingCase(guildId, userId, detectionEvent.id);

    await buildService().openObservedDetectionCase(member, detectionEvent.id, moderator);

    expect(threadManager.createReportReviewThread).not.toHaveBeenCalled();
    expect(threadManager.createVerificationThread).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ id: existingCase.id })
    );
  });

  it('does not action an already handled observed detection', async () => {
    const { verificationEventRepository, adminActionService, notificationManager } = getContext();

    const guildId = 'guild-observed-actioned';
    const userId = 'user-observed-actioned';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    const detectionEvent = await createSuspiciousDetection(guildId, userId, {
      confidence: 0.88,
      metadata: { observed_action: AdminActionType.DISMISS },
    });

    const opened = await buildService().openObservedDetectionCase(
      member,
      detectionEvent.id,
      moderator
    );

    expect(opened).toBe(false);
    expect(await verificationEventRepository.findByUserAndServer(userId, guildId)).toHaveLength(0);
    expect(adminActionService.recordAction).not.toHaveBeenCalled();
    expect(notificationManager.markObservedDetectionActionTaken).not.toHaveBeenCalled();
  });

  it('records false positive dismissal without opening a case', async () => {
    const {
      verificationEventRepository,
      adminActionService,
      detectionEventsRepository,
      notificationManager,
    } = getContext();

    const guildId = 'guild-observed-dismiss';
    const userId = 'user-observed-dismiss';
    const moderator = { id: 'admin-observed' } as User;
    const detectionEvent = await createSuspiciousDetection(guildId, userId, { confidence: 0.82 });

    await buildService().dismissObservedDetection(
      guildId,
      userId,
      detectionEvent.id,
      moderator,
      AdminActionType.FALSE_POSITIVE
    );

    const verificationEvents = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );
    expect(verificationEvents).toHaveLength(0);
    expect(adminActionService.recordAction).toHaveBeenCalledWith(
      expect.objectContaining({
        detection_event_id: detectionEvent.id,
        verification_event_id: null,
        action_type: AdminActionType.FALSE_POSITIVE,
      })
    );
    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(updatedDetection?.metadata).toMatchObject({
      observed_action: AdminActionType.FALSE_POSITIVE,
      observed_action_by: moderator.id,
      excluded_from_accounting: true,
      accounting_exclusion_scope: 'server',
      accounting_excluded_by: moderator.id,
      accounting_exclusion_reason: 'Marked false positive',
    });
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledWith(
      detectionEvent.id,
      'marked this detection as a false positive',
      moderator,
      AdminActionType.FALSE_POSITIVE
    );
  });

  it('kicks an observed detection while preserving observed action provenance', async () => {
    const {
      serverRepository,
      userModerationService,
      detectionEventsRepository,
      adminActionService,
      notificationManager,
    } = getContext();

    const guildId = 'guild-observed-kick';
    const userId = 'user-observed-kick';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    await serverRepository.getOrCreateServer(guildId);
    await serverRepository.updateSettings(guildId, { observed_action_kick_enabled: true });
    const detectionEvent = await createSuspiciousDetection(guildId, userId, { confidence: 0.82 });

    await expect(
      buildService().kickObservedDetection(
        member,
        detectionEvent.id,
        moderator,
        'Suspected compromised account'
      )
    ).resolves.toBe(true);

    expect(userModerationService.kickUser).toHaveBeenCalledWith(
      member,
      'Suspected compromised account',
      moderator,
      detectionEvent.id
    );
    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(updatedDetection?.metadata).toMatchObject({
      observed_action: AdminActionType.KICK,
      observed_action_by: moderator.id,
    });
    expect(adminActionService.recordAction).toHaveBeenCalledWith(
      expect.objectContaining({
        server_id: guildId,
        user_id: userId,
        detection_event_id: detectionEvent.id,
        action_type: AdminActionType.KICK,
        notes: 'Suspected compromised account',
      })
    );
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledWith(
      detectionEvent.id,
      'kicked this user',
      moderator,
      AdminActionType.KICK
    );
  });

  it('releases an observed kick claim when the kick service returns false', async () => {
    const {
      serverRepository,
      userModerationService,
      detectionEventsRepository,
      adminActionService,
      notificationManager,
    } = getContext();

    const guildId = 'guild-observed-kick-false';
    const userId = 'user-observed-kick-false';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    await serverRepository.getOrCreateServer(guildId);
    await serverRepository.updateSettings(guildId, { observed_action_kick_enabled: true });
    const detectionEvent = await createSuspiciousDetection(guildId, userId, { confidence: 0.82 });
    userModerationService.kickUser.mockResolvedValueOnce(false);

    await expect(
      buildService().kickObservedDetection(member, detectionEvent.id, moderator, 'Compromised')
    ).rejects.toThrow('Failed to kick user test-user#0001');

    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(updatedDetection?.metadata?.observed_action).toBeUndefined();
    expect(updatedDetection?.metadata?.observed_action_by).toBeUndefined();
    expect(adminActionService.recordAction).not.toHaveBeenCalled();
    expect(notificationManager.markObservedDetectionActionTaken).not.toHaveBeenCalled();
  });

  it.each(['kicked', 'unknown'] as const)(
    'does not release an acknowledged kick claim (%s)',
    async (outcome) => {
      const { serverRepository, userModerationService, detectionEventsRepository } = getContext();

      const member = buildMember('guild-claim', 'user-claim');
      await serverRepository.getOrCreateServer(member.guild.id);
      await serverRepository.updateSettings(member.guild.id, {
        observed_action_kick_enabled: true,
      });
      const detection = await createSuspiciousDetection(member.guild.id, member.id, {
        confidence: 0.99,
      });
      userModerationService.kickUser.mockRejectedValueOnce(
        new KickExecutionError(
          outcome,
          outcome === 'kicked' ? 'persistence' : 'kick',
          new Error('interrupted')
        )
      );
      const service = buildService();
      await expect(
        service.kickObservedDetection(member, detection.id, { id: 'moderator' } as User, 'reason')
      ).rejects.toMatchObject({ outcome });
      expect(
        (await detectionEventsRepository.findById(detection.id))?.metadata?.observed_action
      ).toBe(AdminActionType.KICK);
      await expect(
        service.kickObservedDetection(member, detection.id, { id: 'moderator' } as User, 'reason')
      ).resolves.toBe(false);
      expect(userModerationService.kickUser).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects observed kick before claiming metadata when policy is disabled', async () => {
    const { detectionEventsRepository, userModerationService, adminActionService } = getContext();

    const guildId = 'guild-observed-kick-disabled';
    const userId = 'user-observed-kick-disabled';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    const detectionEvent = await createSuspiciousDetection(guildId, userId, { confidence: 0.82 });

    await expect(
      buildService().kickObservedDetection(member, detectionEvent.id, moderator, 'Compromised')
    ).rejects.toThrow('Observed alert kick actions are disabled by server policy.');

    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(updatedDetection?.metadata?.observed_action).toBeUndefined();
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(adminActionService.recordAction).not.toHaveBeenCalled();
  });

  it('uses a verification thread when restricting an observed user report', async () => {
    const { detectionEventsRepository, threadManager, userModerationService, notificationManager } =
      getContext();

    const guildId = 'guild-observed-report-restrict';
    const userId = 'user-observed-report-restrict';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    const detectionEvent = await detectionEventsRepository.create(observedReport(guildId, userId));

    await buildService().restrictObservedDetection(member, detectionEvent.id, moderator);

    expect(threadManager.createReportReviewThread).not.toHaveBeenCalled();
    expect(threadManager.createVerificationThread).toHaveBeenCalled();
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledWith(
      detectionEvent.id,
      'opened a verification case',
      moderator,
      AdminActionType.OPEN_CASE
    );
  });

  it('preserves an observed open-case claim when case-role application returns false', async () => {
    const {
      userModerationService,
      detectionEventsRepository,
      adminActionService,
      notificationManager,
    } = getContext();

    const guildId = 'guild-observed-restrict-false';
    const userId = 'user-observed-restrict-false';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    const detectionEvent = await createSuspiciousDetection(guildId, userId, { confidence: 0.82 });
    userModerationService.applyCaseRole.mockResolvedValueOnce(false);

    await expect(
      buildService().restrictObservedDetection(member, detectionEvent.id, moderator)
    ).resolves.toBe(true);

    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(updatedDetection?.metadata).toMatchObject({
      observed_action: AdminActionType.OPEN_CASE,
      observed_action_by: moderator.id,
    });
    expect(adminActionService.recordAction).toHaveBeenCalledWith(
      expect.objectContaining({ action_type: AdminActionType.OPEN_CASE })
    );
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledWith(
      detectionEvent.id,
      'opened a verification case',
      moderator,
      AdminActionType.OPEN_CASE
    );
  });

  it('upgrades an existing report review thread when opening a case for a user report', async () => {
    const {
      detectionEventsRepository,
      verificationEventRepository,
      threadManager,
      userModerationService,
    } = getContext();

    const guildId = 'guild-observed-existing-report-restrict';
    const userId = 'user-observed-existing-report-restrict';
    const moderator = { id: 'admin-observed' } as User;
    const reporter = { id: 'reporter-observed' } as User;
    const member = buildMember(guildId, userId);
    const service = buildService();

    await service.handleUserReport(member, reporter, 'suspicious DM');
    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    const reportDetection = detectionEvents.find(
      (event) => event.detection_type === DetectionType.USER_REPORT
    );
    const reviewEvent = await createPendingCase(guildId, userId, reportDetection!.id);
    await verificationEventRepository.update(reviewEvent.id, {
      thread_id: 'review-thread-1',
      metadata: {
        [VERIFICATION_THREAD_TYPE_METADATA_KEY]: REPORT_REVIEW_THREAD_TYPE,
      },
    });
    threadManager.createVerificationThread.mockClear();

    await service.restrictObservedDetection(member, reportDetection!.id, moderator);

    expect(threadManager.createReportReviewThread).not.toHaveBeenCalled();
    expect(threadManager.createVerificationThread).toHaveBeenCalled();
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
  });

  it('opens an observed user report case even when the missing case thread cannot be recreated', async () => {
    const {
      detectionEventsRepository,
      threadManager,
      verificationEventRepository,
      userModerationService,
      notificationManager,
    } = getContext();

    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const guildId = 'guild-observed-report-restrict-thread-fails';
    const userId = 'user-observed-report-restrict-thread-fails';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    const detectionEvent = await detectionEventsRepository.create(observedReport(guildId, userId));
    const existingCase = await createPendingCase(guildId, userId, detectionEvent.id);
    threadManager.createVerificationThread.mockResolvedValue(null);

    try {
      await expect(
        buildService().restrictObservedDetection(member, detectionEvent.id, moderator)
      ).resolves.toBe(true);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    const updatedCase = await verificationEventRepository.findById(existingCase.id);
    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(threadManager.createVerificationThread).toHaveBeenCalled();
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expect(updatedCase?.thread_id).toBeNull();
    expect(getVerificationActionFailures(updatedCase?.metadata)).toEqual([
      expect.objectContaining({
        action: 'thread',
        message: 'thread_creation_failed',
      }),
    ]);
    expect(updatedDetection?.metadata).toMatchObject({
      observed_action: AdminActionType.OPEN_CASE,
      observed_action_by: moderator.id,
    });
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ triggerSource: DetectionType.USER_REPORT }),
      expect.objectContaining({ id: existingCase.id, thread_id: null }),
      undefined,
      null
    );
    expect(notificationManager.markObservedDetectionActionTaken).toHaveBeenCalledWith(
      detectionEvent.id,
      'opened a verification case',
      moderator,
      AdminActionType.OPEN_CASE
    );
  });

  it('releases an observed open-case claim when audit fails', async () => {
    const {
      adminActionService,
      detectionEventsRepository,
      userModerationService,
      notificationManager,
    } = getContext();

    const guildId = 'guild-observed-restrict-audit-fails';
    const userId = 'user-observed-restrict-audit-fails';
    const moderator = { id: 'admin-observed' } as User;
    const member = buildMember(guildId, userId);
    const detectionEvent = await createSuspiciousDetection(guildId, userId, { confidence: 0.82 });
    adminActionService.recordAction.mockRejectedValueOnce(new Error('DB unavailable'));

    await expect(
      buildService().restrictObservedDetection(member, detectionEvent.id, moderator)
    ).rejects.toThrow('DB unavailable');

    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expect(updatedDetection?.metadata?.observed_action).toBeUndefined();
    expect(updatedDetection?.metadata?.observed_action_by).toBeUndefined();
    expect(notificationManager.markObservedDetectionActionTaken).not.toHaveBeenCalled();
  });
});
