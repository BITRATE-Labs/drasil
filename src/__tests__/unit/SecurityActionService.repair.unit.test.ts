import { DetectionType, VerificationStatus } from '../../repositories/types';
import {
  REPORT_REVIEW_THREAD_TYPE,
  VERIFICATION_THREAD_TYPE_METADATA_KEY,
} from '../../services/ThreadManager';
import {
  getVerificationActionFailures,
  VERIFICATION_ACTION_FAILURES_METADATA_KEY,
} from '../../utils/verificationActionFailures';
import { buildMember, setupSecurityActions } from './securityActionServiceTestHarness';
import { type GuildMember } from 'discord.js';

describe('SecurityActionService (unit)', () => {
  const { getContext, buildService, createPendingCase } = setupSecurityActions();

  function expectCaseRepairUpdates(member: GuildMember, verificationEventId: string) {
    const { threadManager, notificationManager } = getContext();
    expect(threadManager.repairVerificationThread).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ id: verificationEventId, thread_id: 'thread-1' })
    );
    expect(notificationManager.updateNotificationButtons).toHaveBeenCalledWith(
      expect.objectContaining({ id: verificationEventId }),
      VerificationStatus.PENDING
    );
  }

  it.each([
    ['restrict', false],
    ['kick', false],
    ['restrict', true],
    ['kick', true],
  ] as const)(
    'refreshes repaired %s response steps without inventing enforcement success (snapshot only %s)',
    async (action, snapshotOnly) => {
      const { detectionEventsRepository, verificationEventRepository } = getContext();

      const member = buildMember('guild-repair-response', 'user-repair-response');
      const detection = await detectionEventsRepository.create({
        server_id: member.guild.id,
        user_id: member.id,
        detection_type: DetectionType.SUSPICIOUS_CONTENT,
        confidence: 0.9,
      });
      Object.defineProperty(verificationEventRepository, 'nextId', {
        value: () => 'c339ae64-cf09-4874-8174-0b0fb2490f4b',
      });
      const owner = await createPendingCase(member.guild.id, member.id, detection.id);
      const response = {
        action,
        outcome: action === 'kick' ? 'unknown' : 'case_opened',
        caseId: owner.id,
        attention: 'required',
        updatedAt: '2026-11-11T00:00:00.000Z',
        failures: [
          { step: 'role', code: 'role_assignment_failed' },
          { step: 'thread', code: 'thread_creation_failed' },
          { step: 'notification', code: 'notification_delivery_failed' },
          ...(action === 'kick' ? [{ step: 'kick', code: 'kick_outcome_unknown' }] : []),
        ],
      };
      await verificationEventRepository.patchMetadata(owner.id, {
        automatic_moderation_response: snapshotOnly
          ? {
              ...response,
              failures: response.failures.filter((failure) => failure.step !== 'thread'),
            }
          : response,
        action_failures: snapshotOnly
          ? []
          : [
              { action: 'case_role', message: 'role_assignment_failed', at: response.updatedAt },
              { action: 'thread', message: 'thread_creation_failed', at: response.updatedAt },
              {
                action: 'notification',
                message: 'notification_delivery_failed',
                at: response.updatedAt,
              },
            ],
      });
      await detectionEventsRepository.patchMetadata(detection.id, {
        automatic_moderation_response: {
          ...response,
          failures: [...response.failures, { step: 'persistence', code: 'persistence_failed' }],
        },
      });
      await buildService().repairActiveCase(member);
      const saved = await verificationEventRepository.findById(owner.id);
      const remaining = [
        { step: 'notification', code: 'notification_delivery_failed' },
        ...(action === 'kick' ? [{ step: 'kick', code: 'kick_outcome_unknown' }] : []),
      ];
      expect(saved?.metadata).toMatchObject({
        automatic_moderation_response: { outcome: response.outcome, failures: remaining },
      });
      expect((await detectionEventsRepository.findById(detection.id))?.metadata).toMatchObject({
        automatic_moderation_response: {
          outcome: response.outcome,
          failures: [...remaining, { step: 'persistence', code: 'persistence_failed' }],
        },
      });
    }
  );

  it('repairs an active restricted case thread and reapplies the case role', async () => {
    const { verificationEventRepository, serverMemberRepository, userModerationService } =
      getContext();

    const guildId = 'guild-case-repair';
    const userId = 'user-case-repair';
    const member = buildMember(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    verificationEvent.thread_id = 'thread-1';
    await verificationEventRepository.update(verificationEvent.id, verificationEvent);
    await serverMemberRepository.upsertMember(guildId, userId, {
      case_role_active: true,
      verification_status: VerificationStatus.PENDING,
    });

    const result = await buildService().repairActiveCase(member);

    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expectCaseRepairUpdates(member, verificationEvent.id);
    expect(result).toMatchObject({
      repaired: true,
      notificationReady: true,
      verificationEventId: verificationEvent.id,
      threadId: 'thread-1',
      userAdded: true,
      promptSent: true,
    });
  });

  it('clears repaired thread warnings and rebuilds the notification embed', async () => {
    const {
      detectionEventsRepository,
      verificationEventRepository,
      serverMemberRepository,
      notificationManager,
    } = getContext();

    const guildId = 'guild-case-repair-warning-clear';
    const userId = 'user-case-repair-warning-clear';
    const member = buildMember(guildId, userId);
    const detectionEvent = await detectionEventsRepository.create({
      server_id: guildId,
      user_id: userId,
      detection_type: DetectionType.NEW_ACCOUNT,
      confidence: 1,
      reasons: ['New Discord account'],
      detected_at: new Date(),
    });
    const verificationEvent = await createPendingCase(guildId, userId, detectionEvent.id);
    verificationEvent.thread_id = 'thread-1';
    verificationEvent.notification_message_id = 'notif-1';
    verificationEvent.metadata = {
      [VERIFICATION_ACTION_FAILURES_METADATA_KEY]: [
        {
          action: 'thread',
          message: 'thread_creation_failed',
          at: new Date().toISOString(),
        },
        {
          action: 'case_role',
          message: 'Role hierarchy issue',
          at: new Date().toISOString(),
        },
      ],
    };
    await verificationEventRepository.update(verificationEvent.id, verificationEvent);
    await serverMemberRepository.upsertMember(guildId, userId, {
      case_role_active: true,
      verification_status: VerificationStatus.PENDING,
    });

    const result = await buildService().repairActiveCase(member);
    const updatedCase = await verificationEventRepository.findById(verificationEvent.id);

    expect(result.repaired).toBe(true);
    expect(getVerificationActionFailures(updatedCase?.metadata)).toEqual([]);
    expect(notificationManager.updateNotificationButtons).toHaveBeenCalledWith(
      expect.objectContaining({
        id: verificationEvent.id,
        metadata: expect.objectContaining({
          [VERIFICATION_ACTION_FAILURES_METADATA_KEY]: [],
        }),
      }),
      VerificationStatus.PENDING
    );
    expect(notificationManager.upsertSuspiciousUserNotification).not.toHaveBeenCalled();
  });

  it('reports thread repair success when notification button update fails', async () => {
    const { verificationEventRepository, notificationManager } = getContext();

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const guildId = 'guild-case-repair-notification-fails';
    const userId = 'user-case-repair-notification-fails';
    const member = buildMember(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    verificationEvent.thread_id = 'thread-1';
    await verificationEventRepository.update(verificationEvent.id, verificationEvent);
    notificationManager.updateNotificationButtons.mockRejectedValueOnce(
      new Error('Missing Message')
    );

    try {
      const result = await buildService().repairActiveCase(member);

      expectCaseRepairUpdates(member, verificationEvent.id);
      expect(result).toMatchObject({
        repaired: true,
        notificationReady: false,
        verificationEventId: verificationEvent.id,
        threadId: 'thread-1',
        userAdded: true,
        promptSent: true,
      });
      expect(result.message).toContain('Notification buttons could not be updated automatically');
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to update notification for repaired case'),
        expect.any(Error)
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('records a thread warning when active case repair still cannot add the user', async () => {
    const { verificationEventRepository, threadManager, notificationManager } = getContext();

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const guildId = 'guild-case-repair-still-fails';
    const userId = 'user-case-repair-still-fails';
    const member = buildMember(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    verificationEvent.thread_id = 'thread-1';
    await verificationEventRepository.update(verificationEvent.id, verificationEvent);
    threadManager.repairVerificationThread.mockRejectedValueOnce(
      new Error('Failed to add flagged user to verification thread: Missing Access')
    );

    try {
      const result = await buildService().repairActiveCase(member);
      const updatedCase = await verificationEventRepository.findById(verificationEvent.id);

      expect(result).toMatchObject({
        repaired: false,
        verificationEventId: verificationEvent.id,
        threadId: null,
        userAdded: false,
      });
      expect(result.message).toContain('Check case warnings');
      expect(getVerificationActionFailures(updatedCase?.metadata)).toEqual([
        expect.objectContaining({
          action: 'thread',
          message: 'thread_creation_failed',
        }),
      ]);
      expect(notificationManager.updateNotificationButtons).toHaveBeenCalledWith(
        expect.objectContaining({
          id: verificationEvent.id,
          metadata: expect.objectContaining({
            [VERIFICATION_ACTION_FAILURES_METADATA_KEY]: [
              expect.objectContaining({ action: 'thread' }),
            ],
          }),
        }),
        VerificationStatus.PENDING
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('refreshes the latest resolved case notification from stored state', async () => {
    const { verificationEventRepository, notificationManager } = getContext();

    const member = buildMember('guild-1', 'user-refresh');
    const pendingEvent = await createPendingCase(member.guild.id, member.id);
    await verificationEventRepository.update(pendingEvent.id, {
      ...pendingEvent,
      notification_channel_id: 'channel-old',
      notification_message_id: 'message-old',
    });
    const latestEvent = await createPendingCase(member.guild.id, member.id);
    const verifiedEvent = await verificationEventRepository.update(latestEvent.id, {
      ...latestEvent,
      status: VerificationStatus.VERIFIED,
      resolved_by: 'admin-1',
      resolved_at: new Date('2026-06-12T15:04:12Z'),
      notification_channel_id: 'channel-new',
      notification_message_id: 'message-new',
    });

    const result = await buildService().refreshCaseNotification(member.guild.id, member.user);

    expect(result).toMatchObject({
      refreshed: true,
      verificationEventId: latestEvent.id,
      status: VerificationStatus.VERIFIED,
      notificationChannelId: 'channel-new',
      notificationMessageId: 'message-new',
    });
    expect(notificationManager.updateNotificationButtons).toHaveBeenCalledWith(
      verifiedEvent,
      VerificationStatus.VERIFIED
    );
  });

  it('does not refresh a case without a stored notification message', async () => {
    const { notificationManager } = getContext();

    const member = buildMember('guild-1', 'user-no-notification');
    const verificationEvent = await createPendingCase(member.guild.id, member.id);

    const result = await buildService().refreshCaseNotification(
      member.guild.id,
      member.user,
      verificationEvent.id
    );

    expect(result).toMatchObject({
      refreshed: false,
      verificationEventId: verificationEvent.id,
      status: VerificationStatus.PENDING,
      notificationMessageId: null,
    });
    expect(result.message).toContain('no stored notification message');
    expect(notificationManager.updateNotificationButtons).not.toHaveBeenCalled();
  });

  it('does not repair moderator-only report review threads as user-facing threads', async () => {
    const { verificationEventRepository, threadManager } = getContext();

    const guildId = 'guild-case-repair-report-review';
    const userId = 'user-case-repair-report-review';
    const member = buildMember(guildId, userId);
    const verificationEvent = await createPendingCase(guildId, userId);
    verificationEvent.thread_id = 'thread-1';
    verificationEvent.metadata = {
      [VERIFICATION_THREAD_TYPE_METADATA_KEY]: REPORT_REVIEW_THREAD_TYPE,
    };
    await verificationEventRepository.update(verificationEvent.id, verificationEvent);

    const result = await buildService().repairActiveCase(member);

    expect(threadManager.repairVerificationThread).not.toHaveBeenCalled();
    expect(result.repaired).toBe(false);
    expect(result.message).toContain('moderator-only report review thread');
  });
});
