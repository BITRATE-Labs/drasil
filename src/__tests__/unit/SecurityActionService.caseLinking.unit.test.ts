import { User } from 'discord.js';

import { DetectionResult } from '../../services/DetectionOrchestrator';
import { DetectionType, VerificationStatus } from '../../repositories/types';
import {
  buildMember,
  buildMessage,
  buildDetection,
  setupSecurityActions,
} from './securityActionServiceTestHarness';
import {
  initialSuspiciousDetection,
  enableDetectionTestMode,
  testModeExclusion,
} from '../fakes/detectionEvents';

function initialReport(guildId: string, userId: string) {
  return {
    server_id: guildId,
    user_id: userId,
    detection_type: DetectionType.USER_REPORT,
    confidence: 1,
    reasons: ['Initial report'],
    detected_at: new Date(),
  };
}

describe('SecurityActionService (unit)', () => {
  const {
    getContext,
    buildService,
    createPendingCase,
    buildWithoutGpt,
    expectOnlyPendingCase,
    expectNoCaseThreads,
  } = setupSecurityActions();

  function closeCaseDuringLink(activeCaseId: string) {
    const { detectionEventsRepository, verificationEventRepository } = getContext();
    const originalLink =
      detectionEventsRepository.linkToVerificationEvent.bind(detectionEventsRepository);
    jest
      .spyOn(detectionEventsRepository, 'linkToVerificationEvent')
      .mockImplementationOnce(async () => {
        await verificationEventRepository.update(activeCaseId, {
          status: VerificationStatus.VERIFIED,
          resolved_at: new Date(),
        });
        return null;
      })
      .mockImplementation((detectionEventId, verificationEventId) =>
        originalLink(detectionEventId, verificationEventId)
      );
  }

  it('creates detection event for manual flag', async () => {
    const { detectionEventsRepository, threadManager, userModerationService } = getContext();

    const guildId = 'guild-4';
    const userId = 'user-4';
    const moderatorId = 'admin-1';
    const member = buildMember(guildId, userId);

    const service = buildWithoutGpt();

    await service.handleManualFlag(member, { id: moderatorId } as User, 'manual flag');

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(1);
    expect(detectionEvents[0].detection_type).toBe(DetectionType.ADMIN_FLAG);
    expect(detectionEvents[0].metadata).toMatchObject({
      type: 'admin_flag',
      adminId: moderatorId,
    });
    expect(userModerationService.applyCaseRole).toHaveBeenCalled();
    expect(threadManager.createVerificationThread).toHaveBeenCalled();
  });

  it('excludes manual admin flags from accounting in detection test mode', async () => {
    const { detectionEventsRepository } = getContext();

    const restoreDetectionMode = enableDetectionTestMode('manual-flag-test-run');
    const guildId = 'guild-manual-flag-test-mode';
    const userId = 'user-manual-flag-test-mode';
    const moderatorId = 'admin-manual-flag-test-mode';
    const member = buildMember(guildId, userId);

    try {
      await buildService().handleManualFlag(member, { id: moderatorId } as User, 'manual flag');

      const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
      expect(detectionEvents).toHaveLength(1);
      expect(detectionEvents[0].metadata).toMatchObject({
        type: 'admin_flag',
        adminId: moderatorId,
        ...testModeExclusion('manual-flag-test-run'),
      });
      await expect(
        detectionEventsRepository.findCountedByServerAndUser(guildId, userId)
      ).resolves.toHaveLength(0);
    } finally {
      restoreDetectionMode();
    }
  });

  it('adds a user report to an existing pending case without creating a duplicate case', async () => {
    const { detectionEventsRepository, userModerationService, threadManager, notificationManager } =
      getContext();

    const guildId = 'guild-4a';
    const userId = 'user-4a';
    const reporterId = 'reporter-2';
    const member = buildMember(guildId, userId);

    const initialDetection = await detectionEventsRepository.create(
      initialSuspiciousDetection(guildId, userId)
    );
    const activeCase = await createPendingCase(guildId, userId, initialDetection.id);

    await buildService().handleUserReport(member, { id: reporterId } as User, 'follow-up report');

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(2);
    const reportEvent = detectionEvents.find(
      (event) => event.detection_type === DetectionType.USER_REPORT
    );
    expect(reportEvent?.latest_verification_event_id).toBe(activeCase.id);

    await expectOnlyPendingCase(guildId, userId);
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    expect(threadManager.createVerificationThread).not.toHaveBeenCalled();
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(1);
  });

  it('falls back to an observed alert when the active case closes before a report can link', async () => {
    const { detectionEventsRepository, notificationManager } = getContext();

    const guildId = 'guild-report-link-race';
    const userId = 'user-report-link-race';
    const member = buildMember(guildId, userId);
    const initialDetection = await detectionEventsRepository.create(
      initialSuspiciousDetection(guildId, userId)
    );
    const activeCase = await createPendingCase(guildId, userId, initialDetection.id);
    closeCaseDuringLink(activeCase.id);

    await expect(
      buildService().handleUserReport(
        member,
        { id: 'reporter-link-race' } as User,
        'follow-up report'
      )
    ).resolves.toBe(true);

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    const reportEvent = detectionEvents.find(
      (event) => event.detection_type === DetectionType.USER_REPORT
    );
    expect(reportEvent?.latest_verification_event_id).toBeNull();
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledTimes(1);
    expect(notificationManager.upsertSuspiciousUserNotification).not.toHaveBeenCalled();
  });

  it('adds a manual flag to an existing review-only pending case and restricts the user', async () => {
    const { detectionEventsRepository, userModerationService, threadManager, notificationManager } =
      getContext();

    const guildId = 'guild-4b';
    const userId = 'user-4b';
    const moderatorId = 'admin-2';
    const member = buildMember(guildId, userId);

    const initialDetection = await detectionEventsRepository.create(initialReport(guildId, userId));
    const activeCase = await createPendingCase(guildId, userId, initialDetection.id);

    await buildService().handleManualFlag(member, { id: moderatorId } as User, 'admin follow-up');

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(2);
    const manualFlagEvent = detectionEvents.find((event) => event.metadata?.type === 'admin_flag');
    expect(manualFlagEvent?.metadata).toMatchObject({
      type: 'admin_flag',
      adminId: moderatorId,
    });
    expect(manualFlagEvent?.latest_verification_event_id).toBe(activeCase.id);

    await expectOnlyPendingCase(guildId, userId);
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ id: moderatorId })
    );
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(2);
  });

  it('restricts the user when auto-detection follows an existing review-only pending case', async () => {
    const { detectionEventsRepository, userModerationService, threadManager, notificationManager } =
      getContext();

    const guildId = 'guild-4b-auto';
    const userId = 'user-4b-auto';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, 'channel-4b-auto');

    const initialDetection = await detectionEventsRepository.create(initialReport(guildId, userId));
    const activeCase = await createPendingCase(guildId, userId, initialDetection.id);
    const detectionResult: DetectionResult = buildDetection({
      confidence: 0.88,
      reasons: ['Suspicious content after report'],
      triggerContent: message.content,
    });

    await buildService().handleSuspiciousMessage(member, detectionResult, message);

    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    expect(detectionEvents).toHaveLength(2);
    const autoDetectionEvent = detectionEvents.find(
      (event) => event.detection_type === DetectionType.SUSPICIOUS_CONTENT
    );
    expect(autoDetectionEvent?.latest_verification_event_id).toBe(activeCase.id);

    await expectOnlyPendingCase(guildId, userId);
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(member);
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
    expect(notificationManager.upsertSuspiciousUserNotification).toHaveBeenCalledTimes(2);
  });

  it('reroutes a detection when the active case closes before the detection can link', async () => {
    const {
      detectionEventsRepository,
      verificationEventRepository,
      userModerationService,
      threadManager,
    } = getContext();

    const guildId = 'guild-detection-link-race';
    const userId = 'user-detection-link-race';
    const member = buildMember(guildId, userId);
    const message = buildMessage(guildId, 'channel-detection-link-race');
    const initialDetection = await detectionEventsRepository.create(initialReport(guildId, userId));
    const activeCase = await createPendingCase(guildId, userId, initialDetection.id);
    closeCaseDuringLink(activeCase.id);
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const detectionResult: DetectionResult = buildDetection({
      confidence: 0.88,
      reasons: ['Suspicious content after report'],
      triggerContent: message.content,
    });

    try {
      await expect(
        buildService().handleSuspiciousMessage(member, detectionResult, message)
      ).resolves.toBe(true);
    } finally {
      consoleWarn.mockRestore();
    }

    const verificationEvents = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );
    const replacementCase = verificationEvents.find(
      (event) => event.status === VerificationStatus.PENDING
    );
    const detectionEvents = await detectionEventsRepository.findByServerAndUser(guildId, userId);
    const routedDetection = detectionEvents.find(
      (event) => event.detection_type === DetectionType.SUSPICIOUS_CONTENT
    );
    expect(verificationEvents).toHaveLength(2);
    expect(replacementCase).toBeDefined();
    expect(routedDetection?.latest_verification_event_id).toBe(replacementCase?.id);
    expect(userModerationService.applyCaseRole).toHaveBeenCalledTimes(1);
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
  });

  it('posts an observed alert when a user report follows a resolved case', async () => {
    const {
      detectionEventsRepository,
      verificationEventRepository,
      userModerationService,
      notificationManager,
    } = getContext();

    const guildId = 'guild-4c';
    const userId = 'user-4c';
    const reporterId = 'reporter-3';
    const member = buildMember(guildId, userId);

    const initialDetection = await detectionEventsRepository.create(
      initialSuspiciousDetection(guildId, userId)
    );
    await verificationEventRepository.createFromDetection(
      initialDetection.id,
      guildId,
      userId,
      VerificationStatus.VERIFIED
    );

    await buildService().handleUserReport(member, { id: reporterId } as User, 'new report');

    const verificationEvents = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );
    expect(verificationEvents).toHaveLength(1);
    expect(verificationEvents[0].status).toBe(VerificationStatus.VERIFIED);
    expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
    expectNoCaseThreads();
    expect(notificationManager.upsertObservedDetectionNotification).toHaveBeenCalledWith(
      member,
      expect.objectContaining({
        triggerSource: DetectionType.USER_REPORT,
        triggerContent: 'new report',
      })
    );
  });

  it('opens a new pending case when a manual flag follows a resolved case', async () => {
    const {
      detectionEventsRepository,
      verificationEventRepository,
      userModerationService,
      threadManager,
    } = getContext();

    const guildId = 'guild-4d';
    const userId = 'user-4d';
    const moderatorId = 'admin-3';
    const member = buildMember(guildId, userId);

    const initialDetection = await detectionEventsRepository.create(initialReport(guildId, userId));
    await verificationEventRepository.createFromDetection(
      initialDetection.id,
      guildId,
      userId,
      VerificationStatus.BANNED
    );

    await buildService().handleManualFlag(member, { id: moderatorId } as User, 'new admin flag');

    const verificationEvents = await verificationEventRepository.findByUserAndServer(
      userId,
      guildId
    );
    expect(verificationEvents).toHaveLength(2);
    expect(verificationEvents.map((event) => event.status).sort()).toEqual([
      VerificationStatus.BANNED,
      VerificationStatus.PENDING,
    ]);
    expect(userModerationService.applyCaseRole).toHaveBeenCalledWith(
      member,
      expect.objectContaining({ id: moderatorId })
    );
    expect(threadManager.createVerificationThread).toHaveBeenCalledTimes(1);
  });
});
