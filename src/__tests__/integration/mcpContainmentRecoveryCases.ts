import {
  createBotMessageCleanupRuntime,
  type BotMessageCleanupDependencies,
} from '../../application/adapters/messageCleanup';
import {
  createBotQuarantineRuntime,
  type BotQuarantineDependencies,
} from '../../application/adapters/quarantine';
import { MessageDeletionJobRepository } from '../../repositories/MessageDeletionJobRepository';
import {
  MessageCleanupService,
  type MessageCleanupDeletionService,
} from '../../services/MessageCleanupService';
import { projectExecution } from '@drasil/application';
import { createDelegatedWorkerAdmission } from '../../application/adapters/delegation';
import { getPrismaClient } from '../testDb';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { ModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import { mockDeep } from 'jest-mock-extended';
import { prepareQueuedRequest } from '../../application/requestRuntime';
import type { QueuedRequestRuntime } from '../../application/requestDispatch';
import { type McpContainmentContext } from './mcpContainmentTestHarness';

export function recoveryCases(context: McpContainmentContext): void {
  const {
    queuedRequest,
    admitRequest,
    acceptIntent,
    getContext,
    options,
    invoke,
    intents,
    completePreview,
    claimPending,
    expireAndReclaim,
  } = context;

  it.each(['delete_only', 'ban_with_cleanup'] as const)(
    'continues completed %s bookkeeping through scoped runtime with no new deletion or ban',
    async (mode) => {
      const { principal, pool, store, access } = getContext();

      const previewIntent = await intents().prepareIntent(
        principal,
        invoke('preview_case_message_deletion', { ...options(), mode })
      );
      const { execution: preview, jobId } = await completePreview(previewIntent);
      const kind =
        mode === 'delete_only'
          ? 'execute_case_message_deletion'
          : 'ban_case_user_with_message_cleanup';
      const saved = await intents().prepareIntent(
        principal,
        invoke(kind, { ...options(), mode, cleanupReference: preview.executionId })
      );
      const execution = await acceptIntent(saved.confirmationId);
      await pool.query("update moderation_action_requests set status='processing' where id=$1", [
        execution.queueRequestId,
      ]);
      await claimPending(execution.queueRequestId);
      const request = await queuedRequest(execution.queueRequestId);
      await admitRequest(request);
      // An incomplete job cannot be resumed merely because its generic execution started.
      await pool.query(
        "update moderation_action_requests set updated_at=clock_timestamp()-interval '16 minutes' where id=$1",
        [request.id]
      );
      expect(await new ModerationActionRequestRepository(getPrismaClient()).claimNext()).toBeNull();
      expect(
        (await new ModerationActionRequestRepository(getPrismaClient()).findById(request.id))
          ?.status
      ).toBe('failed');
      const recoveredExecution = await store.loadExecution(principal, execution.executionId);
      if (!recoveredExecution) throw new Error('Missing recovery execution');
      expect(projectExecution(recoveredExecution).state).toBe('uncertain');
      // Only a subsequently committed exact completed job may become completion-only work.
      await pool.query(
        `update message_deletion_jobs set status='completed',ban_status=$2::message_deletion_ban_status,case_finalization_status=$3::message_deletion_case_finalization_status,metadata=$4::jsonb where id=$1`,
        [
          jobId,
          mode === 'delete_only' ? 'not_requested' : 'succeeded',
          mode === 'delete_only' ? 'not_applicable' : 'failed',
          JSON.stringify({
            combined_operation: { requestId: request.id, actorId: 'actor', source: 'mcp' },
          }),
        ]
      );
      await store.revokeConnection(principal, 1);
      const prisma = getPrismaClient(),
        jobs = new MessageDeletionJobRepository(prisma),
        events = new VerificationEventRepository(prisma);
      const deps = mockDeep<BotMessageCleanupDependencies>();
      deps.client.guilds.fetch.mockResolvedValue({
        members: { fetchMe: async () => ({ permissions: { has: () => true } }) },
      } as never);
      deps.client.users.fetch.mockResolvedValue({ id: 'actor' } as never);
      const deletion = mockDeep<MessageCleanupDeletionService>();
      const cleanup = new MessageCleanupService(
        deps.client,
        jobs,
        events,
        {} as never,
        {} as never,
        {} as never,
        deletion
      );
      const runtime = createBotMessageCleanupRuntime({
        ...deps,
        messageDeletionJobs: jobs,
        userModerationService: deps.userModerationService,
        verificationEventRepository: events,
        messageCleanupService: cleanup,
      });
      const prepared = await prepareQueuedRequest({
        request: await expireAndReclaim(execution.queueRequestId),
        runtime: {
          messageCleanupRuntime: runtime,
          caseConfirmations: { recordVerified: jest.fn() },
          delegation: createDelegatedWorkerAdmission({ store, access }),
        } as unknown as QueuedRequestRuntime,
        analytics: {} as never,
      });
      const result = await prepared.execute();
      expect(result).toMatchObject({ action_type: kind, already_completed: true });
      expect(deletion.deleteMessage).not.toHaveBeenCalled();
      expect(deletion.bulkDeleteMessages).not.toHaveBeenCalled();
      expect(deps.userModerationService.performDiscordBanById).not.toHaveBeenCalled();
      if (mode === 'ban_with_cleanup')
        expect(deps.userModerationService.finalizeSuccessfulCombinedBan).toHaveBeenCalledTimes(1);
      await new ModerationActionRequestRepository(prisma).complete(request.id, result);
      if (!prepared.onComplete) throw new Error('Expected a queued action completion callback');
      await prepared.onComplete(result);
      if (!prepared.afterComplete) throw new Error('Expected a post-completion callback');
      await prepared.afterComplete();
      expect(
        (await store.loadExecution(principal, execution.executionId))?.outcome?.result.state
      ).toBe('completed');
    }
  );

  it('refuses foreign completed cleanup ownership rather than resuming enforcement', async () => {
    const { principal, pool } = getContext();

    const previewIntent = await intents().prepareIntent(
      principal,
      invoke('preview_case_message_deletion', { ...options(), mode: 'ban_with_cleanup' })
    );
    const { execution: preview, jobId } = await completePreview(previewIntent);
    const saved = await intents().prepareIntent(
      principal,
      invoke('ban_case_user_with_message_cleanup', {
        ...options(),
        mode: 'ban_with_cleanup',
        cleanupReference: preview.executionId,
      })
    );
    const execution = await acceptIntent(saved.confirmationId);
    await claimPending(execution.queueRequestId);
    const request = await queuedRequest(execution.queueRequestId);
    await admitRequest(request);
    await pool.query(
      `update message_deletion_jobs set status='completed',ban_status='succeeded',metadata='{"combined_operation":{"requestId":"foreign","actorId":"actor","source":"mcp"}}' where id=$1`,
      [jobId]
    );
    expect((await admitRequest(request)).kind).toBe('already_bound');
  });

  it.each(['contained', 'incomplete'] as const)(
    'continues committed quarantine %s receipt without repeating containment',
    async (result) => {
      const { principal, caseId, pool, store, access } = getContext();

      const savedPreview = await intents().prepareIntent(
        principal,
        invoke('preview_account_quarantine', { caseId, targetUserId: 'target' })
      );
      const preview = await intents().acceptWithoutConfirmation(
        principal,
        savedPreview.confirmationId
      );
      await pool.query('update mcp_executions set started_at=now() where id=$1', [
        preview.executionId,
      ]);
      await pool.query(
        `update moderation_action_requests set status='completed',completed_at=now(),result=$2 where id=$1`,
        [
          preview.queueRequestId,
          JSON.stringify({
            action_type: 'preview_account_quarantine',
            verification_event_id: caseId,
            target_user_id: 'target',
            containment_fingerprint: 'private',
            planned_roles: [],
            retained_roles: [],
            can_contain: true,
          }),
        ]
      );
      const saved = await intents().prepareIntent(
        principal,
        invoke('quarantine_compromised_account', {
          caseId,
          targetUserId: 'target',
          reason: 'Contain compromise',
          previewReference: preview.executionId,
        })
      );
      const execution = await acceptIntent(saved.confirmationId);
      await claimPending(execution.queueRequestId);
      const request = await queuedRequest(execution.queueRequestId);
      await admitRequest(request);
      await pool.query(
        `update verification_events set case_kind='compromised_account',containment_status=$2::case_containment_status,attention_state=$3::case_attention_state,metadata=$4 where id=$1`,
        [
          caseId,
          result,
          result === 'contained' ? 'parked' : 'review_required',
          JSON.stringify({
            account_quarantine: {
              moderation_action_request_id: request.id,
              result,
              failed_removals: result === 'incomplete' ? ['role'] : [],
              member_bypasses: [],
              retained_roles: [],
            },
          }),
        ]
      );
      await store.revokeConnection(principal, 1);
      const deps = mockDeep<BotQuarantineDependencies>();
      const runtime = createBotQuarantineRuntime({
        ...deps,
        verificationEventRepository: new VerificationEventRepository(getPrismaClient()),
        accountQuarantineService: deps.accountQuarantineService,
      });
      const prepared = await prepareQueuedRequest({
        request: await expireAndReclaim(execution.queueRequestId),
        runtime: {
          quarantineRuntime: runtime,
          caseConfirmations: { recordVerified: jest.fn() },
          delegation: createDelegatedWorkerAdmission({ store, access }),
        } as unknown as QueuedRequestRuntime,
        analytics: {} as never,
      });
      const outcome = await prepared.execute();
      expect(outcome).toMatchObject({
        action_type: 'quarantine_compromised_account',
        containment_status: result,
        recovered_after_worker_interruption: true,
      });
      if (!deps.accountQuarantineService) throw new Error('Missing quarantine service mock');
      expect(deps.accountQuarantineService.quarantine).not.toHaveBeenCalled();
      expect(deps.client.guilds.fetch).not.toHaveBeenCalled();
      if (!prepared.onComplete) throw new Error('Expected a queued action completion callback');
      await prepared.onComplete(outcome);
      expect(
        (await store.loadExecution(principal, execution.executionId))?.outcome?.result.state
      ).toBe(result === 'contained' ? 'completed' : 'partial');
    }
  );
}
