import { ModerationActionRequestType } from '../../repositories/types';
import { buildService } from './moderationActionRequestServiceTestHarness';
import {
  verifyRequest,
  closeNoActionRequest,
  kickRequest,
  banRequest,
  banByIdRequest,
  kickObservedRequest,
  banObservedRequest,
  openAdminCaseRequest,
  repairRequest,
  reopenRequest,
  refreshNotificationRequest,
  syncExistingBanRequest,
} from './moderationActionRequestServiceFixtures';

describe('ModerationActionRequestService', () => {
  it('verifies case users through the logged-in bot Discord client', async () => {
    const { member, moderator, repository, service, userModerationService } = buildService([
      verifyRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.verifyUser).toHaveBeenCalledWith(member, moderator);
    expect(repository.completed).toEqual([
      {
        id: 'verify-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.VERIFY_CASE_USER,
          target_user_id: 'user-1',
          verification_event_id: 'ver-1',
          verified: true,
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('closes cases with no action through the logged-in bot Discord client', async () => {
    const { guild, moderator, repository, service, userModerationService } = buildService([
      closeNoActionRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.closeCaseNoAction).toHaveBeenCalledWith(
      guild,
      'user-1',
      moderator,
      'Closed with no action from the web moderation workbench.'
    );
    expect(repository.completed).toEqual([
      {
        id: 'close-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.CLOSE_CASE_NO_ACTION,
          closed_count: 1,
          target_user_id: 'user-1',
          verification_event_id: 'ver-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it.each([
    {
      label: 'kicks case users',
      request: kickRequest,
      method: 'kickUser',
      reason: 'Kick reason.',
      result: { kicked: true },
    },
    {
      label: 'bans case users',
      request: banRequest,
      method: 'banUser',
      reason: 'Ban reason.',
      result: { banned: true },
    },
  ] as const)(
    '$label through the logged-in bot Discord client',
    async ({ request, method, reason, result }) => {
      const { member, moderator, repository, service, userModerationService } = buildService([
        request,
      ]);

      await expect(service.processPendingRequests()).resolves.toBe(1);

      expect(userModerationService[method]).toHaveBeenCalledWith(
        member,
        reason,
        moderator,
        undefined,
        undefined,
        { caseId: 'ver-1', revision: 2 }
      );
      expect(repository.completed).toEqual([
        {
          id: request.id,
          result: expect.objectContaining({
            action_type: request.action_type,
            ...result,
            target_user_id: 'user-1',
            verification_event_id: 'ver-1',
          }),
        },
      ]);
      expect(repository.failed).toEqual([]);
    }
  );

  it('bans departed case users by ID through the logged-in bot Discord client', async () => {
    const { guild, moderator, repository, service, userModerationService } = buildService([
      banByIdRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.banUserById).toHaveBeenCalledWith(
      guild,
      'user-1',
      'Ban by ID reason.',
      moderator,
      undefined,
      undefined,
      { caseId: 'ver-1', revision: 2 }
    );
    expect(repository.completed).toEqual([
      {
        id: 'ban-id-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.BAN_CASE_USER_BY_ID,
          banned: true,
          target_user_id: 'user-1',
          verification_event_id: 'ver-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('fails destructive case requests when server policy blocks them', async () => {
    const { repository, service, userModerationService } = buildService([banRequest], {
      moderator_ban_action_enabled: false,
    });

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'ban-request-1',
        error: 'Case action denied: policy_disabled',
      },
    ]);
  });

  it('fails destructive case requests when a required reason is missing', async () => {
    const { repository, service, userModerationService } = buildService(
      [{ ...kickRequest, metadata: { expected_case_revision: 2 } }],
      {
        moderator_kick_action_requires_reason: true,
      }
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'kick-request-1',
        error: 'Case action denied: reason_required',
      },
    ]);
  });

  it('fails observed kick requests when server policy blocks them', async () => {
    const { repository, securityActionService, service } = buildService([kickObservedRequest]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.kickObservedDetection).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'kick-observed-request-1',
        error: 'Detection action denied: policy_disabled',
      },
    ]);
  });

  it.each([
    { actor_surface: 'web_report', metadata: {} },
    { actor_surface: 'web_report', metadata: { reason: '' } },
    { actor_surface: 'discord_interaction', metadata: { reason: '' } },
  ])(
    'rejects a queued ban without a reason when current policy requires one: %j',
    async ({ actor_surface, metadata }) => {
      const { repository, securityActionService, service } = buildService(
        [
          {
            ...banObservedRequest,
            actor_surface,
            metadata: { report_ban_attempt_token: 'attempt-1', ...metadata },
          },
        ],
        {
          moderator_ban_action_requires_reason: true,
        }
      );
      await expect(service.processPendingRequests()).resolves.toBe(1);

      expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
      expect(securityActionService.banObservedDetectionById).not.toHaveBeenCalled();
      expect(repository.completed).toEqual([]);
      expect(repository.failed).toEqual([
        {
          id: 'ban-observed-request-1',
          error: 'Detection action denied: reason_required',
        },
      ]);
    }
  );

  it('fails open-admin-case requests when a required reason is missing', async () => {
    const { repository, securityActionService, service } = buildService(
      [{ ...openAdminCaseRequest, metadata: {} }],
      {
        admin_case_open_requires_reason: true,
      }
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.openAdminCase).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'open-admin-case-request-1',
        error: 'Case action denied: reason_required',
      },
    ]);
  });

  it('repairs active cases through the logged-in bot Discord client', async () => {
    const { member, repository, securityActionService, service } = buildService([repairRequest]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.repairActiveCase).toHaveBeenCalledWith(member);
    expect(repository.completed).toEqual([
      {
        id: 'repair-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.REPAIR_ACTIVE_CASE,
          repaired: true,
          target_user_id: 'user-1',
          thread_created: true,
          verification_event_id: 'ver-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('reopens cases through the logged-in bot Discord client', async () => {
    const { moderator, repository, securityActionService, service } = buildService([reopenRequest]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.reopenVerification).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ver-1', server_id: 'guild-1', user_id: 'user-1' }),
      moderator
    );
    expect(repository.completed).toEqual([
      {
        id: 'reopen-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.REOPEN_CASE,
          reopened: true,
          target_user_id: 'user-1',
          verification_event_id: 'ver-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('refreshes case notifications through the logged-in bot Discord client', async () => {
    const { repository, securityActionService, service, targetUser } = buildService([
      refreshNotificationRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.refreshCaseNotification).toHaveBeenCalledWith(
      'guild-1',
      targetUser,
      'ver-1'
    );
    expect(repository.completed).toEqual([
      {
        id: 'refresh-notification-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.REFRESH_CASE_NOTIFICATION,
          message: 'Refreshed pending case notification for target#0001.',
          notification_channel_id: 'admin-channel-1',
          notification_message_id: 'admin-message-1',
          refreshed: true,
          status: 'pending',
          target_user_id: 'user-1',
          verification_event_id: 'ver-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('syncs existing Discord bans through the logged-in bot Discord client', async () => {
    const { guild, moderator, repository, service, userModerationService } = buildService([
      syncExistingBanRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.syncAlreadyBannedUser).toHaveBeenCalledWith(
      guild,
      'user-1',
      moderator
    );
    expect(repository.completed).toEqual([
      {
        id: 'sync-ban-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.SYNC_EXISTING_BAN,
          synced_count: 1,
          target_user_id: 'user-1',
          verification_event_id: 'ver-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });
});
