import {
  readAutomaticModerationResponse,
  type AutomaticModerationResponse,
} from '@drasil/application';
import { Client, Message } from 'discord.js';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import {
  CaseAttentionState,
  DetectionType,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { KickExecutionError } from '../../services/UserModerationService';
import { getVerificationActionFailures } from '../../utils/verificationActionFailures';
import type { IModerationQueueService } from '../../services/ModerationQueueService';
import {
  buildMember,
  buildDetection,
  setupSecurityActions,
} from './securityActionServiceTestHarness';

describe('SecurityActionService (unit)', () => {
  const { getContext, buildService, enableAutomaticKicks } = setupSecurityActions();

  it('persists detection-owned restriction attention when the case is parked during follow-up', async () => {
    const {
      notificationManager,
      verificationEventRepository,
      detectionEventsRepository,
      userModerationService,
    } = getContext();

    const member = buildMember('parked-follow-up-guild', 'parked-follow-up-user');
    const detection: DetectionResult = buildDetection();
    notificationManager.upsertSuspiciousUserNotification.mockImplementation(
      async (_member, _detection, owner) => {
        await verificationEventRepository.update(owner.id, {
          attention_state: CaseAttentionState.PARKED,
          parked_at: new Date(),
          parked_by: 'moderator',
        });
        return null;
      }
    );
    const mirror = jest.fn().mockResolvedValue(undefined);
    const observed = jest.fn().mockResolvedValue(undefined);
    const service = buildService({} as Client, {
      moderationQueueService: {
        upsertCaseMirror: mirror,
        upsertObservedAlertMirrorById: observed,
      } as unknown as IModerationQueueService,
    });
    await expect(service.handleSuspiciousMessage(member, detection)).resolves.toBe(true);
    const event = await detectionEventsRepository.findById(detection.detectionEventId!);
    const owner = await verificationEventRepository.findById(event!.latest_verification_event_id!);
    expect(owner).toMatchObject({
      status: VerificationStatus.PENDING,
      attention_state: CaseAttentionState.PARKED,
    });
    expect(event?.metadata).toMatchObject({
      automatic_moderation_response: {
        action: 'restrict',
        outcome: 'case_opened',
        caseId: null,
        attention: 'required',
        failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
      },
    });
    expect(owner?.metadata).toMatchObject({ automatic_moderation_response: { caseId: null } });
    expect(observed).toHaveBeenCalledWith(event!.id);
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
  });

  it.each(['role', 'thread', 'notification'] as const)(
    'persists one case-owned response when %s fails',
    async (step) => {
      const {
        userModerationService,
        threadManager,
        notificationManager,
        detectionEventsRepository,
        verificationEventRepository,
        serverMemberRepository,
      } = getContext();

      const member = buildMember('failure-guild', 'failure-user');
      const detection: DetectionResult = buildDetection();
      if (step === 'role')
        userModerationService.applyCaseRole.mockRejectedValue(new Error('private error'));
      if (step === 'thread')
        threadManager.createVerificationThread.mockRejectedValue(new Error('private error'));
      if (step === 'notification')
        notificationManager.upsertSuspiciousUserNotification.mockResolvedValue(null);
      const service = buildService();
      const mirror = jest.fn().mockResolvedValue(undefined);
      (service as any).moderationQueueService = {
        upsertCaseMirror: mirror,
        upsertObservedAlertMirrorById: jest.fn(),
      };
      await expect(service.handleSuspiciousMessage(member, detection)).resolves.toBe(true);
      const event = await detectionEventsRepository.findById(detection.detectionEventId!);
      const owner = await verificationEventRepository.findActiveByUserAndServer(
        member.id,
        member.guild.id
      );
      expect(event?.metadata).toMatchObject({
        automatic_moderation_response: {
          action: 'restrict',
          outcome: 'case_opened',
          attention: 'required',
          caseId: owner?.id,
          failures: [expect.objectContaining({ step })],
        },
      });
      expect(JSON.stringify(event?.metadata)).not.toContain('private error');
      expect(mirror).toHaveBeenCalled();
      expect(notificationManager.upsertObservedDetectionNotification).not.toHaveBeenCalled();
      if (step === 'role') expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
      if (step === 'thread')
        expect(
          (await serverMemberRepository.findByServerAndUser(member.guild.id, member.id))
            ?.case_role_active
        ).toBe(true);
    }
  );

  it.each([false, true])(
    'retains evidence-thread and subsequent notification failures (first failure write unavailable: %s)',
    async (writeUnavailable) => {
      const {
        threadManager,
        notificationManager,
        verificationEventRepository,
        detectionEventsRepository,
      } = getContext();

      const member = buildMember('combined-failure-guild', 'combined-failure-user');
      const detection: DetectionResult = buildDetection();
      threadManager.createPrivateEvidenceThread.mockRejectedValueOnce(
        new Error('evidence unavailable')
      );
      notificationManager.upsertSuspiciousUserNotification
        .mockResolvedValueOnce({ id: 'first-notification' } as Message)
        .mockRejectedValueOnce(new Error('notification unavailable'));
      if (writeUnavailable) {
        const patchMetadata = verificationEventRepository.patchMetadata.bind(
          verificationEventRepository
        );
        let failed = false;
        jest
          .spyOn(verificationEventRepository, 'patchMetadata')
          .mockImplementation(async (id, patch, options) => {
            if (!failed && 'action_failures' in patch) {
              failed = true;
              throw new Error('metadata unavailable');
            }
            return patchMetadata(id, patch, options);
          });
      }
      const service = buildService();
      (service as any).moderationQueueService = {
        upsertCaseMirror: jest.fn(),
        upsertObservedAlertMirrorById: jest.fn(),
      };
      await expect(service.handleSuspiciousMessage(member, detection)).resolves.toBe(true);
      const owner = await verificationEventRepository.findActiveByUserAndServer(
        member.id,
        member.guild.id
      );
      expect(getVerificationActionFailures(owner?.metadata)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: 'private_evidence_thread',
            message: 'thread_creation_failed',
          }),
          expect.objectContaining({
            action: 'notification',
            message: 'notification_delivery_failed',
          }),
        ])
      );
      expect(
        (await detectionEventsRepository.findById(detection.detectionEventId!))?.metadata
      ).toMatchObject({
        automatic_moderation_response: {
          failures: [
            { step: 'notification', code: 'notification_delivery_failed' },
            { step: 'thread', code: 'thread_creation_failed' },
          ],
        },
      });
    }
  );

  it.each(['kick', 'persistence', 'combined'] as const)(
    'preserves case-owned %s failures without inventing notification failure',
    async (kind) => {
      const { verificationEventRepository } = getContext();

      const member = buildMember('owned-failure-guild', 'owned-failure-user');
      const owner = await verificationEventRepository.createFromDetection(
        null,
        member.guild.id,
        member.id,
        VerificationStatus.PENDING,
        {
          action_failures: [
            { action: 'thread', message: 'thread_creation_failed', at: '2026-11-11T00:00:00Z' },
          ],
        }
      );
      const detection: DetectionResult = buildDetection({ confidence: 0.9 });
      const failures: AutomaticModerationResponse['failures'] =
        kind === 'kick'
          ? [{ step: 'kick', code: 'kick_rejected' }]
          : kind === 'persistence'
            ? [{ step: 'persistence', code: 'persistence_failed' }]
            : [
                { step: 'kick', code: 'kick_rejected' },
                { step: 'persistence', code: 'persistence_failed' },
                { step: 'notification', code: 'notification_delivery_failed' },
              ];
      await buildService().recordAutomaticResponseFailure(member, detection, {
        action: 'kick',
        outcome: 'failed',
        attention: 'required',
        caseId: owner.id,
        updatedAt: '2026-11-12T00:00:00Z',
        failures,
      });
      const saved = await verificationEventRepository.findById(owner.id);
      expect(
        getVerificationActionFailures(saved?.metadata).map(({ action, message }) => ({
          action,
          message,
        }))
      ).toEqual([
        { action: 'thread', message: 'thread_creation_failed' },
        ...(kind !== 'kick' ? [{ action: 'persistence', message: 'persistence_failed' }] : []),
        ...(kind === 'combined'
          ? [{ action: 'notification', message: 'notification_delivery_failed' }]
          : []),
      ]);
      expect(saved?.metadata).toMatchObject({
        automatic_moderation_response: { action: 'kick', outcome: 'failed', failures },
      });
    }
  );

  it.each(['message', 'join'] as const)(
    'preserves original %s kick error when failure recording also fails',
    async (source) => {
      const { userModerationService } = getContext();

      const member = buildMember('double-failure-guild', 'double-failure-user');
      await enableAutomaticKicks(member.guild.id);
      const service = buildService({ user: { id: 'bot' } } as Client);
      const original = new KickExecutionError(
        'unknown',
        'kick',
        new Error('PRIVATE_ORIGINAL_SENTINEL')
      );
      userModerationService.kickUser.mockRejectedValueOnce(original);
      jest
        .spyOn(service, 'recordAutomaticResponseFailure')
        .mockRejectedValueOnce(new Error('PRIVATE_SECONDARY_SENTINEL'));
      const diagnostics = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const detection: DetectionResult = buildDetection({ confidence: 0.99 });
      try {
        await expect(
          source === 'message'
            ? service.handleSuspiciousMessage(member, detection)
            : service.handleSuspiciousJoin(member, detection)
        ).rejects.toBe(original);
        expect(userModerationService.kickUser).toHaveBeenCalledTimes(1);
        expect(service.recordAutomaticResponseFailure).toHaveBeenCalledTimes(1);
        expect(diagnostics).toHaveBeenCalledWith(
          'Automatic response failure recording failed',
          expect.objectContaining({
            code: 'persistence_failed',
            actual_outcome: 'unknown',
            detection_event_id: detection.detectionEventId,
          })
        );
        expect(JSON.stringify(diagnostics.mock.calls)).not.toContain('PRIVATE_');
      } finally {
        diagnostics.mockRestore();
      }
    }
  );

  it('reuses case-owned attention when the same failing detection is processed repeatedly', async () => {
    const { notificationManager, detectionEventsRepository, userModerationService } = getContext();

    const service = buildService();
    const member = buildMember('repeat-guild', 'repeat-user');
    const result: DetectionResult = buildDetection();
    notificationManager.upsertSuspiciousUserNotification.mockResolvedValue(null);
    const caseIds = new Set<string>();
    const observed = jest.fn();
    (service as any).moderationQueueService = {
      upsertCaseMirror: async (owner: VerificationEvent) => {
        caseIds.add(owner.id);
      },
      upsertObservedAlertMirrorById: observed,
    };
    await service.handleSuspiciousJoin(member, result);
    await service.handleSuspiciousJoin(member, result);
    expect(caseIds.size).toBe(1);
    expect(
      await detectionEventsRepository.findByServerAndUser(member.guild.id, member.id)
    ).toHaveLength(1);
    expect(observed).toHaveBeenCalledTimes(2);
    expect(userModerationService.applyCaseRole).toHaveBeenCalledTimes(1);
  });

  it('retains acknowledgement for identical case failures and requires attention for changed failures', async () => {
    const {
      verificationEventRepository,
      notificationManager,
      detectionEventsRepository,
      threadManager,
    } = getContext();

    jest
      .spyOn(verificationEventRepository as any, 'nextId')
      .mockReturnValue('11111111-1111-4111-8111-111111111111');
    const service = buildService();
    const member = buildMember('ack-guild', 'ack-user');
    const result: DetectionResult = buildDetection();
    (service as any).moderationQueueService = {
      upsertCaseMirror: jest.fn().mockResolvedValue(undefined),
      upsertObservedAlertMirrorById: jest.fn().mockResolvedValue(undefined),
    };
    notificationManager.upsertSuspiciousUserNotification.mockResolvedValue(null);
    await service.handleSuspiciousJoin(member, result);
    const before = (await detectionEventsRepository.findById(result.detectionEventId!))!;
    const response = (before.metadata as any).automatic_moderation_response;
    await detectionEventsRepository.patchMetadata(before.id, {
      automatic_moderation_response: { ...response, attention: 'acknowledged' },
    });
    await service.handleSuspiciousJoin(member, result);
    expect((await detectionEventsRepository.findById(before.id))?.metadata).toMatchObject({
      automatic_moderation_response: {
        attention: 'acknowledged',
        failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
      },
    });
    threadManager.createVerificationThread.mockRejectedValue(new Error('unavailable'));
    await service.handleSuspiciousJoin(member, result);
    expect((await detectionEventsRepository.findById(before.id))?.metadata).toMatchObject({
      automatic_moderation_response: {
        attention: 'required',
        failures: expect.arrayContaining([{ step: 'thread', code: 'thread_creation_failed' }]),
      },
    });
  });

  it.each([
    ['null', false],
    ['throw', false],
    ['null', true],
    ['throw', true],
  ] as const)(
    'saves no-case delivery %s failure and preserves acknowledgement only if unchanged (%s)',
    async (delivery, alreadyFailed) => {
      const { detectionEventsRepository, notificationManager, userModerationService } =
        getContext();

      const service = buildService();
      const member = buildMember('delivery-failure-guild', 'delivery-failure-user');
      const detection: DetectionResult = buildDetection();
      const id = await service.recordSuspiciousMessage(member, detection);
      const initial: AutomaticModerationResponse = {
        action: 'kick',
        outcome: 'kicked',
        attention: 'required',
        caseId: null,
        updatedAt: new Date().toISOString(),
        failures: [{ step: 'persistence', code: 'persistence_failed' }],
      };
      await detectionEventsRepository.patchMetadata(id, {
        automatic_moderation_response: {
          ...initial,
          attention: 'acknowledged',
          failures: [
            ...initial.failures,
            ...(alreadyFailed
              ? [{ step: 'notification', code: 'notification_delivery_failed' }]
              : []),
          ],
        },
      });
      const mirror = jest.fn().mockResolvedValue(undefined);
      (
        service as unknown as { moderationQueueService: Partial<IModerationQueueService> }
      ).moderationQueueService = { upsertObservedAlertMirrorById: mirror };
      if (delivery === 'null')
        notificationManager.upsertObservedDetectionNotification.mockResolvedValue(null);
      else
        notificationManager.upsertObservedDetectionNotification.mockRejectedValue(
          new Error('private provider error')
        );
      await service.recordAutomaticResponseFailure(member, detection, initial);
      const saved = readAutomaticModerationResponse(
        (await detectionEventsRepository.findById(id))?.metadata
      );
      expect(saved).toMatchObject({
        action: 'kick',
        outcome: 'kicked',
        attention: alreadyFailed ? 'acknowledged' : 'required',
        caseId: null,
        failures: [
          { step: 'persistence', code: 'persistence_failed' },
          { step: 'notification', code: 'notification_delivery_failed' },
        ],
      });
      expect(mirror).toHaveBeenLastCalledWith(id);
      expect(mirror).toHaveBeenCalledTimes(alreadyFailed ? 1 : 2);
      expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledTimes(1);
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
      expect(JSON.stringify(saved)).not.toContain('private provider error');
    }
  );

  it.each(['missing', 'null_write', 'throw_write'] as const)(
    'propagates unavailable durable delivery-failure recording (%s)',
    async (failure) => {
      const { notificationManager, detectionEventsRepository, userModerationService } =
        getContext();

      const service = buildService();
      const member = buildMember('write-failure-guild', 'write-failure-user');
      const detection: DetectionResult = buildDetection();
      const mirror = jest.fn().mockResolvedValue(undefined);
      (
        service as unknown as { moderationQueueService: Partial<IModerationQueueService> }
      ).moderationQueueService = { upsertObservedAlertMirrorById: mirror };
      notificationManager.upsertObservedDetectionNotification.mockImplementation(async () => {
        if (failure === 'missing')
          jest.spyOn(detectionEventsRepository, 'findById').mockResolvedValue(null);
        else if (failure === 'null_write')
          jest.spyOn(detectionEventsRepository, 'patchMetadata').mockResolvedValue(null);
        else
          jest
            .spyOn(detectionEventsRepository, 'patchMetadata')
            .mockRejectedValue(new Error('write unavailable'));
        return null;
      });
      await expect(
        service.recordAutomaticResponseFailure(member, detection, {
          action: 'kick',
          outcome: 'kicked',
          attention: 'required',
          caseId: null,
          updatedAt: new Date().toISOString(),
          failures: [{ step: 'persistence', code: 'persistence_failed' }],
        })
      ).rejects.toThrow(
        failure === 'missing'
          ? 'Missing automatic response'
          : failure === 'null_write'
            ? 'Could not persist automatic notification failure'
            : 'write unavailable'
      );
      expect(mirror).toHaveBeenCalledTimes(1);
      expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledTimes(1);
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
    }
  );

  it('propagates an unavailable staff observed failure write without retrying delivery', async () => {
    const { notificationManager, detectionEventsRepository, userModerationService } = getContext();

    const service = buildService();
    const member = buildMember('observed-failure-guild', 'observed-failure-user');
    const detection: DetectionResult = buildDetection({
      triggerSource: DetectionType.PATTERN_MATCH,
    });
    notificationManager.upsertObservedDetectionNotification.mockResolvedValue(null);
    jest.spyOn(detectionEventsRepository, 'patchMetadata').mockResolvedValue(null);
    await expect(service.observeSuspiciousMessage(member, detection)).rejects.toThrow(
      'Could not persist automatic response failure'
    );
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledTimes(1);
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
  });

  it('persists no-case failure attention before configured delivery and propagates a failed write', async () => {
    const { detectionEventsRepository, notificationManager } = getContext();

    const service = buildService();
    const member = buildMember('failure-guild', 'failure-user');
    const detection: DetectionResult = buildDetection();
    const mirror = jest.fn().mockRejectedValue(new Error('queue write failed'));
    (service as any).moderationQueueService = { upsertObservedAlertMirrorById: mirror };
    await expect(
      (service as any).recordAutomaticResponseFailure(member, detection, {
        action: 'kick',
        outcome: 'unknown',
        attention: 'required',
        caseId: null,
        updatedAt: new Date().toISOString(),
        failures: [{ step: 'kick', code: 'kick_outcome_unknown' }],
      })
    ).rejects.toThrow('queue write failed');
    expect(
      (await detectionEventsRepository.findById(detection.detectionEventId!))?.metadata
    ).toMatchObject({
      automatic_moderation_response: { action: 'kick', outcome: 'unknown', attention: 'required' },
    });
    expect(notificationManager.upsertObservedDetectionNotification).not.toHaveBeenCalled();
  });
});
