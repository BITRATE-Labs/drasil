import { createTracingRecorder } from '../fakes/recordingTracing';
import { withObservation } from '../../observability/langfuse';
import { Client, Message } from 'discord.js';
import { SecurityActionService } from '../../services/SecurityActionService';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import {
  CaseContainmentStatus,
  CaseKind,
  DetectionType,
  VerificationStatus,
} from '../../repositories/types';
import { UserModerationService } from '../../services/UserModerationService';
import { NotificationPresentationBuilder } from '../../services/NotificationPresentationBuilder';
import { getVerificationActionFailures } from '../../utils/verificationActionFailures';
import type { IModerationQueueService } from '../../services/ModerationQueueService';
import {
  buildMember,
  buildMessage,
  buildDetection,
  setupSecurityActions,
  suspiciousMessage,
} from './securityActionServiceTestHarness';

describe('SecurityActionService (unit)', () => {
  const { getContext, realSetTimeout, buildService, createPendingCase, checkMessageDelivery } =
    setupSecurityActions();

  function expectRoleFailureInNotification() {
    const { threadManager, notificationManager } = getContext();
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(2);
    const notifiedVerificationEvent =
      notificationManager.upsertSuspiciousUserNotification.mock.calls[0][2];
    expect(getVerificationActionFailures(notifiedVerificationEvent.metadata)).toEqual([
      expect.objectContaining({ action: 'case_role', message: 'role_assignment_failed' }),
    ]);
  }

  it.each([false, true])(
    'preserves departure during evidence collection (terminal completion: %s)',
    async (resolveDuringDelivery) => {
      const {
        notificationManager,
        serverMemberRepository,
        verificationEventRepository,
        adminActionService,
        threadManager,
        gptService,
      } = getContext();

      const member = buildMember('guild-overlap', 'user-overlap');
      notificationManager.upsertSuspiciousUserNotification.mockResolvedValue({
        id: 'notif-1',
        channelId: 'admin-overlap',
      } as Message);
      const queue = {
        upsertCaseMirror: jest.fn().mockResolvedValue(undefined),
        deletePendingScreeningMember: jest.fn().mockResolvedValue(undefined),
      } as unknown as jest.Mocked<IModerationQueueService>;
      const moderation = new UserModerationService(
        serverMemberRepository,
        notificationManager,
        {
          assertSafeCaseRole: jest.fn(),
          getCaseRoleId: jest.fn(),
          assignCaseRole: jest.fn(),
          removeCaseRole: jest.fn(),
        },
        verificationEventRepository,
        adminActionService,
        threadManager,
        undefined,
        undefined,
        queue
      );
      let entered!: () => void;
      const collecting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let resume!: () => void;
      const collected = new Promise<void>((resolve) => {
        resume = resolve;
      });
      gptService.describeProfileImages.mockImplementationOnce(async () => {
        entered();
        await collected;
        return null;
      });
      const service = buildService({} as Client, { moderationQueueService: queue });
      const opening = service.handleSuspiciousMessage(member, {
        label: 'SUSPICIOUS',
        confidence: 0.9,
        reasons: ['Suspicious content'],
        triggerSource: DetectionType.SUSPICIOUS_CONTENT,
        triggerContent: 'test message',
      });
      await collecting;
      const [event] = await verificationEventRepository.findByUserAndServer(
        member.id,
        member.guild.id
      );
      await verificationEventRepository.patchMetadata(event.id, {
        support_thread_reminder: { reminderCount: 1, lastReminderAt: '2026-10-14T12:00:00Z' },
        active_moderation_operation: { kind: 'ban', operation_id: 'operation-overlap' },
      });
      await verificationEventRepository.update(event.id, {
        case_kind: CaseKind.COMPROMISED_ACCOUNT,
        containment_status: CaseContainmentStatus.IN_PROGRESS,
        quarantine_attempt_id: 'case-terminal-action:overlap',
      });
      expect(await moderation.recordMemberLeftGuild(member)).toBe(1);
      const evidenceThread = await threadManager.createPrivateEvidenceThread.mock.results[0].value;
      evidenceThread.send.mockImplementationOnce(async () => {
        if (resolveDuringDelivery) {
          await verificationEventRepository.update(
            event.id,
            { status: VerificationStatus.BANNED, resolved_by: 'moderator-overlap' },
            { allowQuarantineOverride: true }
          );
        } else {
          // Delivery itself can overlap a newer owned patch after evidence was saved.
          await verificationEventRepository.patchMetadata(event.id, { delivery_overlap: true });
        }
        return { id: 'evidence-message-overlap' };
      });
      resume();
      await expect(opening).resolves.toBe(true);
      const latest = await verificationEventRepository.findById(event.id);
      expect(latest).toMatchObject({
        status: resolveDuringDelivery ? VerificationStatus.BANNED : VerificationStatus.PENDING,
        metadata: {
          membership_state: 'left_or_removed',
          member_left_at: expect.any(String),
          support_thread_reminder: { reminderCount: 1, lastReminderAt: '2026-10-14T12:00:00Z' },
          active_moderation_operation: { kind: 'ban', operation_id: 'operation-overlap' },
          evidence_bundle: expect.any(Object),
        },
      });
      if (!resolveDuringDelivery)
        expect(latest).toMatchObject({
          containment_status: CaseContainmentStatus.IN_PROGRESS,
          quarantine_attempt_id: 'case-terminal-action:overlap',
        });
      expect(notificationManager.upsertSuspiciousUserNotification.mock.calls.at(-1)?.[2]).toEqual(
        latest
      );
      expect(queue.upsertCaseMirror.mock.calls.at(-1)?.[0]).toEqual(latest);
      if (!resolveDuringDelivery && latest) {
        const presentation = new NotificationPresentationBuilder();
        const labels = presentation
          .createAdminNotificationActionRows(member.id, {
            verificationStatus: latest.status,
            caseMembershipState: presentation.getCaseMembershipState(latest),
          })
          .flatMap((row) =>
            row.components.map((button) => ('label' in button.data ? button.data.label : undefined))
          );
        expect(labels).toEqual(expect.arrayContaining(['Ban by ID...', 'Close']));
        expect(labels).not.toContain('Verify');
      }
    }
  );

  it('clears an old case image description when current-image enrichment is unavailable', async () => {
    const { detectionEventsRepository, verificationEventRepository, gptService } = getContext();

    const member = buildMember('guild-evidence', 'target');
    const detection = await detectionEventsRepository.create({
      server_id: member.guild.id,
      user_id: member.id,
      detection_type: DetectionType.USER_REPORT,
      confidence: 1,
    });
    const event = await createPendingCase(member.guild.id, member.id, detection.id);
    await verificationEventRepository.patchMetadata(event.id, {
      profile_assets: { avatar_url: 'https://example.test/previous.png' },
      profile_image_description: {
        summary: 'Previous avatar',
        analyzed_image_count: 1,
        model: 'stored',
        prompt_version: 'v1',
        is_fallback: false,
      },
    });
    gptService.describeProfileImages.mockRejectedValueOnce(new Error('description unavailable'));
    const service = buildService() as unknown as {
      sendCaseEvidenceBundle: SecurityActionService['sendCaseEvidenceBundle'];
    };
    await service.sendCaseEvidenceBundle(
      { send: jest.fn().mockResolvedValue({ id: 'evidence' }) } as never,
      member,
      event,
      {
        label: 'SUSPICIOUS',
        confidence: 1,
        reasons: [],
        triggerSource: DetectionType.USER_REPORT,
        triggerContent: 'Report evidence',
      }
    );
    expect((await verificationEventRepository.findById(event.id))?.metadata).toMatchObject({
      profile_image_description: null,
      profile_assets: { avatar_url: member.displayAvatarURL({ size: 256 }) },
    });
  });

  it('captures the visible server avatar for case evidence and skips invalid image lengths', async () => {
    const { fetchSpy, threadManager, verificationEventRepository, gptService } = getContext();

    const guildId = 'guild-avatar-evidence';
    const userId = 'user-avatar-evidence';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, 'channel-1');
    const detectionResult: DetectionResult = suspiciousMessage(message);
    const arrayBuffer = jest.fn().mockResolvedValue(new Uint8Array([1, 2, 3, 4]).buffer);
    const evidenceThread = {
      id: 'evidence-avatar',
      url: 'https://discord.com/channels/evidence-avatar',
      send: jest.fn().mockResolvedValue({ id: 'evidence-message-avatar' }),
    };
    const fetchedUser = {
      ...member.user,
      avatar: 'global-avatar-hash',
      displayAvatarURL: jest.fn(() => 'https://cdn.discordapp.com/global-avatar.png'),
    };
    (member as unknown as { avatar: string }).avatar = 'guild-avatar-hash';
    (member as unknown as { avatarURL: jest.Mock }).avatarURL = jest.fn(
      () => 'https://cdn.discordapp.com/server-avatar.png'
    );
    (member as unknown as { displayAvatarURL: jest.Mock }).displayAvatarURL = jest.fn(
      () => 'https://cdn.discordapp.com/visible-avatar.png'
    );
    (member.client.users.fetch as jest.Mock).mockResolvedValue(fetchedUser);
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      headers: { get: jest.fn().mockReturnValue('invalid-length') },
      arrayBuffer,
    } as unknown as Response);
    threadManager.createPrivateEvidenceThread.mockResolvedValueOnce(evidenceThread as any);

    await expect(
      buildService().handleSuspiciousMessage(member, detectionResult, message)
    ).resolves.toBe(true);

    const verificationEvents = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );
    expect(verificationEvents).toHaveLength(1);
    expect(verificationEvents[0].metadata).toEqual(
      expect.objectContaining({
        profile_assets: expect.objectContaining({
          avatar_url: 'https://cdn.discordapp.com/visible-avatar.png',
          avatar_hash: 'global-avatar-hash',
          avatar_is_default: false,
          guild_avatar_url: 'https://cdn.discordapp.com/server-avatar.png',
          guild_avatar_hash: 'guild-avatar-hash',
        }),
      })
    );
    expect(
      (verificationEvents[0].metadata as any).profile_assets.avatar_byte_sha256
    ).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://cdn.discordapp.com/visible-avatar.png',
      expect.any(Object)
    );
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(verificationEvents[0].metadata).toEqual(
      expect.objectContaining({
        profile_image_description: {
          summary: 'Profile images contain **mountains**, ||stars||, and ~~clouds~~.',
          analyzed_image_count: 1,
          model: 'gpt-5.4-mini',
          prompt_version: 'profile-image-description-v2',
          is_fallback: false,
        },
      })
    );
    expect(gptService.describeProfileImages).toHaveBeenCalledWith(
      expect.objectContaining({
        avatarUrl: 'https://cdn.discordapp.com/visible-avatar.png',
        avatarIsDefault: false,
      })
    );
    expect(evidenceThread.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          '- Avatar URL: https://cdn.discordapp.com/visible-avatar.png'
        ),
      })
    );
    expect(evidenceThread.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          'Profile image description: Profile images contain \\*\\*mountains\\*\\*, \\|\\|stars\\|\\|, and \\~\\~clouds\\~\\~.\n\n'
        ),
      })
    );
    expect(evidenceThread.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          '- Server avatar URL: https://cdn.discordapp.com/server-avatar.png'
        ),
      })
    );
  });

  it('continues case notification when automatic restriction fails', async () => {
    const { serverMemberRepository, userModerationService } = getContext();

    const guildId = 'guild-restrict-fails';
    const userId = 'user-restrict-fails';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, 'channel-1');
    await serverMemberRepository.upsertMember(guildId, userId, {
      case_role_active: true,
      verification_status: VerificationStatus.PENDING,
    });
    userModerationService.applyCaseRole.mockRejectedValueOnce(new Error('Missing Permissions'));

    await checkMessageDelivery(member, message, (delivery) => expect(delivery).resolves.toBe(true));

    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expectRoleFailureInNotification();

    const serverMember = await serverMemberRepository.findByServerAndUser(guildId, userId);
    expect(serverMember?.case_role_active).toBe(true);
    expect(serverMember?.verification_status).toBe(VerificationStatus.PENDING);
  });

  it('continues independent delivery but propagates required attention persistence failure', async () => {
    const { userModerationService, verificationEventRepository } = getContext();

    const guildId = 'guild-restrict-record-fails';
    const userId = 'user-restrict-record-fails';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, 'channel-1');
    userModerationService.applyCaseRole.mockRejectedValueOnce(new Error('Missing Permissions'));
    const patchMetadata = verificationEventRepository.patchMetadata.bind(
      verificationEventRepository
    );
    jest
      .spyOn(verificationEventRepository, 'patchMetadata')
      .mockImplementation(async (id, patch, options) => {
        if ('action_failures' in patch) throw new Error('DB down');
        return patchMetadata(id, patch, options);
      });

    await checkMessageDelivery(member, message, (delivery) =>
      expect(delivery).rejects.toThrow('DB down')
    );

    expectRoleFailureInNotification();
  });

  it('continues case notification when verification thread creation fails', async () => {
    const { threadManager, userModerationService, notificationManager } = getContext();

    const guildId = 'guild-thread-fails';
    const userId = 'user-thread-fails';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, 'channel-1');
    threadManager.createVerificationThread.mockRejectedValueOnce(new Error('Missing Access'));

    await checkMessageDelivery(member, message, (delivery) => expect(delivery).resolves.toBe(true));

    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(2);

    const notifiedVerificationEvent =
      notificationManager.upsertSuspiciousUserNotification.mock.calls[0][2];
    expect(getVerificationActionFailures(notifiedVerificationEvent.metadata)).toEqual([
      expect.objectContaining({ action: 'thread', message: 'thread_creation_failed' }),
    ]);
  });

  it.each([
    'membership_screening_pending',
    'parent_channel_access_denied',
    'parent_channel_access_pending',
    'parent_channel_access_unverified',
    'missing_permissions',
    'missing_access',
  ])('preserves the safe thread repair code %s through case creation', async (code) => {
    const { threadManager, verificationEventRepository } = getContext();

    const member = buildMember('safe-thread-guild', 'safe-thread-user');
    const detection: DetectionResult = buildDetection({ confidence: 0.9 });
    threadManager.createVerificationThread.mockRejectedValueOnce(
      Object.assign(new Error('PRIVATE_PROVIDER_SENTINEL'), { code })
    );
    await buildService().handleSuspiciousMessage(member, detection);
    const owner = await verificationEventRepository.findActiveByUserAndServer(
      member.id,
      member.guild.id
    );
    expect(getVerificationActionFailures(owner?.metadata)).toEqual([
      expect.objectContaining({ action: 'thread', message: code }),
    ]);
    const embed = new NotificationPresentationBuilder().createSuspiciousUserEmbed(
      member,
      detection,
      owner!,
      [],
      undefined
    );
    expect(JSON.stringify(embed.toJSON())).not.toContain('PRIVATE_PROVIDER_SENTINEL');
    expect(JSON.stringify(owner?.metadata)).not.toContain('PRIVATE_PROVIDER_SENTINEL');
    threadManager.repairVerificationThread.mockRejectedValueOnce(
      Object.assign(new Error('PRIVATE_PROVIDER_SENTINEL'), { code })
    );
    const repair = await buildService().repairActiveCase(member);
    expect(repair.repaired).toBe(false);
    expect(repair.message).not.toContain('PRIVATE_PROVIDER_SENTINEL');
    expect(
      getVerificationActionFailures(
        (await verificationEventRepository.findById(owner!.id))?.metadata
      )
    ).toEqual([expect.objectContaining({ action: 'thread', message: code })]);
  });

  it.each(['captcha_read', 'notification_link', 'case_reload'] as const)(
    'records %s as persistence failure while retaining delivered notification and evidence',
    async (operation) => {
      const {
        notificationManager,
        verificationEventRepository,
        detectionEventsRepository,
        threadManager,
      } = getContext();

      const member = buildMember('persistence-guild', 'persistence-user');
      const detection: DetectionResult = buildDetection({ confidence: 0.9 });
      const service = buildService();
      const error = new Error('PRIVATE_PROVIDER_SENTINEL');
      const diagnostics = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const delivered = { id: 'delivered-notification', channelId: 'delivered-channel' } as Message;
      notificationManager.upsertSuspiciousUserNotification.mockResolvedValue(delivered);
      if (operation === 'captcha_read') {
        Object.assign(service, {
          captchaChallengeService: { findByCaseId: jest.fn().mockRejectedValue(error) },
        });
      } else if (operation === 'notification_link') {
        const update = verificationEventRepository.update.bind(verificationEventRepository);
        let failed = false;
        jest.spyOn(verificationEventRepository, 'update').mockImplementation(async (id, data) => {
          if (!failed && data.notification_message_id) {
            failed = true;
            throw error;
          }
          return update(id, data);
        });
      } else {
        const find = verificationEventRepository.findById.bind(verificationEventRepository);
        let failed = false;
        jest.spyOn(verificationEventRepository, 'findById').mockImplementation(async (id) => {
          if (
            !failed &&
            notificationManager.upsertSuspiciousUserNotification.mock.calls.length > 0
          ) {
            failed = true;
            throw error;
          }
          return find(id);
        });
      }
      try {
        await expect(service.handleSuspiciousMessage(member, detection)).resolves.toBe(true);
        const owner = await verificationEventRepository.findActiveByUserAndServer(
          member.id,
          member.guild.id
        );
        expect(owner?.notification_message_id).toBe(
          operation === 'captcha_read' ? null : delivered.id
        );
        expect(getVerificationActionFailures(owner?.metadata)).toEqual([
          expect.objectContaining({ action: 'persistence', message: 'persistence_failed' }),
        ]);
        expect(
          (await detectionEventsRepository.findById(detection.detectionEventId!))?.metadata
        ).toMatchObject({
          automatic_moderation_response: {
            action: 'restrict',
            outcome: 'case_opened',
            failures: [{ step: 'persistence', code: 'persistence_failed' }],
          },
        });
        expect(threadManager.createPrivateEvidenceThread).toHaveBeenCalledTimes(
          operation === 'captcha_read' ? 0 : 1
        );
        if (operation !== 'captcha_read') {
          const secondEvent = notificationManager.upsertSuspiciousUserNotification.mock.calls[1][2];
          expect(secondEvent.notification_message_id).toBe(delivered.id);
        } else {
          expect(notificationManager.upsertSuspiciousUserNotification).not.toHaveBeenCalled();
        }
        expect(JSON.stringify(owner?.metadata)).not.toContain('PRIVATE_PROVIDER_SENTINEL');
        expect(diagnostics).toHaveBeenCalledWith(
          'Case action failed',
          expect.objectContaining({
            operation,
            code: 'persistence_failed',
            case_id: owner?.id,
          })
        );
        expect(JSON.stringify(diagnostics.mock.calls)).not.toContain('PRIVATE_PROVIDER_SENTINEL');
      } finally {
        diagnostics.mockRestore();
      }
    }
  );

  it.each(['repair', 'reload'] as const)(
    'retains safe diagnostics when delayed repair fails during %s',
    async (stage) => {
      const { threadManager, verificationEventRepository } = getContext();

      jest.useFakeTimers();
      const diagnostics = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const member = buildMember('delayed-diagnostics-guild', 'delayed-diagnostics-user');
        const detection: DetectionResult = buildDetection({ confidence: 0.9 });
        threadManager.createVerificationThread.mockRejectedValueOnce(new Error('Initial failure'));
        await buildService().handleSuspiciousMessage(member, detection);
        const error = Object.assign(new Error('PRIVATE_PROVIDER_SENTINEL'), {
          code: 'membership_screening_pending',
        });
        if (stage === 'repair') {
          threadManager.repairVerificationThread.mockRejectedValueOnce(error);
        } else {
          threadManager.repairVerificationThread.mockImplementationOnce(async () => {
            jest.spyOn(verificationEventRepository, 'findById').mockRejectedValueOnce(error);
            return {
              threadId: 'thread-1',
              threadCreated: false,
              userAdded: true,
              promptSent: true,
              promptAlreadyPresent: false,
            };
          });
        }
        await jest.advanceTimersByTimeAsync(70_000);
        const owner = await verificationEventRepository.findActiveByUserAndServer(
          member.id,
          member.guild.id
        );
        expect(getVerificationActionFailures(owner?.metadata)).toEqual(
          expect.arrayContaining([
            expect.objectContaining(
              stage === 'repair'
                ? { action: 'thread', message: 'membership_screening_pending' }
                : { action: 'persistence', message: 'persistence_failed' }
            ),
          ])
        );
        expect(JSON.stringify(owner?.metadata)).not.toContain('PRIVATE_PROVIDER_SENTINEL');
      } finally {
        diagnostics.mockRestore();
        jest.useRealTimers();
      }
    }
  );

  it('retries failed verification thread setup after Discord propagation delay', async () => {
    const { threadManager, notificationManager } = getContext();

    jest.useFakeTimers();
    const guildId = 'guild-thread-delayed-repair';
    const userId = 'user-thread-delayed-repair';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, 'channel-1');
    threadManager.createVerificationThread.mockRejectedValueOnce(new Error('Missing Access'));

    const detectionResult: DetectionResult = suspiciousMessage(message);

    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(
        buildService().handleSuspiciousMessage(member, detectionResult, message)
      ).resolves.toBe(true);

      expect(threadManager.repairVerificationThread).not.toHaveBeenCalled();
      expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(69_999);
      expect(threadManager.repairVerificationThread).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(1);

      expect(threadManager.repairVerificationThread).toHaveBeenCalledWith(
        member,
        expect.objectContaining({ server_id: guildId, user_id: userId })
      );
      expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(4);
      const refreshedVerificationEvent =
        notificationManager.upsertSuspiciousUserNotification.mock.calls[
          notificationManager.upsertSuspiciousUserNotification.mock.calls.length - 1
        ][2];
      expect(getVerificationActionFailures(refreshedVerificationEvent.metadata)).toEqual([]);
    } finally {
      consoleErrorSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('starts delayed repair in a fresh case session after the original workflow ends', async () => {
    const { threadManager, verificationEventRepository } = getContext();

    const recorder = createTracingRecorder();
    const previousEnvironment = process.env.LANGFUSE_TRACING_ENVIRONMENT;
    process.env.LANGFUSE_TRACING_ENVIRONMENT = 'development';
    const timerSpy = jest
      .spyOn(global, 'setTimeout')
      .mockImplementation((callback, delay, ...args) =>
        realSetTimeout(callback, delay === 70_000 ? 5 : delay, ...args)
      );
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const member = buildMember('synthetic-guild', 'synthetic-user');
      const message = buildMessage(member.guild.id, 'synthetic-channel');
      threadManager.createVerificationThread.mockRejectedValueOnce(new Error('Missing Access'));
      // Initial evidence thread fails; delayed repair creates and delivers it later.
      threadManager.createPrivateEvidenceThread.mockRejectedValueOnce(new Error('Unavailable'));
      const service = buildService();
      await withObservation('initial-detection', 'chain', () =>
        service.handleSuspiciousMessage(
          member,
          {
            label: 'SUSPICIOUS',
            confidence: 0.9,
            reasons: ['Synthetic evidence'],
            triggerSource: DetectionType.SUSPICIOUS_CONTENT,
            triggerContent: message.content,
          },
          message
        )
      );
      const original = recorder.spans.find((span) => span.name === 'initial-detection');
      const cases = await verificationEventRepository.findByUserAndServer(
        member.id,
        member.guild.id
      );
      expect(cases).toHaveLength(1);
      await new Promise<void>((resolve) => realSetTimeout(resolve, 30));
      const evidence = recorder.spans.find((span) => span.name === 'case-evidence');
      expect(evidence).toBeDefined();
      expect(evidence?.spanContext().traceId).not.toBe(original?.spanContext().traceId);
      const repair = recorder.spans.find((span) => span.name === 'case-repair');
      expect(repair?.attributes['session.id']).toBe(`development:case:${cases[0].id}`);
      expect(evidence?.parentSpanContext?.spanId).toBe(repair?.spanContext().spanId);
      expect(threadManager.repairVerificationThread).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
      timerSpy.mockRestore();
      if (previousEnvironment === undefined) delete process.env.LANGFUSE_TRACING_ENVIRONMENT;
      else process.env.LANGFUSE_TRACING_ENVIRONMENT = previousEnvironment;
      await recorder.shutdown();
    }
  });
});
