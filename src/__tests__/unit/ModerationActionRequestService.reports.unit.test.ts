import type { ObservedBanResult } from '@drasil/application';
import type { Prisma } from '../../db/prisma';
import { ModerationActionRequest, ModerationActionRequestType } from '../../repositories/types';
import { buildService } from './moderationActionRequestServiceTestHarness';
import {
  openAdminCaseRequest,
  manualFlagRequest,
  submitUserReportRequest,
  startReportIntakeRequest,
  closeReportIntakeRequest,
  banObservedRequest,
} from './moderationActionRequestServiceFixtures';

describe('ModerationActionRequestService', () => {
  it('opens observed cases through the logged-in bot Discord client', async () => {
    const { repository, securityActionService, service, member, moderator } = buildService();

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.openObservedDetectionCase).toHaveBeenCalledWith(
      member,
      'det-1',
      moderator
    );
    expect(repository.completed).toEqual([
      {
        id: 'request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.OPEN_CASE_FROM_OBSERVED_DETECTION,
          detection_event_id: 'det-1',
          opened: true,
          target_user_id: 'user-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('opens admin cases by user through the logged-in bot Discord client', async () => {
    const { member, moderator, repository, securityActionService, service } = buildService([
      openAdminCaseRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.openAdminCase).toHaveBeenCalledWith(member, moderator, {
      action: 'open_case',
      metadata: {
        requested_surface: 'web',
        web_action: 'open_admin_case',
      },
      reason: 'Manual case reason.',
    });
    expect(repository.completed).toEqual([
      {
        id: 'open-admin-case-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.OPEN_ADMIN_CASE,
          case_role_active: true,
          case_role_attempted: true,
          opened: true,
          target_user_id: 'user-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('opens admin cases with selected source message context from web history', async () => {
    const sourceRequest: ModerationActionRequest = {
      ...openAdminCaseRequest,
      detection_event_id: 'det-source-1',
      id: 'open-admin-source-request-1',
      metadata: {
        reason: 'Source message review.',
        source: 'message_context_case',
        source_channel_id: 'source-channel-1',
        source_message_id: 'source-message-1',
      },
    };
    const { member, moderator, repository, securityActionService, service, sourceMessage } =
      buildService([sourceRequest]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.openAdminCase).toHaveBeenCalledWith(member, moderator, {
      action: 'open_case',
      metadata: {
        requested_surface: 'web',
        source: 'message_context_case',
        source_channel_id: 'source-channel-1',
        source_message_id: 'source-message-1',
        web_action: 'open_admin_case',
      },
      reason: 'Source message review.',
      sourceMessage,
    });
    expect(repository.completed).toEqual([
      {
        id: 'open-admin-source-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.OPEN_ADMIN_CASE,
          detection_event_id: 'det-source-1',
          opened: true,
          source_channel_id: 'source-channel-1',
          source_message_fetched: true,
          source_message_id: 'source-message-1',
          target_user_id: 'user-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('manually flags users through the logged-in bot Discord client', async () => {
    const { member, moderator, repository, securityActionService, service } = buildService([
      manualFlagRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.handleManualFlag).toHaveBeenCalledWith(
      member,
      moderator,
      'Manual flag reason.'
    );
    expect(repository.completed).toEqual([
      {
        id: 'manual-flag-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.MANUAL_FLAG_USER,
          flagged: true,
          target_user_id: 'user-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('submits user reports through the logged-in bot Discord client', async () => {
    const { member, moderator, repository, securityActionService, service } = buildService([
      submitUserReportRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.handleUserReport).toHaveBeenCalledWith(
      member,
      moderator,
      'Report reason.'
    );
    expect(repository.completed).toEqual([
      {
        id: 'submit-user-report-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.SUBMIT_USER_REPORT,
          reporter_id: 'moderator-1',
          server_id: 'guild-1',
          submitted: true,
          target_user_id: 'user-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('starts guided report intake through the logged-in bot Discord client', async () => {
    const {
      adminChannel,
      reportInstructionsChannel,
      reportIntakeService,
      reportIntakeThread,
      reporterMember,
      repository,
      service,
      threadManager,
    } = buildService([startReportIntakeRequest]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(reportIntakeService.findOpenIntakeForReporter).toHaveBeenCalledWith({
      reporterId: 'moderator-1',
      serverId: 'guild-1',
    });
    expect(threadManager.createReportIntakeThread).toHaveBeenCalledWith(
      reportInstructionsChannel,
      reporterMember
    );
    expect(reportIntakeService.openIntakeFromThread).toHaveBeenCalledWith({
      channelId: 'report-channel-1',
      reporter: reporterMember,
      serverId: 'guild-1',
      threadId: 'report-thread-1',
    });
    expect(threadManager.activateReportIntakeThread).toHaveBeenCalledWith(
      reportIntakeThread,
      reporterMember,
      'intake-1'
    );
    expect(adminChannel.send).toHaveBeenCalledWith(
      expect.objectContaining({
        components: expect.any(Array),
        embeds: expect.any(Array),
      })
    );
    expect(repository.completed).toEqual([
      {
        id: 'start-report-intake-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.START_REPORT_INTAKE,
          channel_id: 'report-channel-1',
          intake_id: 'intake-1',
          opened: true,
          reporter_id: 'moderator-1',
          server_id: 'guild-1',
          thread_id: 'report-thread-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('closes open report intake threads through the logged-in bot Discord client', async () => {
    const { reportIntakeService, reportIntakeThread, repository, service } = buildService([
      closeReportIntakeRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(reportIntakeService.findIntakeById).toHaveBeenCalledWith('intake-1');
    expect(reportIntakeService.closeIntakeForThread).toHaveBeenCalledWith({
      closedById: 'moderator-1',
      closedByStaff: false,
      threadId: 'report-thread-1',
    });
    expect(reportIntakeThread.send).toHaveBeenCalledWith({
      allowedMentions: { parse: [] },
      content: 'Report cancelled. No report was submitted.',
    });
    expect(reportIntakeThread.setArchived).toHaveBeenCalledWith(true, 'Report intake closed');
    expect(repository.completed).toEqual([
      {
        id: 'close-report-intake-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.CLOSE_REPORT_INTAKE,
          closed: true,
          report_intake_id: 'intake-1',
          server_id: 'guild-1',
          thread_archived: true,
          thread_id: 'report-thread-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('records the actual failed archive without failing the saved report closeout', async () => {
    const { reportIntakeThread, repository, service } = buildService([closeReportIntakeRequest]);
    reportIntakeThread.setArchived.mockRejectedValueOnce(new Error('archive denied'));
    await service.processPendingRequests();
    expect(repository.completed).toContainEqual(
      expect.objectContaining({
        result: expect.objectContaining({
          closed: true,
          thread_archived: false,
          message:
            "Report cancelled. No report was submitted.\nDrasil couldn't archive this thread.",
        }),
      })
    );
    expect(repository.failed).toEqual([]);
  });

  it('recognizes an already archived report thread', async () => {
    const { reportIntakeThread, repository, service } = buildService([closeReportIntakeRequest]);
    reportIntakeThread.archived = true;
    await service.processPendingRequests();
    expect(reportIntakeThread.setArchived).not.toHaveBeenCalled();
    expect(repository.completed).toContainEqual(
      expect.objectContaining({ result: expect.objectContaining({ thread_archived: true }) })
    );
  });

  it('fails invalid manual-flag requests without calling moderation side effects', async () => {
    const { repository, securityActionService, service } = buildService([
      { ...manualFlagRequest, target_user_id: null },
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.handleManualFlag).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'manual-flag-request-1',
        error: expect.stringContaining('target_user_id'),
      },
    ]);
  });

  it('rejects a stale report-ban attempt before enforcement', async () => {
    const { repository, securityActionService, service } = buildService([banObservedRequest]);
    repository.byId.set(banObservedRequest.id, {
      ...banObservedRequest,
      metadata: {
        ...(banObservedRequest.metadata as Prisma.JsonObject),
        report_ban_attempt_token: 'new-owner',
      },
    });
    const fail = jest.spyOn(repository, 'fail');

    await service.processPendingRequests();

    expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
    expect(securityActionService.banObservedDetectionById).not.toHaveBeenCalled();
    expect(securityActionService.reconcileReportBan).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(
      banObservedRequest.id,
      'Detection action denied: binding_mismatch',
      'attempt-1'
    );
  });

  it.each([
    {
      phase: 'discord_confirmed',
      result: { status: 'banned_updates_pending', operationId: banObservedRequest.id },
    },
    {
      phase: 'reconciliation_required',
      result: { status: 'ban_outcome_unknown', operationId: banObservedRequest.id },
    },
  ] satisfies Array<{ phase: string; result: ObservedBanResult }>)(
    'preserves $phase report-ban recovery receipts without repeating enforcement',
    async ({ phase, result }) => {
      const { application, repository, reporterMember, securityActionService, service } =
        buildService([]);
      const recovery = {
        ...banObservedRequest,
        metadata: { report_ban_attempt_token: 'recovery-attempt', report_ban_phase: phase },
      };
      repository.byId.set(recovery.id, recovery);
      jest.spyOn(repository, 'claimReportBanReconciliation').mockResolvedValueOnce(recovery);
      const evidence = jest.spyOn(application.caseConfirmations, 'recordVerified');
      reporterMember.permissions.bitfield = 0n;
      securityActionService.reconcileReportBan.mockResolvedValueOnce(result);

      await expect(service.processPendingRequests()).resolves.toBe(0);

      expect(evidence).not.toHaveBeenCalled();
      expect(securityActionService.reconcileReportBan).toHaveBeenCalledWith(recovery);
      expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
      expect(securityActionService.banObservedDetectionById).not.toHaveBeenCalled();
      expect(repository.complete).toHaveBeenCalledWith(
        recovery.id,
        expect.objectContaining({
          action_type: 'ban_observed_detection',
          observed_ban_result: result,
        }),
        'recovery-attempt'
      );
    }
  );

  it('does not record another completion for already-handled report-ban recovery', async () => {
    const { repository, securityActionService, service } = buildService([]);
    const recovery = {
      ...banObservedRequest,
      result: { observed_ban_result: { status: 'banned' } },
    };
    repository.byId.set(recovery.id, recovery);
    jest.spyOn(repository, 'claimReportBanReconciliation').mockResolvedValueOnce(recovery);

    await service.processPendingRequests();

    expect(repository.complete).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([]);
    expect(securityActionService.reconcileReportBan).not.toHaveBeenCalled();
    expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
    expect(securityActionService.banObservedDetectionById).not.toHaveBeenCalled();
  });

  it('recovers recorded report-ban enforcement after a completion write fails without banning twice', async () => {
    const { repository, reporterMember, securityActionService, service } = buildService([
      banObservedRequest,
    ]);
    const committed = {
      ...banObservedRequest,
      metadata: { report_ban_attempt_token: 'attempt-1', report_ban_phase: 'discord_confirmed' },
    };
    securityActionService.banObservedDetection.mockImplementationOnce(async () => {
      repository.byId.set(committed.id, committed);
      return { status: 'banned' };
    });
    repository.complete.mockRejectedValueOnce(new Error('completion interrupted'));
    await service.processPendingRequests();
    expect(repository.failed).toEqual([{ id: committed.id, error: 'completion interrupted' }]);

    const recovery = {
      ...committed,
      metadata: { ...committed.metadata, report_ban_attempt_token: 'reclaimed-attempt' },
    };
    repository.byId.set(recovery.id, recovery);
    jest.spyOn(repository, 'claimReportBanReconciliation').mockResolvedValueOnce(recovery);
    reporterMember.permissions.bitfield = 0n;
    await service.processPendingRequests();

    expect(securityActionService.banObservedDetection).toHaveBeenCalledTimes(1);
    expect(securityActionService.banObservedDetectionById).not.toHaveBeenCalled();
    expect(securityActionService.reconcileReportBan).toHaveBeenCalledWith(recovery);
    expect(repository.complete).toHaveBeenLastCalledWith(
      recovery.id,
      expect.objectContaining({
        observed_ban_result: { status: 'banned' },
      }),
      'reclaimed-attempt'
    );
  });
});
