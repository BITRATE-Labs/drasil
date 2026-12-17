import { Client, User } from 'discord.js';
import { AdminActionType, DetectionType, ReportIntakeStatus } from '../../repositories/types';
import { InMemoryReportIntakeRepository } from '../fakes/inMemoryRepositories';
import { setupSecurityActions } from './securityActionServiceTestHarness';

function previousExclusion() {
  return {
    excluded_from_accounting: true,
    accounting_exclusion_scope: 'server',
    accounting_excluded_by: 'previous-admin',
    accounting_excluded_at: new Date().toISOString(),
    accounting_exclusion_reason: 'Marked false positive',
  };
}

describe('SecurityActionService (unit)', () => {
  const { getContext, buildService, createSuspiciousDetection } = setupSecurityActions();

  it('marks an existing detection as ignored for future accounting', async () => {
    const { adminActionService, detectionEventsRepository } = getContext();

    const guildId = 'guild-audit-ignore';
    const userId = 'user-audit-ignore';
    const moderator = { id: 'admin-audit' } as User;
    const detectionEvent = await createSuspiciousDetection(guildId, userId, { confidence: 0.92 });

    const updatedDetection = await buildService().excludeDetectionFromAccounting(
      guildId,
      detectionEvent.id,
      moderator,
      'testing false positive'
    );

    expect(updatedDetection?.metadata).toMatchObject({
      excluded_from_accounting: true,
      accounting_exclusion_scope: 'server',
      accounting_excluded_by: moderator.id,
      accounting_exclusion_reason: 'testing false positive',
    });
    expect(adminActionService.recordAction).toHaveBeenCalledWith(
      expect.objectContaining({
        detection_event_id: detectionEvent.id,
        action_type: AdminActionType.FALSE_POSITIVE,
        notes: 'testing false positive',
      })
    );
    await expect(
      detectionEventsRepository.findCountedByServerAndUser(guildId, userId)
    ).resolves.toHaveLength(0);
  });

  it('does not record an ignore audit action when accounting metadata cannot be updated', async () => {
    const { detectionEventsRepository, adminActionService } = getContext();

    const guildId = 'guild-audit-ignore-write-fails';
    const userId = 'user-audit-ignore-write-fails';
    const moderator = { id: 'admin-audit' } as User;
    const detectionEvent = await createSuspiciousDetection(guildId, userId, { confidence: 0.92 });
    const metadataWrite = jest
      .spyOn(detectionEventsRepository, 'markExcludedFromAccounting')
      .mockRejectedValueOnce(new Error('Metadata write failed'));

    await expect(
      buildService().excludeDetectionFromAccounting(
        guildId,
        detectionEvent.id,
        moderator,
        'testing false positive'
      )
    ).rejects.toThrow('Metadata write failed');

    expect(adminActionService.recordAction).not.toHaveBeenCalled();
    metadataWrite.mockRestore();
  });

  it('rolls back ignored accounting metadata when ignore audit recording fails', async () => {
    const { adminActionService, detectionEventsRepository } = getContext();

    const guildId = 'guild-audit-ignore-audit-fails';
    const userId = 'user-audit-ignore-audit-fails';
    const moderator = { id: 'admin-audit' } as User;
    const detectionEvent = await createSuspiciousDetection(guildId, userId, {
      confidence: 0.92,
      metadata: { preserved: 'value' },
    });
    adminActionService.recordAction.mockRejectedValueOnce(new Error('Audit write failed'));

    await expect(
      buildService().excludeDetectionFromAccounting(
        guildId,
        detectionEvent.id,
        moderator,
        'testing false positive'
      )
    ).rejects.toThrow('Audit write failed');

    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(updatedDetection?.metadata).toEqual({ preserved: 'value' });
    await expect(
      detectionEventsRepository.findCountedByServerAndUser(guildId, userId)
    ).resolves.toHaveLength(1);
  });

  it('allows configured global admins to ignore global detections', async () => {
    const { detectionEventsRepository, adminActionService } = getContext();

    const originalGlobalAdmins = process.env.DRASIL_GLOBAL_ADMIN_IDS;
    process.env.DRASIL_GLOBAL_ADMIN_IDS = 'admin-global';
    const moderator = { id: 'admin-global' } as User;
    const detectionEvent = await detectionEventsRepository.create({
      server_id: null,
      user_id: 'user-global',
      detection_type: DetectionType.USER_REPORT,
      confidence: 1,
      reasons: ['External report'],
      detected_at: new Date(),
    });

    try {
      const updatedDetection = await buildService().excludeDetectionFromAccounting(
        'guild-context',
        detectionEvent.id,
        moderator,
        'global test false positive'
      );

      expect(updatedDetection?.metadata).toMatchObject({
        excluded_from_accounting: true,
        accounting_exclusion_scope: 'global',
        accounting_excluded_by: moderator.id,
        accounting_exclusion_reason: 'global test false positive',
      });
      expect(adminActionService.recordAction).toHaveBeenCalledWith(
        expect.objectContaining({
          server_id: null,
          user_id: 'user-global',
          action_type: AdminActionType.FALSE_POSITIVE,
        })
      );
    } finally {
      if (originalGlobalAdmins === undefined) {
        delete process.env.DRASIL_GLOBAL_ADMIN_IDS;
      } else {
        process.env.DRASIL_GLOBAL_ADMIN_IDS = originalGlobalAdmins;
      }
    }
  });

  it('does not let global admins audit another server detection from the wrong guild', async () => {
    const { adminActionService, detectionEventsRepository } = getContext();

    const originalGlobalAdmins = process.env.DRASIL_GLOBAL_ADMIN_IDS;
    process.env.DRASIL_GLOBAL_ADMIN_IDS = 'admin-global';
    const moderator = { id: 'admin-global' } as User;
    const detectionEvent = await createSuspiciousDetection('owning-guild', 'user-cross-server', {
      confidence: 0.95,
    });

    try {
      const updatedDetection = await buildService().excludeDetectionFromAccounting(
        'other-guild',
        detectionEvent.id,
        moderator,
        'cross-guild attempt'
      );

      expect(updatedDetection).toBeNull();
      expect(adminActionService.recordAction).not.toHaveBeenCalled();
      await expect(
        detectionEventsRepository.findCountedByServerAndUser('owning-guild', 'user-cross-server')
      ).resolves.toHaveLength(1);
    } finally {
      if (originalGlobalAdmins === undefined) {
        delete process.env.DRASIL_GLOBAL_ADMIN_IDS;
      } else {
        process.env.DRASIL_GLOBAL_ADMIN_IDS = originalGlobalAdmins;
      }
    }
  });

  it('restores an ignored detection to future accounting', async () => {
    const { adminActionService, detectionEventsRepository } = getContext();

    const guildId = 'guild-audit-restore';
    const userId = 'user-audit-restore';
    const moderator = { id: 'admin-audit' } as User;
    const detectionEvent = await createSuspiciousDetection(guildId, userId, {
      confidence: 0.92,
      metadata: {
        ...previousExclusion(),
      },
    });

    const updatedDetection = await buildService().restoreDetectionAccounting(
      guildId,
      detectionEvent.id,
      moderator,
      'restored after review'
    );

    expect(updatedDetection?.metadata?.excluded_from_accounting).toBeUndefined();
    expect(updatedDetection?.metadata?.accounting_exclusion_scope).toBeUndefined();
    expect(adminActionService.recordAction).toHaveBeenCalledWith(
      expect.objectContaining({
        detection_event_id: detectionEvent.id,
        action_type: AdminActionType.UNDO_OBSERVED_ACTION,
        notes: 'restored after review',
      })
    );
    await expect(
      detectionEventsRepository.findCountedByServerAndUser(guildId, userId)
    ).resolves.toHaveLength(1);
  });

  it('restores observed false-positive actions when restoring accounting', async () => {
    const { notificationManager } = getContext();

    const guildId = 'guild-audit-restore-observed';
    const userId = 'user-audit-restore-observed';
    const moderator = { id: 'admin-audit' } as User;
    const detectionEvent = await createSuspiciousDetection(guildId, userId, {
      confidence: 0.92,
      metadata: {
        observed_action: AdminActionType.FALSE_POSITIVE,
        observed_action_by: 'previous-admin',
        observed_action_at: new Date().toISOString(),
        observed_notification_message_id: 'observed-message-1',
        ...previousExclusion(),
      },
    });

    const updatedDetection = await buildService().restoreDetectionAccounting(
      guildId,
      detectionEvent.id,
      moderator,
      'restored after review'
    );

    expect(updatedDetection?.metadata?.observed_action).toBeUndefined();
    expect(updatedDetection?.metadata?.excluded_from_accounting).toBeUndefined();
    expect(notificationManager.restoreObservedDetectionActions).toHaveBeenCalledWith(
      detectionEvent.id,
      'restored this detection to future accounting',
      moderator
    );
  });

  it('rolls back restored accounting metadata when restore audit recording fails', async () => {
    const { adminActionService, detectionEventsRepository, notificationManager } = getContext();

    const guildId = 'guild-audit-restore-audit-fails';
    const userId = 'user-audit-restore-audit-fails';
    const moderator = { id: 'admin-audit' } as User;
    const excludedAt = new Date().toISOString();
    const detectionEvent = await createSuspiciousDetection(guildId, userId, {
      confidence: 0.92,
      metadata: {
        excluded_from_accounting: true,
        accounting_exclusion_scope: 'server',
        accounting_excluded_by: 'previous-admin',
        accounting_excluded_at: excludedAt,
        accounting_exclusion_reason: 'Marked false positive',
      },
    });
    adminActionService.recordAction.mockRejectedValueOnce(new Error('Audit write failed'));

    await expect(
      buildService().restoreDetectionAccounting(
        guildId,
        detectionEvent.id,
        moderator,
        'restored after review'
      )
    ).rejects.toThrow('Audit write failed');

    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(updatedDetection?.metadata).toMatchObject({
      excluded_from_accounting: true,
      accounting_exclusion_scope: 'server',
      accounting_excluded_by: 'previous-admin',
      accounting_excluded_at: excludedAt,
      accounting_exclusion_reason: 'Marked false positive',
    });
    expect(notificationManager.restoreObservedDetectionActions).not.toHaveBeenCalled();
    await expect(
      detectionEventsRepository.findCountedByServerAndUser(guildId, userId)
    ).resolves.toHaveLength(0);
  });

  it('undoes an observed false positive dismissal and restores actions', async () => {
    const { detectionEventsRepository, adminActionService, notificationManager } = getContext();

    const guildId = 'guild-observed-undo';
    const userId = 'user-observed-undo';
    const moderator = { id: 'admin-observed' } as User;
    const detectionEvent = await createSuspiciousDetection(guildId, userId, {
      confidence: 0.82,
      metadata: {
        observed_action: AdminActionType.FALSE_POSITIVE,
        observed_action_by: 'previous-admin',
        observed_action_at: new Date().toISOString(),
        ...previousExclusion(),
      },
    });

    const undoneAction = await buildService().undoObservedDetectionAction(
      guildId,
      userId,
      detectionEvent.id,
      moderator
    );

    expect(undoneAction).toBe(AdminActionType.FALSE_POSITIVE);
    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(updatedDetection?.metadata?.observed_action).toBeUndefined();
    expect(updatedDetection?.metadata?.observed_action_by).toBeUndefined();
    expect(updatedDetection?.metadata?.excluded_from_accounting).toBeUndefined();
    expect(updatedDetection?.metadata?.accounting_exclusion_scope).toBeUndefined();
    expect(adminActionService.recordAction).toHaveBeenCalledWith(
      expect.objectContaining({
        detection_event_id: detectionEvent.id,
        verification_event_id: null,
        action_type: AdminActionType.UNDO_OBSERVED_ACTION,
        notes: 'Undid dismissal and reverted false positive indication.',
      })
    );
    expect(notificationManager.restoreObservedDetectionActions).toHaveBeenCalledWith(
      detectionEvent.id,
      'undid the dismissal and reverted the false positive indication',
      moderator
    );
  });

  it('undoes a report closeout by restoring the linked report intake', async () => {
    const { detectionEventsRepository } = getContext();

    const guildId = 'guild-observed-report-undo';
    const userId = 'user-observed-report-undo';
    const moderator = { id: 'admin-observed' } as User;
    const reportIntakeRepository = new InMemoryReportIntakeRepository();
    const intake = await reportIntakeRepository.create({
      serverId: guildId,
      reporterId: 'reporter-observed',
      threadId: 'report-thread-undo',
      status: ReportIntakeStatus.DISMISSED,
    });
    await reportIntakeRepository.update(intake.id, {
      closedAt: new Date('2026-07-01T12:00:00.000Z'),
      metadata: {
        observed_action_closed_by: 'previous-admin',
        observed_action_closed_at: '2026-07-01T12:00:00.000Z',
        observed_action_close_reason: 'observed_dismiss',
      },
    });
    const detectionEvent = await detectionEventsRepository.create({
      server_id: guildId,
      user_id: userId,
      detection_type: DetectionType.USER_REPORT,
      confidence: 1.0,
      reasons: ['Reported by user reporter-observed. Reason: suspicious DM'],
      detected_at: new Date(),
      metadata: {
        reportIntakeId: intake.id,
        observed_action: AdminActionType.DISMISS,
        observed_action_by: 'previous-admin',
        observed_action_at: new Date().toISOString(),
      },
    });
    const reportThread = {
      id: 'report-thread-undo',
      archived: true,
      isThread: jest.fn().mockReturnValue(true),
      send: jest.fn().mockResolvedValue(undefined),
      setArchived: jest.fn().mockResolvedValue(undefined),
    };
    const service = buildService(
      {
        channels: {
          fetch: jest.fn().mockResolvedValue(reportThread),
        },
      } as unknown as Client,
      { reportIntakeRepository }
    );

    const readIntake = reportIntakeRepository.findById.bind(reportIntakeRepository);
    jest.spyOn(reportIntakeRepository, 'findById').mockImplementationOnce(async (id) => {
      const snapshot = await readIntake(id);
      await reportIntakeRepository.update(id, {
        metadata: {
          ...(snapshot?.metadata as Record<string, unknown>),
          thread_closed_by: 'concurrent-worker',
        },
      });
      return snapshot;
    });

    const undoneAction = await service.undoObservedDetectionAction(
      guildId,
      userId,
      detectionEvent.id,
      moderator
    );

    expect(undoneAction).toBe(AdminActionType.DISMISS);
    const stored = await reportIntakeRepository.findById(intake.id);
    expect(stored?.status).toBe(ReportIntakeStatus.SUBMITTED);
    expect(stored?.closed_at).toBeNull();
    expect(stored?.metadata).toMatchObject({
      thread_closed_by: 'concurrent-worker',
      observed_action_reopened_by: moderator.id,
      observed_action_reopen_reason: 'observed_dismiss_undo',
    });
    const metadata = stored?.metadata as Record<string, unknown>;
    expect(metadata.observed_action_closed_by).toBeUndefined();
    expect(metadata.observed_action_close_reason).toBeUndefined();
    expect(reportThread.setArchived).toHaveBeenCalledWith(false, 'Report intake reopened');
    expect(reportThread.send).toHaveBeenCalledWith({
      content: 'Report reopened for moderator review.',
      allowedMentions: { parse: [] },
    });
  });

  it('restores observed dismissal metadata if undo audit recording fails', async () => {
    const { adminActionService, detectionEventsRepository, notificationManager } = getContext();

    const guildId = 'guild-observed-undo-fails';
    const userId = 'user-observed-undo-fails';
    const moderator = { id: 'admin-observed' } as User;
    const observedActionAt = new Date().toISOString();
    const detectionEvent = await createSuspiciousDetection(guildId, userId, {
      confidence: 0.82,
      metadata: {
        observed_action: AdminActionType.DISMISS,
        observed_action_by: 'previous-admin',
        observed_action_at: observedActionAt,
      },
    });
    adminActionService.recordAction.mockRejectedValueOnce(new Error('Audit write failed'));

    await expect(
      buildService().undoObservedDetectionAction(guildId, userId, detectionEvent.id, moderator)
    ).rejects.toThrow('Audit write failed');

    const updatedDetection = await detectionEventsRepository.findById(detectionEvent.id);
    expect(updatedDetection?.metadata).toMatchObject({
      observed_action: AdminActionType.DISMISS,
      observed_action_by: 'previous-admin',
      observed_action_at: observedActionAt,
    });
    expect(notificationManager.restoreObservedDetectionActions).not.toHaveBeenCalled();
  });
});
