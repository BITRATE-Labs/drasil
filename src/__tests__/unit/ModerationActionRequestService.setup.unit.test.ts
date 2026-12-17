import { ReportInstructionsManager } from '../../controllers/ReportInstructionsManager';
import { ModerationActionRequest, ModerationActionRequestType } from '../../repositories/types';
import { buildService } from './moderationActionRequestServiceTestHarness';
import {
  completeSetupVerificationRequest,
  upsertReportInstructionsRequest,
  syncModerationQueueRequest,
  clearModerationQueueRequest,
  closeResolvedThreadsRequest,
  auditCaseRoleLockdownRequest,
  applyCaseRoleLockdownRequest,
  roleIntakeRequest,
} from './moderationActionRequestServiceFixtures';

describe('ModerationActionRequestService', () => {
  it('completes setup verification through the bot-owned setup workflow', async () => {
    const {
      configService,
      notificationManager,
      productAnalyticsService,
      reportInstructionsChannel,
      repository,
      service,
      setupDiagnosticsService,
    } = buildService([completeSetupVerificationRequest]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(setupDiagnosticsService.validateSetupCandidate).toHaveBeenCalledTimes(2);
    expect(notificationManager.setupVerificationChannel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'guild-1' }),
      'role-1',
      false,
      expect.any(Function)
    );
    expect(configService.updateSetupConfiguration).toHaveBeenCalledWith('guild-1', {
      adminChannelId: 'admin-channel-1',
      caseRoleId: 'role-1',
      verificationChannelId: 'created-verification-channel',
      settingsPatch: {
        detection_response_mode: 'notify_only',
        join_detection_response_mode: null,
        message_detection_response_mode: null,
        verification_channel_permission_sync: {
          channel_id: 'created-verification-channel',
          managed_overwrites: expect.any(Array),
        },
      },
    });
    expect(productAnalyticsService.captureGuildEvent).toHaveBeenCalledWith(
      'guild-1',
      'verification setup completed',
      expect.objectContaining({
        admin_channel_configured: true,
        case_role_configured: true,
        verification_channel_configured: true,
        verification_channel_created: true,
      })
    );
    expect(productAnalyticsService.captureGuildEvent).toHaveBeenCalledWith(
      'guild-1',
      'setup wizard completed',
      { surface: 'web' }
    );
    expect(productAnalyticsService.captureGuildEvent).not.toHaveBeenCalledWith(
      'guild-1',
      'setup wizard opened',
      expect.anything()
    );
    expect(productAnalyticsService.captureGuildEvent).not.toHaveBeenCalledWith(
      'guild-1',
      'setup wizard apply queued',
      expect.anything()
    );
    expect(reportInstructionsChannel.send).toHaveBeenCalledWith(
      expect.objectContaining({
        components: expect.any(Array),
        embeds: expect.any(Array),
      })
    );
    expect(repository.metadataMerges).toEqual([
      {
        id: 'setup-verification-request-1',
        metadata: {
          previous_verification_channel_permission_sync: null,
          candidate_verification_channel_permission_sync: expect.objectContaining({
            channel_id: 'created-verification-channel',
            managed_overwrites: expect.any(Array),
          }),
        },
      },
    ]);
    expect(repository.completed).toEqual([
      {
        id: 'setup-verification-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.COMPLETE_SETUP_VERIFICATION,
          admin_channel_id: 'admin-channel-1',
          case_role_id: 'role-1',
          report_instructions_action: 'sent',
          report_instructions_channel_id: 'report-channel-1',
          report_instructions_message_id: 'report-message-1',
          server_id: 'guild-1',
          verification_channel_action: 'created',
          verification_channel_id: 'created-verification-channel',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('rejects queued setup when the actor no longer has Administrator permission', async () => {
    const { notificationManager, reporterMember, repository, service } = buildService([
      completeSetupVerificationRequest,
    ]);
    reporterMember.permissions.has.mockReturnValue(false);
    reporterMember.permissions.bitfield = 0n;

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(notificationManager.setupVerificationChannel).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'setup-verification-request-1',
        error: 'Setup requires current Administrator permission.',
      },
    ]);
  });

  it('persists verification permission provenance before syncing a selected channel', async () => {
    const previousPermissionSyncState = {
      channel_id: 'verification-channel-1',
      managed_overwrites: [
        {
          id: 'role-1',
          type: 0 as const,
          managed_bits: '7',
          original_overwrite: { existed: true, allow: '1', deny: '2' },
        },
      ],
    };
    const candidatePermissionSyncState = {
      ...previousPermissionSyncState,
      managed_overwrites: [
        {
          ...previousPermissionSyncState.managed_overwrites[0],
          original_overwrite: { existed: true, allow: '3', deny: '4' },
        },
      ],
    };
    const request: ModerationActionRequest = {
      ...completeSetupVerificationRequest,
      id: 'setup-permission-sync-request-1',
      idempotency_key: 'web:setup:complete_setup_verification:guild-1:permission-sync-1',
      metadata: {
        ...(completeSetupVerificationRequest.metadata as Record<string, unknown>),
        verification_channel_id: 'verification-channel-1',
        previous_verification_channel_permission_sync: previousPermissionSyncState,
        candidate_verification_channel_permission_sync: candidatePermissionSyncState,
      },
    };
    const { notificationManager, repository, service } = buildService([request]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(notificationManager.setupVerificationChannel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'guild-1' }),
      'role-1',
      false,
      expect.any(Function),
      'verification-channel-1',
      expect.any(Function),
      candidatePermissionSyncState
    );
    expect(repository.metadataMerges).toEqual([
      {
        id: 'setup-permission-sync-request-1',
        metadata: {
          previous_verification_channel_permission_sync: previousPermissionSyncState,
          candidate_verification_channel_permission_sync: expect.objectContaining({
            channel_id: 'verification-channel-1',
            managed_overwrites: expect.any(Array),
          }),
        },
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('does not label a full-settings repair as a wizard outcome', async () => {
    const repairRequest: ModerationActionRequest = {
      ...completeSetupVerificationRequest,
      id: 'setup-repair-request-1',
      idempotency_key: 'web:setup:complete_setup_verification:guild-1:repair-1',
      metadata: {
        admin_channel_id: 'admin-channel-1',
        case_role_id: 'role-1',
      },
    };
    const { productAnalyticsService, repository, service } = buildService([repairRequest]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(repository.completed).toHaveLength(1);
    expect(productAnalyticsService.captureGuildEvent).not.toHaveBeenCalledWith(
      'guild-1',
      'setup wizard completed',
      expect.anything()
    );
    expect(productAnalyticsService.captureGuildEvent).not.toHaveBeenCalledWith(
      'guild-1',
      'setup wizard blocked',
      expect.anything()
    );
  });

  it('clears existing report instructions when the onboarding wizard skips reports', async () => {
    const skipReportsRequest: ModerationActionRequest = {
      ...completeSetupVerificationRequest,
      id: 'setup-skip-reports-request-1',
      idempotency_key: 'web:setup:complete_setup_verification:guild-1:skip-reports-1',
      metadata: {
        admin_channel_id: 'admin-channel-1',
        case_role_id: 'role-1',
        onboarding_wizard: true,
        report_instructions_channel_id: null,
      },
    };
    const { configService, reportInstructionsMessage, repository, service } = buildService(
      [skipReportsRequest],
      {
        report_instructions_channel_id: 'report-channel-1',
        report_instructions_message_id: 'report-message-1',
      }
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(reportInstructionsMessage.delete).toHaveBeenCalled();
    expect(configService.updateServerSettings).toHaveBeenNthCalledWith(1, 'guild-1', {
      report_instructions_channel_id: null,
      report_instructions_message_channel_id: null,
      report_instructions_message_id: null,
      report_instructions_cleanup_channel_id: 'report-channel-1',
      report_instructions_cleanup_message_id: 'report-message-1',
    });
    expect(configService.updateServerSettings).toHaveBeenNthCalledWith(2, 'guild-1', {
      report_instructions_cleanup_channel_id: null,
      report_instructions_cleanup_message_id: null,
    });
    expect(repository.completed[0]?.result).toEqual(
      expect.objectContaining({
        report_instructions_action: 'cleared',
        report_instructions_channel_id: null,
        report_instructions_message_id: null,
      })
    );
  });

  it('fails setup for retry when an untracked report message cannot be removed', async () => {
    const { configService, reportInstructionsMessage, repository, service } = buildService([
      completeSetupVerificationRequest,
    ]);
    configService.updateServerSettings
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('database unavailable'));
    reportInstructionsMessage.delete.mockRejectedValueOnce(new Error('Discord unavailable'));

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'setup-verification-request-1',
        error:
          'A report panel was published, but saving or rolling it back could not be confirmed. Existing panels were retained. Retry setup to recover the message.',
      },
    ]);
  });

  it('repairs report instructions through the logged-in bot Discord client', async () => {
    const { configService, reportInstructionsChannel, repository, service } = buildService([
      upsertReportInstructionsRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(reportInstructionsChannel.send).toHaveBeenCalledWith(
      expect.objectContaining({
        components: expect.any(Array),
        embeds: expect.any(Array),
      })
    );
    expect(configService.updateServerSettings).toHaveBeenCalledWith('guild-1', {
      report_instructions_channel_id: 'report-channel-1',
      report_instructions_message_channel_id: 'report-channel-1',
      report_instructions_message_id: 'report-message-1',
      report_instructions_pending_publication: null,
    });
    expect(repository.completed).toEqual([
      {
        id: 'report-instructions-request-1',
        result: expect.objectContaining({
          action: 'sent',
          action_type: ModerationActionRequestType.UPSERT_REPORT_INSTRUCTIONS,
          channel_id: 'report-channel-1',
          message_id: 'report-message-1',
          server_id: 'guild-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('passes a web repost and its expected panel to the shared manager', async () => {
    const upsert = jest
      .spyOn(ReportInstructionsManager.prototype, 'upsertReportInstructionsMessage')
      .mockResolvedValue({ action: 'reposted', messageId: 'replacement' });
    const { guild, repository, service } = buildService([
      {
        ...upsertReportInstructionsRequest,
        metadata: {
          channel_id: 'report-channel-1',
          repost: true,
          expected_message_id: 'previous',
          expected_channel_id: 'original-channel',
        },
      },
    ]);
    await service.processPendingRequests();
    expect(guild.members.fetch).toHaveBeenCalledWith({
      user: upsertReportInstructionsRequest.actor_id,
      force: true,
    });
    expect(upsert).toHaveBeenCalledWith(
      'guild-1',
      expect.objectContaining({ id: 'report-channel-1' }),
      {
        repost: true,
        expectedMessageId: 'previous',
        expectedChannelId: 'original-channel',
      }
    );
    expect(repository.completed[0]?.result).toEqual(
      expect.objectContaining({ action: 'reposted', message_id: 'replacement' })
    );
  });

  it.each(['revoked', 'departed', 'unavailable'])(
    'rejects a queued repost when its administrator is %s',
    async (state) => {
      const upsert = jest.spyOn(
        ReportInstructionsManager.prototype,
        'upsertReportInstructionsMessage'
      );
      const { guild, reportInstructionsChannel, repository, service } = buildService([
        {
          ...upsertReportInstructionsRequest,
          metadata: {
            channel_id: 'report-channel-1',
            repost: true,
            expected_message_id: 'previous',
          },
        },
      ]);
      if (state === 'unavailable')
        guild.members.fetch.mockRejectedValue(new Error('Discord unavailable'));
      else
        guild.members.fetch.mockResolvedValue(
          state === 'departed'
            ? null
            : {
                id: upsertReportInstructionsRequest.actor_id,
                roles: { cache: new Map() },
                permissions: { bitfield: 0n, has: () => false },
              }
        );
      await service.processPendingRequests();
      expect(upsert).not.toHaveBeenCalled();
      expect(reportInstructionsChannel.send).not.toHaveBeenCalled();
      expect(repository.completed).toEqual([]);
      expect(repository.failed).toEqual([
        {
          id: upsertReportInstructionsRequest.id,
          error: 'Report panel repost requires current Administrator permission.',
        },
      ]);
    }
  );

  it.each([
    syncModerationQueueRequest,
    clearModerationQueueRequest,
    closeResolvedThreadsRequest,
    auditCaseRoleLockdownRequest,
    applyCaseRoleLockdownRequest,
    roleIntakeRequest,
  ])(
    'rechecks current Administrator permission for queued operation $action_type',
    async (request) => {
      const h = buildService([request]);
      h.reporterMember.permissions.bitfield = 1n << 5n;
      await expect(h.service.processPendingRequests()).resolves.toBe(1);
      if (request.action_type === ModerationActionRequestType.APPLY_CASE_ROLE_LOCKDOWN) {
        expect(h.repository.completed).toEqual([
          expect.objectContaining({
            result: { action_type: 'delegated_admission', state: 'denied', code: 'plan_required' },
          }),
        ]);
        expect(h.repository.failed).toEqual([]);
      } else {
        expect(h.repository.completed).toEqual([]);
        expect(h.repository.failed).toEqual([
          { id: request.id, error: 'Operation denied: permission_denied' },
        ]);
      }
      expect(h.moderationQueueService.syncServerQueue).not.toHaveBeenCalled();
      expect(h.moderationQueueService.clearServerQueue).not.toHaveBeenCalled();
      expect(h.caseThreadClosureSweepService.sweepResolvedCaseThreads).not.toHaveBeenCalled();
      expect(h.caseRoleLockdownService.auditGuild).not.toHaveBeenCalled();
      expect(h.caseRoleLockdownService.applyGuild).not.toHaveBeenCalled();
      expect(h.securityActionService.intakeRoleMembers).not.toHaveBeenCalled();
    }
  );
});
