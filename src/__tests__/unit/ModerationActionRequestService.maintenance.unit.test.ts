import { ModerationActionRequestType } from '../../repositories/types';
import { buildService } from './moderationActionRequestServiceTestHarness';
import {
  syncModerationQueueRequest,
  clearModerationQueueRequest,
  closeResolvedThreadsRequest,
  auditCaseRoleLockdownRequest,
  applyCaseRoleLockdownRequest,
  roleIntakeRequest,
} from './moderationActionRequestServiceFixtures';

describe('ModerationActionRequestService', () => {
  it('syncs moderation queue mirrors through the logged-in bot Discord client', async () => {
    const { moderationQueueService, repository, service } = buildService([
      syncModerationQueueRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(moderationQueueService.syncServerQueue).toHaveBeenCalledWith('guild-1');
    expect(repository.completed).toEqual([
      {
        id: 'sync-queue-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.SYNC_MODERATION_QUEUE,
          server_id: 'guild-1',
          synced: true,
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('clears moderation queue mirrors through the logged-in bot Discord client', async () => {
    const { moderationQueueService, repository, service } = buildService([
      clearModerationQueueRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(moderationQueueService.clearServerQueue).toHaveBeenCalledWith('guild-1');
    expect(repository.completed).toEqual([
      {
        id: 'clear-queue-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.CLEAR_MODERATION_QUEUE,
          removed_count: 3,
          server_id: 'guild-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('queues resolved-thread closure sweeps through the bot-owned sweep service', async () => {
    const { caseThreadClosureSweepService, repository, service } = buildService([
      closeResolvedThreadsRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(caseThreadClosureSweepService.sweepResolvedCaseThreads).toHaveBeenCalledWith({
      days: 45,
      execute: true,
      limit: 50,
      serverId: 'guild-1',
    });
    expect(repository.completed).toEqual([
      {
        id: 'close-resolved-threads-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.CLOSE_RESOLVED_CASE_THREADS,
          already_closed_threads: 2,
          checked_cases: 7,
          checked_threads: 10,
          closed_threads: 4,
          days: 45,
          execute: true,
          failed_threads: 1,
          limit: 50,
          missing_threads: 3,
          server_id: 'guild-1',
          would_close_threads: 4,
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('queues case-role lockdown audits through the bot-owned lockdown service', async () => {
    const { caseRoleLockdownService, repository, service } = buildService([
      auditCaseRoleLockdownRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(caseRoleLockdownService.auditGuild).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([
      {
        id: 'audit-lockdown-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.AUDIT_CASE_ROLE_LOCKDOWN,
          restriction_audit: expect.objectContaining({ schemaVersion: 1, revision: 'r1' }),
          audit_request_id: 'audit-lockdown-request-1',
          server_id: 'guild-1',
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('legacy queued lockdown apply returns plan_required without writes', async () => {
    const { caseRoleLockdownService, repository, service } = buildService([
      applyCaseRoleLockdownRequest,
    ]);
    await expect(service.processPendingRequests()).resolves.toBe(1);
    expect(caseRoleLockdownService.applyGuild).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([
      expect.objectContaining({
        id: 'apply-lockdown-request-1',
        result: { action_type: 'delegated_admission', state: 'denied', code: 'plan_required' },
      }),
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('queues role intake through the bot-owned security service', async () => {
    const { moderator, repository, role, securityActionService, service } = buildService([
      roleIntakeRequest,
    ]);

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.intakeRoleMembers).toHaveBeenCalledWith({
      action: 'open_case',
      execute: true,
      limit: 25,
      moderator,
      reason: 'Bulk intake reason.',
      role,
    });
    expect(repository.completed).toEqual([
      {
        id: 'role-intake-request-1',
        result: expect.objectContaining({
          action_type: ModerationActionRequestType.INTAKE_ROLE_MEMBERS,
          batch_id: 'role-intake-batch-1',
          eligible_members: 10,
          execute: true,
          failed: 1,
          opened: 8,
          processed: 9,
          role_id: 'role-1',
          role_name: 'Manual Intake',
          server_id: 'guild-1',
          skipped_active_cases: 1,
          skipped_bots: 2,
          skipped_over_limit: 3,
          total_members: 15,
        }),
      },
    ]);
    expect(repository.failed).toEqual([]);
  });

  it('fails role intake execution when configured policy requires a reason', async () => {
    const { repository, securityActionService, service } = buildService(
      [{ ...roleIntakeRequest, metadata: { execute: true, role_id: 'role-1' } }],
      { admin_case_open_requires_reason: true }
    );

    await expect(service.processPendingRequests()).resolves.toBe(1);

    expect(securityActionService.intakeRoleMembers).not.toHaveBeenCalled();
    expect(repository.completed).toEqual([]);
    expect(repository.failed).toEqual([
      {
        id: 'role-intake-request-1',
        error: 'Role intake execution requires a case reason.',
      },
    ]);
  });
});
