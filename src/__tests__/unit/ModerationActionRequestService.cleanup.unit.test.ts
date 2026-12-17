import { MessageCleanupService } from '../../services/MessageCleanupService';
import {
  MessageDeletionBanStatus,
  MessageDeletionCaseFinalizationStatus,
  MessageDeletionCoverage,
  MessageDeletionJobMode,
  MessageDeletionJobStatus,
  MessageDeletionItemStatus,
  MessageDeletionEvidenceStatus,
  MessageDeletionDiscoverySource,
  VerificationStatus,
  type MessageDeletionJobWithItems,
} from '../../repositories/types';
import {
  buildService,
  buildCombinedCleanupJob,
  buildCommittedCombinedCleanupJob,
} from './moderationActionRequestServiceTestHarness';
import {
  previewMessageCleanupRequest,
  messageCleanupJob,
  executeMessageCleanupRequest,
  combinedBanCleanupRequest,
} from './moderationActionRequestServiceFixtures';

type Worker = ReturnType<typeof buildService>;

function expectCleanupWithoutAnotherBan(
  userModerationService: Worker['userModerationService'],
  messageCleanupService: Worker['messageCleanupService']
) {
  expect(userModerationService.performDiscordBanById).not.toHaveBeenCalled();
  expect(messageCleanupService.executeJob).toHaveBeenCalledWith('cleanup-job-1');
  expect(userModerationService.finalizeSuccessfulCombinedBan).toHaveBeenCalled();
}

describe('ModerationActionRequestService', () => {
  it('previews a case-scoped cleanup job for a current administrator', async () => {
    const { messageCleanupService, messageDeletionJobs, repository, service } = buildService([
      previewMessageCleanupRequest,
    ]);
    messageDeletionJobs.findById.mockResolvedValue(messageCleanupJob);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(messageCleanupService.previewJob).toHaveBeenCalledWith('cleanup-job-1');
    expect(repository.completed[0]).toEqual({
      id: 'preview-cleanup-request-1',
      result: expect.objectContaining({
        candidate_count: 2,
        coverage: MessageDeletionCoverage.READY,
        message_deletion_job_id: 'cleanup-job-1',
      }),
    });
    expect(repository.failed).toEqual([]);
  });

  it('fails the preview job when worker Administrator preflight fails', async () => {
    const { messageCleanupService, messageDeletionJobs, reporterMember, repository, service } =
      buildService([previewMessageCleanupRequest]);
    messageDeletionJobs.findById.mockResolvedValue(messageCleanupJob);
    reporterMember.permissions.has.mockReturnValue(false);
    reporterMember.permissions.bitfield = 0n;

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(messageCleanupService.previewJob).not.toHaveBeenCalled();
    expect(messageDeletionJobs.fail).toHaveBeenCalledWith(
      'cleanup-job-1',
      'Message cleanup requires current Administrator permission.'
    );
    expect(repository.failed).toEqual([
      {
        id: 'preview-cleanup-request-1',
        error: 'Message cleanup requires current Administrator permission.',
      },
    ]);
  });

  it('executes a frozen delete-only cleanup job', async () => {
    const { messageCleanupService, messageDeletionJobs, repository, service } = buildService([
      executeMessageCleanupRequest,
    ]);
    messageDeletionJobs.findById.mockResolvedValue(messageCleanupJob);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(messageCleanupService.executeJob).toHaveBeenCalledWith('cleanup-job-1');
    expect(repository.completed[0]).toEqual({
      id: 'execute-cleanup-request-1',
      result: expect.objectContaining({
        deleted_count: 1,
        changed_since_preview_count: 1,
        preserved_count: 2,
      }),
    });
  });

  it('recovers a reclaimed completed delete-only receipt after case resolution without evidence or deletion effects', async () => {
    const f = buildService([{ ...executeMessageCleanupRequest, attempts: 2 }]);
    const job: MessageDeletionJobWithItems = {
      ...messageCleanupJob,
      status: MessageDeletionJobStatus.COMPLETED,
      items: [MessageDeletionItemStatus.DELETED, MessageDeletionItemStatus.DELETE_FAILED].map(
        (status, index) => ({
          id: `item-${index}`,
          job_id: messageCleanupJob.id,
          message_id: `message-${index}`,
          channel_id: 'channel-1',
          author_id: 'user-1',
          message_created_at: new Date('2026-07-08T18:00:00.000Z'),
          message_edited_at: null,
          content_preview: 'reviewed message',
          attachment_count: 0,
          discovery_source: MessageDeletionDiscoverySource.DISCORD_SEARCH,
          bulk_delete_eligible: true,
          evidence_status: MessageDeletionEvidenceStatus.PRESERVED,
          status,
          evidence_message_id: `evidence-${index}`,
          attempted_at: null,
          evidence_preserved_at: null,
          deleted_at: null,
          completed_at: null,
          failure_reason: null,
          metadata: {},
        })
      ),
    };
    f.messageDeletionJobs.findById.mockResolvedValue(job);
    const state = await f.verificationEventRepository.findById();
    f.verificationEventRepository.findById.mockResolvedValue({
      ...state,
      status: VerificationStatus.VERIFIED,
    });
    const deletion = {
      preserveMessageEvidence: jest.fn(),
      deleteMessage: jest.fn(),
      bulkDeleteMessages: jest.fn(),
    };
    const cleanup = new MessageCleanupService(
      f.client as never,
      f.messageDeletionJobs as never,
      f.verificationEventRepository as never,
      {} as never,
      {} as never,
      {} as never,
      deletion
    );
    f.messageCleanupService.executeJob.mockImplementation(() => cleanup.executeJob(job.id));

    await expect(f.service.processPendingRequests()).resolves.toBe(1);

    expect(f.repository.failed).toEqual([]);
    expect(f.repository.completed).toEqual([
      {
        id: executeMessageCleanupRequest.id,
        result: {
          action_type: 'execute_case_message_deletion',
          message_deletion_job_id: job.id,
          mode: 'delete_only',
          already_completed: true,
          preserved_count: 2,
          deleted_count: 1,
          delete_failed_count: 1,
          already_missing_count: 0,
          changed_since_preview_count: 0,
          evidence_failed_count: 0,
          permission_denied_count: 0,
        },
      },
    ]);
    expect(deletion.preserveMessageEvidence).not.toHaveBeenCalled();
    expect(deletion.deleteMessage).not.toHaveBeenCalled();
    expect(deletion.bulkDeleteMessages).not.toHaveBeenCalled();
    expect(f.userModerationService.performDiscordBanById).not.toHaveBeenCalled();
  });

  it('executes a frozen cleanup preview created by another Administrator', async () => {
    const { messageCleanupService, messageDeletionJobs, repository, service } = buildService([
      executeMessageCleanupRequest,
    ]);
    messageDeletionJobs.findById.mockResolvedValue({
      ...messageCleanupJob,
      requested_by: 'moderator-2',
    });

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(messageCleanupService.executeJob).toHaveBeenCalledWith('cleanup-job-1');
    expect(repository.completed).toHaveLength(1);
    expect(repository.failed).toEqual([]);
  });

  it('revalidates Administrator permission in the worker', async () => {
    const { messageCleanupService, messageDeletionJobs, reporterMember, repository, service } =
      buildService([executeMessageCleanupRequest]);
    messageDeletionJobs.findById.mockResolvedValue(messageCleanupJob);
    reporterMember.permissions.has.mockReturnValue(false);
    reporterMember.permissions.bitfield = 0n;

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(messageCleanupService.executeJob).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      {
        id: 'execute-cleanup-request-1',
        error: 'Message cleanup requires current Administrator permission.',
      },
    ]);
  });

  it('bans first, cleans up second, and finalizes the case last', async () => {
    const {
      messageCleanupService,
      messageDeletionJobs,
      repository,
      service,
      userModerationService,
    } = buildService([combinedBanCleanupRequest]);
    messageDeletionJobs.findById.mockResolvedValue(buildCombinedCleanupJob());

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.markCombinedBanCleanupPending).toHaveBeenCalledWith(
      'ver-1',
      'cleanup-job-1'
    );
    expect(userModerationService.performDiscordBanById.mock.invocationCallOrder[0]).toBeLessThan(
      messageCleanupService.executeJob.mock.invocationCallOrder[0]
    );
    expect(messageCleanupService.executeJob.mock.invocationCallOrder[0]).toBeLessThan(
      userModerationService.finalizeSuccessfulCombinedBan.mock.invocationCallOrder[0]
    );
    expect(repository.completed[0]).toEqual({
      id: 'combined-cleanup-request-1',
      result: expect.objectContaining({
        banned: true,
        case_finalized: true,
        deleted_count: 1,
      }),
    });
    expect(repository.complete.mock.invocationCallOrder[0]).toBeLessThan(
      userModerationService.clearCombinedBanCleanupMarker.mock.invocationCallOrder[0]
    );
  });

  it('rechecks the current ban setting before combined cleanup', async () => {
    const {
      messageCleanupService,
      messageDeletionJobs,
      repository,
      service,
      userModerationService,
    } = buildService([combinedBanCleanupRequest], {
      moderator_ban_action_enabled: false,
    });
    messageDeletionJobs.findById.mockResolvedValue(buildCombinedCleanupJob());

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.markCombinedBanCleanupPending).not.toHaveBeenCalled();
    expect(userModerationService.performDiscordBanById).not.toHaveBeenCalled();
    expect(messageCleanupService.executeJob).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      {
        id: 'combined-cleanup-request-1',
        error: 'Moderator ban action is disabled for this server.',
      },
    ]);
  });

  it('clears the combined marker and skips cleanup when the Discord ban fails', async () => {
    const {
      messageCleanupService,
      messageDeletionJobs,
      repository,
      service,
      userModerationService,
    } = buildService([combinedBanCleanupRequest]);
    messageDeletionJobs.findById.mockResolvedValue(buildCombinedCleanupJob());
    userModerationService.performDiscordBanById.mockRejectedValue(new Error('ban denied'));

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.clearCombinedBanCleanupMarker).toHaveBeenCalledWith(
      'ver-1',
      'cleanup-job-1'
    );
    expect(messageCleanupService.executeJob).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([{ id: 'combined-cleanup-request-1', error: 'ban denied' }]);
  });

  it('retries a combined cleanup job whose previous ban attempt failed', async () => {
    const { messageDeletionJobs, repository, service, userModerationService } = buildService([
      combinedBanCleanupRequest,
    ]);
    messageDeletionJobs.findById.mockResolvedValue(
      buildCombinedCleanupJob({
        ban_status: MessageDeletionBanStatus.FAILED,
      })
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.performDiscordBanById).toHaveBeenCalled();
    expect(messageDeletionJobs.updateBanStatus).toHaveBeenNthCalledWith(
      1,
      'cleanup-job-1',
      MessageDeletionBanStatus.PENDING
    );
    expect(messageDeletionJobs.updateBanStatus).toHaveBeenNthCalledWith(
      2,
      'cleanup-job-1',
      MessageDeletionBanStatus.SUCCEEDED
    );
    expect(repository.completed).toHaveLength(1);
  });

  it('resumes cleanup without repeating a durable successful ban', async () => {
    const { messageCleanupService, messageDeletionJobs, service, userModerationService } =
      buildService([combinedBanCleanupRequest]);
    messageDeletionJobs.findById.mockResolvedValue(
      buildCommittedCombinedCleanupJob({
        status: MessageDeletionJobStatus.EXECUTING,
      })
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectCleanupWithoutAnotherBan(userModerationService, messageCleanupService);
  });

  it('resumes post-ban work when moderator bans are later disabled', async () => {
    const {
      messageCleanupService,
      messageDeletionJobs,
      repository,
      service,
      userModerationService,
    } = buildService([combinedBanCleanupRequest], {
      moderator_ban_action_enabled: false,
    });
    messageDeletionJobs.findById.mockResolvedValue(
      buildCommittedCombinedCleanupJob({
        case_finalization_status: MessageDeletionCaseFinalizationStatus.FAILED,
        status: MessageDeletionJobStatus.COMPLETED,
      })
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expectCleanupWithoutAnotherBan(userModerationService, messageCleanupService);
    expect(repository.completed).toHaveLength(1);
  });

  it('continues the owned committed cleanup after Administrator permission is revoked', async () => {
    const {
      messageCleanupService,
      messageDeletionJobs,
      reporterMember,
      repository,
      service,
      userModerationService,
    } = buildService([combinedBanCleanupRequest]);
    messageDeletionJobs.findById.mockResolvedValue(buildCommittedCombinedCleanupJob());
    reporterMember.permissions.has.mockReturnValue(false);
    reporterMember.permissions.bitfield = 0n;
    await service.processPendingRequests();
    expect(userModerationService.performDiscordBanById).not.toHaveBeenCalled();
    expect(messageCleanupService.executeJob).toHaveBeenCalledWith('cleanup-job-1');
    expect(repository.completed).toHaveLength(1);
  });

  it('a later job update cannot let a new request adopt legacy committed cleanup after Administrator revocation', async () => {
    const { messageCleanupService, messageDeletionJobs, reporterMember, repository, service } =
      buildService([{ ...combinedBanCleanupRequest, id: 'foreign-new-request' }]);
    messageDeletionJobs.findById.mockResolvedValue(
      buildCombinedCleanupJob({
        ban_status: MessageDeletionBanStatus.SUCCEEDED,
        metadata: {},
        updated_at: new Date('2099-01-01T00:00:00.000Z'),
      })
    );
    reporterMember.permissions.has.mockReturnValue(false);
    reporterMember.permissions.bitfield = 0n;
    await service.processPendingRequests();
    expect(messageCleanupService.executeJob).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      {
        id: 'foreign-new-request',
        error: 'Message cleanup requires current Administrator permission.',
      },
    ]);
  });

  it('rejects a queued cleanup when its saved frozen generation changed', async () => {
    const request = {
      ...executeMessageCleanupRequest,
      metadata: {
        cleanup_mode: 'delete_only',
        cleanup_scope: 'last_day',
        reason: messageCleanupJob.reason,
        cleanup_preview_generation: 'old-generation',
      },
    };
    const { messageCleanupService, messageDeletionJobs, repository, service } = buildService([
      request,
    ]);
    messageDeletionJobs.findById.mockResolvedValue(messageCleanupJob);
    await service.processPendingRequests();
    expect(messageCleanupService.executeJob).not.toHaveBeenCalled();
    expect(repository.failed[0]?.error).toContain('cleanup preview changed');
  });

  it.each([false, true])(
    'runs completion hooks only after persisted completion (write fails: %s)',
    async (writeFails) => {
      const { messageDeletionJobs, repository, service, userModerationService } = buildService([
        combinedBanCleanupRequest,
      ]);
      messageDeletionJobs.findById.mockResolvedValue({
        ...messageCleanupJob,
        mode: MessageDeletionJobMode.BAN_WITH_CLEANUP,
      });
      if (writeFails)
        repository.complete.mockRejectedValueOnce(new Error('completion write failed'));

      await service.processPendingRequests();

      expect(repository.complete).toHaveBeenCalledTimes(1);
      expect(userModerationService.finalizeSuccessfulCombinedBan).toHaveBeenCalledTimes(1);
      if (writeFails) {
        expect(userModerationService.clearCombinedBanCleanupMarker).not.toHaveBeenCalled();
        expect(repository.failed).toEqual([
          { id: combinedBanCleanupRequest.id, error: 'completion write failed' },
        ]);
      } else {
        expect(userModerationService.clearCombinedBanCleanupMarker).toHaveBeenCalledTimes(1);
        expect(repository.complete.mock.invocationCallOrder[0]).toBeLessThan(
          userModerationService.clearCombinedBanCleanupMarker.mock.invocationCallOrder[0]
        );
        expect(repository.failed).toEqual([]);
      }
    }
  );

  it('retains completed cleanup when its completion hook fails', async () => {
    const { messageDeletionJobs, repository, service, userModerationService } = buildService([
      combinedBanCleanupRequest,
    ]);
    messageDeletionJobs.findById.mockResolvedValue(buildCombinedCleanupJob());
    userModerationService.clearCombinedBanCleanupMarker.mockRejectedValueOnce(
      new Error('marker write failed')
    );
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await service.processPendingRequests();
      expect(repository.completed).toHaveLength(1);
      expect(repository.failed).toEqual([]);
      expect(warning).toHaveBeenCalledWith(
        'Failed to clear completed cleanup marker for job cleanup-job-1:',
        expect.objectContaining({ message: 'marker write failed' })
      );
    } finally {
      warning.mockRestore();
    }
  });

  it('completes a recovered request without repeating durable case finalization', async () => {
    const {
      messageCleanupService,
      messageDeletionJobs,
      repository,
      service,
      userModerationService,
    } = buildService([combinedBanCleanupRequest]);
    messageDeletionJobs.findById.mockResolvedValue(
      buildCommittedCombinedCleanupJob({
        case_finalization_status: MessageDeletionCaseFinalizationStatus.SUCCEEDED,
        status: MessageDeletionJobStatus.COMPLETED,
      })
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.performDiscordBanById).not.toHaveBeenCalled();
    expect(messageCleanupService.executeJob).toHaveBeenCalledWith('cleanup-job-1');
    expect(userModerationService.finalizeSuccessfulCombinedBan).not.toHaveBeenCalled();
    expect(repository.completed).toHaveLength(1);
    expect(userModerationService.clearCombinedBanCleanupMarker).toHaveBeenCalledWith(
      'ver-1',
      'cleanup-job-1'
    );
  });

  it('leaves finalization untouched and clears the marker when cleanup fails after the ban', async () => {
    const {
      messageCleanupService,
      messageDeletionJobs,
      repository,
      service,
      userModerationService,
    } = buildService([combinedBanCleanupRequest]);
    messageDeletionJobs.findById.mockResolvedValue(buildCombinedCleanupJob());
    messageCleanupService.executeJob.mockRejectedValue(new Error('cleanup interrupted'));

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.finalizeSuccessfulCombinedBan).not.toHaveBeenCalled();
    expect(messageDeletionJobs.updateCaseFinalizationStatus).not.toHaveBeenCalled();
    expect(userModerationService.clearCombinedBanCleanupMarker).toHaveBeenCalledWith(
      'ver-1',
      'cleanup-job-1'
    );
    expect(repository.failed).toEqual([
      { id: 'combined-cleanup-request-1', error: 'cleanup interrupted' },
    ]);
  });

  it('records failed finalization and clears the marker after cleanup completes', async () => {
    const { messageDeletionJobs, repository, service, userModerationService } = buildService([
      combinedBanCleanupRequest,
    ]);
    messageDeletionJobs.findById.mockResolvedValue(buildCombinedCleanupJob());
    userModerationService.finalizeSuccessfulCombinedBan.mockRejectedValue(
      new Error('thread finalization failed')
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(messageDeletionJobs.updateCaseFinalizationStatus).toHaveBeenLastCalledWith(
      'cleanup-job-1',
      MessageDeletionCaseFinalizationStatus.FAILED
    );
    expect(userModerationService.clearCombinedBanCleanupMarker).toHaveBeenCalledWith(
      'ver-1',
      'cleanup-job-1'
    );
    expect(repository.failed).toEqual([
      { id: 'combined-cleanup-request-1', error: 'thread finalization failed' },
    ]);
  });
});
