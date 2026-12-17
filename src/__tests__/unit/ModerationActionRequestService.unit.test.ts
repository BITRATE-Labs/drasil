import { ModerationActionRequestService } from '../../services/ModerationActionRequestService';
import { ModerationActionRequestType } from '../../repositories/types';
import { getReportBanAttemptToken } from '../../repositories/ModerationActionRequestRepository';
import { parseReportBanState } from '../../utils/reportBanState';
import {
  banObservedRequest,
  baseRequest,
  kickRequest,
  banRequest,
  banByIdRequest,
  verifyRequest,
  refreshNotificationRequest,
} from './moderationActionRequestServiceFixtures';
import { buildService } from './moderationActionRequestServiceTestHarness';

describe('ModerationActionRequestService', () => {
  it.each([true, false])(
    'contains malformed report-ban state at the worker boundary (heartbeat: %s)',
    async (runHeartbeat) => {
      jest.useFakeTimers();
      const metadata = {
        reason: 'Observed ban reason.',
        report_ban_attempt_token: 'owned-attempt',
        report_ban_retry_count: 'bad',
        report_ban_case_ids: ['owned-case'],
        evidence: { message_id: 'retained-message' },
      };
      const request = { ...banObservedRequest, metadata };
      const { repository, securityActionService, service, guild } = buildService([request]);
      const heartbeat = jest.spyOn(repository, 'heartbeat');
      const fail = jest.spyOn(repository, 'fail');
      securityActionService.banObservedDetection.mockImplementation(async () => {
        if (runHeartbeat) {
          expect(() => jest.advanceTimersByTime(60_000)).not.toThrow();
        }
        parseReportBanState(request.metadata);
        return { status: 'banned' };
      });

      try {
        await expect(service.processPendingRequests()).resolves.toBe(1);
        if (runHeartbeat) {
          expect(heartbeat).toHaveBeenCalledWith(request.id, 'owned-attempt');
        }
        expect(fail).toHaveBeenCalledWith(
          request.id,
          expect.stringContaining('report_ban_retry_count'),
          'owned-attempt'
        );
        expect(repository.completed).toEqual([]);
        expect(guild.bans.create).not.toHaveBeenCalled();
        expect(repository.byId.get(request.id)?.metadata).toEqual(metadata);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it.each([{}, { report_ban_attempt_token: null }, { report_ban_attempt_token: 42 }])(
    'reads no attempt token from %p without weakening full-state validation',
    (metadata) => {
      expect(getReportBanAttemptToken({ ...baseRequest, metadata })).toBeUndefined();
      expect(() => parseReportBanState({ ...metadata, report_ban_retry_count: 'bad' })).toThrow();
    }
  );

  it('runs bounded MCP maintenance while disabled and isolates its failure from ordinary moderation', async () => {
    const { application, repository, productAnalyticsService } = buildService();
    const previous = process.env.DRASIL_MCP_ENABLED;
    process.env.DRASIL_MCP_ENABLED = 'false';
    let calls = 0;
    const service = new ModerationActionRequestService(
      repository,
      {
        ...application,
        delegation: {
          pruneExpiredMcpData: async () => {
            calls++;
            throw new Error('PRIVATE_MAINTENANCE');
          },
          authorizeDelegatedRequest: async () => ({ kind: 'ordinary' }),
          complete: async () => {},
        },
      },
      productAnalyticsService as never
    );
    try {
      expect(await service.processPendingRequests()).toBe(1);
      expect(calls).toBe(1);
      expect(repository.completed).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.DRASIL_MCP_ENABLED;
      else process.env.DRASIL_MCP_ENABLED = previous;
    }
  });

  it.each([kickRequest, banRequest, banByIdRequest])(
    'rejects a queued web $action_type when the same case reopened before execution',
    async (request) => {
      const { service, repository, verificationEventRepository, userModerationService } =
        buildService([request]);
      verificationEventRepository.findById.mockResolvedValue({
        id: 'ver-1',
        server_id: 'guild-1',
        user_id: 'user-1',
        status: 'pending',
        case_revision: 4,
      });
      await service.processPendingRequests();
      expect(repository.completed).toHaveLength(0);
      expect(repository.failed).toEqual([
        { id: request.id, error: 'Case action denied: stale_state' },
      ]);
      expect(userModerationService.kickUser).not.toHaveBeenCalled();
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(userModerationService.banUserById).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, -1, 2.5, '2'])(
    'rejects a web case ban missing a valid confirmed revision (%s)',
    async (revision) => {
      const { service, repository, userModerationService } = buildService([
        {
          ...banRequest,
          metadata: {
            reason: 'Reviewed',
            ...(revision === undefined ? {} : { expected_case_revision: revision }),
          },
        },
      ]);
      await service.processPendingRequests();
      expect(repository.completed).toHaveLength(0);
      expect(repository.failed).toEqual([
        { id: banRequest.id, error: 'Case action denied: stale_state' },
      ]);
      expect(userModerationService.banUser).not.toHaveBeenCalled();
    }
  );

  it('denies a queued verification after actor permissions are revoked', async () => {
    const { service, reporterMember, repository, userModerationService } = buildService([
      verifyRequest,
    ]);
    reporterMember.permissions.bitfield = 0n;
    await service.processPendingRequests();
    expect(userModerationService.verifyUser).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      { id: verifyRequest.id, error: 'Case action denied: permission_denied' },
    ]);
  });

  it('denies a queued verification for a different case subject', async () => {
    const { service, repository, verificationEventRepository, userModerationService } =
      buildService([verifyRequest]);
    verificationEventRepository.findById.mockResolvedValue({
      id: 'ver-1',
      server_id: 'guild-1',
      user_id: 'another-user',
      status: 'pending',
    });
    await service.processPendingRequests();
    expect(userModerationService.verifyUser).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([
      { id: verifyRequest.id, error: 'Case action denied: binding_mismatch' },
    ]);
  });

  it('fails closed when fresh case policy cannot be read', async () => {
    const { service, repository, configService, userModerationService } = buildService([
      verifyRequest,
    ]);
    configService.getServerConfig.mockRejectedValueOnce(new Error('Policy read failed'));
    await service.processPendingRequests();
    expect(userModerationService.verifyUser).not.toHaveBeenCalled();
    expect(repository.failed).toEqual([{ id: verifyRequest.id, error: 'Policy read failed' }]);
    expect(configService.getServerConfig).toHaveBeenCalledWith('guild-1', {
      forceRefresh: true,
      failOnReadError: true,
    });
  });

  it('fails invalid open-case requests without calling moderation side effects', async () => {
    const { repository, securityActionService, service, userModerationService } = buildService([
      { ...baseRequest, target_user_id: null },
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.openObservedDetectionCase).not.toHaveBeenCalled();
    expect(securityActionService.openAdminCase).not.toHaveBeenCalled();
    expect(securityActionService.handleManualFlag).not.toHaveBeenCalled();
    expect(securityActionService.banObservedDetection).not.toHaveBeenCalled();
    expect(securityActionService.banObservedDetectionById).not.toHaveBeenCalled();
    expect(securityActionService.dismissObservedDetection).not.toHaveBeenCalled();
    expect(securityActionService.kickObservedDetection).not.toHaveBeenCalled();
    expect(securityActionService.repairActiveCase).not.toHaveBeenCalled();
    expect(securityActionService.reopenVerification).not.toHaveBeenCalled();
    expect(userModerationService.verifyUser).not.toHaveBeenCalled();
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(userModerationService.closeCaseNoAction).not.toHaveBeenCalled();
    expect(userModerationService.syncAlreadyBannedUser).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'request-1',
        error: expect.stringContaining('target_user_id'),
      },
    ]);
  });

  it('fails invalid case action requests without calling moderation side effects', async () => {
    const { repository, securityActionService, service, userModerationService } = buildService([
      { ...verifyRequest, verification_event_id: null },
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(userModerationService.verifyUser).not.toHaveBeenCalled();
    expect(userModerationService.kickUser).not.toHaveBeenCalled();
    expect(userModerationService.banUser).not.toHaveBeenCalled();
    expect(userModerationService.banUserById).not.toHaveBeenCalled();
    expect(userModerationService.closeCaseNoAction).not.toHaveBeenCalled();
    expect(userModerationService.syncAlreadyBannedUser).not.toHaveBeenCalled();
    expect(securityActionService.refreshCaseNotification).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'verify-request-1',
        error: expect.stringContaining('caseId'),
      },
    ]);
  });

  it('fails invalid refresh-notification requests without calling Discord updates', async () => {
    const { repository, securityActionService, service } = buildService([
      { ...refreshNotificationRequest, verification_event_id: null },
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.refreshCaseNotification).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'refresh-notification-request-1',
        error: expect.stringContaining('caseId'),
      },
    ]);
  });

  it('fails unknown persisted actions before any external effect', async () => {
    const { repository, service, client } = buildService([
      { ...baseRequest, action_type: 'future_unknown_action' as ModerationActionRequestType },
    ]);
    await expect(service.processPendingRequests()).resolves.toBe(1);
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toHaveLength(1);
    expect(client.guilds.fetch).not.toHaveBeenCalled();
    expect(client.users.fetch).not.toHaveBeenCalled();
  });

  it('returns zero when no action request is queued', async () => {
    const { repository, service } = buildService([]);

    await expect(service.processPendingRequests()).resolves.toBe(0);

    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([]);
  });
});
