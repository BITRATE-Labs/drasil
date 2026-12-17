import { AdminActionType, ModerationActionRequestType } from '../../repositories/types';
import {
  dismissObservedRequest,
  falsePositiveObservedRequest,
  undoObservedRequest,
  ignoreDetectionAccountingRequest,
  restoreDetectionAccountingRequest,
  kickObservedRequest,
  banObservedRequest,
} from './moderationActionRequestServiceFixtures';
import { buildService } from './moderationActionRequestServiceTestHarness';

describe('ModerationActionRequestService', () => {
  it.each([
    {
      label: 'dismisses observed detections',
      request: dismissObservedRequest,
      action: AdminActionType.DISMISS,
    },
    {
      label: 'marks observed detections false positive',
      request: falsePositiveObservedRequest,
      action: AdminActionType.FALSE_POSITIVE,
    },
  ])('$label through the logged-in bot Discord client', async ({ request, action }) => {
    const { moderator, repository, securityActionService, service } = buildService([request]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.dismissObservedDetection).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'det-1',
      moderator,
      action
    );
    expect(repository.completed).toEqual([
      {
        id: request.id,
        result: expect.objectContaining({
          action_type: request.action_type,
          detection_event_id: 'det-1',
          dismissed: true,
          target_user_id: 'user-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('undoes observed detection dismissals through the logged-in bot Discord client', async () => {
    const { moderator, repository, securityActionService, service } = buildService([
      undoObservedRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.undoObservedDetectionAction).toHaveBeenCalledWith(
      'guild-1',
      'user-1',
      'det-1',
      moderator
    );
    expect(repository.completed).toEqual([
      {
        id: 'undo-observed-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.UNDO_OBSERVED_DETECTION_ACTION,
          detection_event_id: 'det-1',
          target_user_id: 'user-1',
          undone_action: AdminActionType.FALSE_POSITIVE,
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it.each([
    {
      label: 'ignores detections for future accounting',
      request: ignoreDetectionAccountingRequest,
      method: 'excludeDetectionFromAccounting',
      reason: 'Accounting ignore reason.',
      result: { ignored: true },
    },
    {
      label: 'restores detections to future accounting',
      request: restoreDetectionAccountingRequest,
      method: 'restoreDetectionAccounting',
      reason: 'Accounting restore reason.',
      result: { restored: true },
    },
  ] as const)(
    '$label through the logged-in bot Discord client',
    async ({ request, method, reason, result }) => {
      const { moderator, repository, securityActionService, service } = buildService([request]);

      await expect(service.processPendingRequests()).resolves.toBe(1);

      expect(securityActionService[method]).toHaveBeenCalledWith(
        'guild-1',
        'det-1',
        moderator,
        reason
      );
      expect(repository.completed).toEqual([
        {
          id: request.id,
          result: expect.objectContaining({
            action_type: request.action_type,
            detection_event_id: 'det-1',
            ...result,
            target_user_id: 'user-1',
          }),
        },
      ]);
      expect(repository.failed).toEqual([]);
    }
  );

  it('kicks observed alert users through the logged-in bot Discord client', async () => {
    const { member, moderator, repository, securityActionService, service } = buildService(
      [kickObservedRequest],
      { observed_action_kick_enabled: true }
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.kickObservedDetection).toHaveBeenCalledWith(
      member,
      'det-1',
      moderator,
      'Observed kick reason.'
    );
    expect(repository.completed).toEqual([
      {
        id: 'kick-observed-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.KICK_OBSERVED_DETECTION,
          detection_event_id: 'det-1',
          kicked: true,
          target_user_id: 'user-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it.each(['web_report', 'discord_interaction'] as const)(
    'defaults an empty optional %s ban reason at execution',
    async (actor_surface) => {
      const request = {
        ...banObservedRequest,
        actor_surface,
        metadata: { report_ban_attempt_token: 'attempt-1', reason: '' },
      };
      const { member, moderator, repository, securityActionService, service } = buildService([
        request,
      ]);
      await expect(service.processPendingRequests()).resolves.toBe(1);
      expect(securityActionService.banObservedDetection).toHaveBeenCalledWith(
        member,
        'det-1',
        moderator,
        'Banned from observed suspicious notification',
        request
      );
      expect(repository.failed).toEqual([]);
      expect(repository.completed).toHaveLength(1);
    }
  );

  it('bans observed alert users through the logged-in bot Discord client', async () => {
    const { member, moderator, repository, securityActionService, service } = buildService([
      banObservedRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.banObservedDetection).toHaveBeenCalledWith(
      member,
      'det-1',
      moderator,
      'Observed ban reason.',
      banObservedRequest
    );
    expect(securityActionService.banObservedDetectionById).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([
      {
        id: 'ban-observed-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.BAN_OBSERVED_DETECTION,
          ban_by_id: false,
          observed_ban_result: { status: 'banned' },
          detection_event_id: 'det-1',
          target_user_id: 'user-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('bans departed observed alert users by ID through the logged-in bot Discord client', async () => {
    const { guild, moderator, repository, securityActionService, service } = buildService([
      banObservedRequest,
    ]);
    guild.members.fetch
      .mockResolvedValueOnce({
        id: 'moderator-1',
        permissions: { has: () => true, bitfield: 8n },
        roles: { cache: new Map() },
      } as never)
      .mockRejectedValueOnce({ code: 10007 });

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
    expect(securityActionService.banObservedDetectionById).toHaveBeenCalledWith(
      guild,
      'user-1',
      'det-1',
      moderator,
      'Observed ban reason.',
      banObservedRequest
    );
    expect(repository.completed).toEqual([
      {
        id: 'ban-observed-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.BAN_OBSERVED_DETECTION,
          ban_by_id: true,
          observed_ban_result: { status: 'banned' },
          detection_event_id: 'det-1',
          target_user_id: 'user-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });
});
