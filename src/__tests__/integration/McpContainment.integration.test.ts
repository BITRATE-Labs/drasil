import { randomUUID } from 'node:crypto';
import {
  ActionDeniedError,
  IntentError,
  createContainmentIntentResolver,
  createDelegatedActionService,
  encodeIntentDelivery,
  projectExecution,
} from '@drasil/application';
import { createDelegationStore } from '@drasil/application/postgres';
import { setupMcpContainment } from './mcpContainmentTestHarness';
import { captchaCases } from './mcpContainmentCaptchaCases';
import { recoveryCases } from './mcpContainmentRecoveryCases';

jest.mock('../../../apps/web/lib/setupDataAdapter', () => ({ getPostgresPool: jest.fn() }));

const integration = process.env.JEST_INTEGRATION === '1' ? describe : describe.skip;

integration.each(['pg', 'prisma'] as const)('MCP containment via %s', (driver) => {
  const context = setupMcpContainment(driver);

  const {
    containmentActions,
    getContext,
    options,
    invoke,
    intents,
    prepareCleanup,
    completePreview,
  } = context;

  it.each(['request_captcha_challenge', 'quarantine_compromised_account'] as const)(
    'terminally denies %s confirmation when policy is disabled, including after restoration',
    async (workflowId) => {
      const { store, principal, caseId, pool } = getContext();

      const { effects, service } = containmentActions();
      let previewReference: string | undefined;
      if (workflowId === 'quarantine_compromised_account') {
        const preview = await intents().prepareIntent(
          principal,
          invoke('preview_account_quarantine', { caseId, targetUserId: 'target' })
        );
        const execution = await intents().acceptWithoutConfirmation(
          principal,
          preview.confirmationId
        );
        previewReference = execution.executionId;
        await pool.query('update mcp_executions set started_at=now() where id=$1', [
          execution.executionId,
        ]);
        await pool.query(
          `update moderation_action_requests set status='completed',completed_at=now(),result=$2::jsonb where id=$1`,
          [
            execution.queueRequestId,
            JSON.stringify({
              action_type: 'preview_account_quarantine',
              verification_event_id: caseId,
              target_user_id: 'target',
              containment_fingerprint: 'private-fingerprint',
              planned_roles: [],
              retained_roles: [],
              can_contain: true,
            }),
          ]
        );
      }
      const prepared = await service.submit(
        principal,
        invoke(workflowId, {
          caseId,
          targetUserId: 'target',
          ...(previewReference ? { previewReference, reason: 'Contain compromise' } : {}),
        })
      );
      expect(prepared.state).toBe('confirmation_required');
      const confirmationId = prepared.confirmationId!;
      const originalQueues = workflowId === 'quarantine_compromised_account' ? 1 : 0;
      await pool.query(
        `update servers set settings='{"captcha_mode":"off","account_quarantine_enabled":false}' where guild_id='guild'`
      );
      expect(await service.confirm(principal, confirmationId, 'client_confirmation')).toMatchObject(
        { state: 'denied', code: 'policy_disabled' }
      );
      expect((await store.loadIntent(principal, confirmationId))?.state).toBe('denied');
      await pool.query(
        `update servers set settings='{"captcha_mode":"manual","account_quarantine_enabled":true}' where guild_id='guild'`
      );
      expect(await service.confirm(principal, confirmationId, 'client_confirmation')).toMatchObject(
        { state: 'denied', code: 'denied' }
      );
      expect((await store.loadIntent(principal, confirmationId))?.state).toBe('denied');
      expect(
        (await pool.query('select count(*)::int as n from moderation_action_requests')).rows[0].n
      ).toBe(originalQueues);
      expect((await pool.query('select count(*)::int as n from mcp_executions')).rows[0].n).toBe(
        originalQueues
      );
      expect(effects).not.toHaveBeenCalled();
    }
  );

  it.each([
    new IntentError('unavailable'),
    new ActionDeniedError('unavailable'),
    new Error('transport interrupted'),
  ])(
    'keeps temporary containment revalidation %p pending and accepts the same ID after recovery',
    async (error) => {
      const { store, resources, principal, caseId, pool } = getContext();

      const { effects, service } = containmentActions();
      const prepared = await service.submit(
        principal,
        invoke('request_captcha_challenge', { caseId, targetUserId: 'target' })
      );
      expect(prepared.state).toBe('confirmation_required');
      const confirmationId = prepared.confirmationId!;
      jest.spyOn(resources, 'loadPolicy').mockRejectedValueOnce(error);
      if (error instanceof IntentError || error instanceof ActionDeniedError)
        expect(
          await service.confirm(principal, confirmationId, 'client_confirmation')
        ).toMatchObject({ state: 'denied', code: 'unavailable' });
      else
        await expect(
          service.confirm(principal, confirmationId, 'client_confirmation')
        ).rejects.toBe(error);
      expect((await store.loadIntent(principal, confirmationId))?.state).toBe('pending');
      expect(
        (await pool.query('select count(*)::int as n from moderation_action_requests')).rows[0].n
      ).toBe(0);
      expect(await service.confirm(principal, confirmationId, 'client_confirmation')).toMatchObject(
        { state: 'queued' }
      );
      expect((await store.loadIntent(principal, confirmationId))?.state).toBe('consumed');
      expect(
        (await pool.query('select count(*)::int as n from moderation_action_requests')).rows[0].n
      ).toBe(1);
      expect(effects).not.toHaveBeenCalled();
    }
  );

  it('reserves without writes then atomically creates exactly one job, execution and queue on concurrent acceptance', async () => {
    const { pool, principal } = getContext();

    const saved = await prepareCleanup();
    expect(
      (await pool.query('select count(*)::int as n from message_deletion_jobs')).rows[0].n
    ).toBe(0);
    const executions = await Promise.all([
      intents().acceptWithoutConfirmation(principal, saved.confirmationId),
      intents().acceptWithoutConfirmation(principal, saved.confirmationId),
    ]);
    expect(executions[0].executionId).toBe(executions[1].executionId);
    const rows = (await pool.query('select * from message_deletion_jobs')).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: saved.command.kind === 'preview_case_message_deletion' ? saved.command.jobId : '',
      requested_by: 'actor',
      actor_surface: 'mcp',
      evidence_thread_id: 'evidence',
    });
  });

  it('rolls back provision if queue insertion fails', async () => {
    const { database, principal, pool, store } = getContext();

    const saved = await prepareCleanup();
    const failing = createDelegationStore({
      ...database,
      transaction: (operation) =>
        database.transaction((client) =>
          operation({
            query: async (text, values) => {
              if (text.includes('insert into moderation_action_requests'))
                throw new Error('forced queue failure');
              return client.query(text, values);
            },
          })
        ),
    });
    await expect(
      failing.acceptIntent(
        principal,
        saved.confirmationId,
        'not_required',
        encodeIntentDelivery(saved)
      )
    ).rejects.toThrow('forced queue failure');
    expect(
      (await pool.query('select count(*)::int as n from message_deletion_jobs')).rows[0].n
    ).toBe(0);
    expect((await store.loadIntent(principal, saved.confirmationId))?.state).toBe('pending');
  });

  it.each(['revision', 'evidence', 'target', 'status'] as const)(
    'validates locked case %s inside acceptance',
    async (field) => {
      const { pool, caseId, store, principal } = getContext();

      const saved = await prepareCleanup();
      const updates = {
        revision: 'case_revision=case_revision+1',
        evidence: "private_evidence_thread_id='changed'",
        target: 'user_id=null',
        status: "status='verified'",
      };
      await pool.query(`update verification_events set ${updates[field]} where id=$1`, [caseId]);
      await expect(
        store.acceptIntent(
          principal,
          saved.confirmationId,
          'not_required',
          encodeIntentDelivery(saved)
        )
      ).rejects.toThrow('stale_state');
      expect(
        (await pool.query('select count(*)::int as n from message_deletion_jobs')).rows[0].n
      ).toBe(0);
    }
  );

  it('rejects a foreign saved UUID instead of adopting its job', async () => {
    const { pool, caseId, store, principal } = getContext();

    const saved = await prepareCleanup();
    const p = saved.preconditions;
    if (p.kind !== 'cleanup_job_provision') throw new Error('provision expected');
    await pool.query(
      `insert into message_deletion_jobs(id,server_id,user_id,verification_event_id,requested_by,actor_surface,mode,scope,reason,evidence_thread_id) values($1,'guild','target',$2,'other','web','delete_only','last_hour','foreign','evidence')`,
      [p.jobId, caseId]
    );
    await expect(
      store.acceptIntent(
        principal,
        saved.confirmationId,
        'not_required',
        encodeIntentDelivery(saved)
      )
    ).rejects.toThrow('queue_conflict');
    expect(
      (await pool.query('select requested_by from message_deletion_jobs where id=$1', [p.jobId]))
        .rows[0].requested_by
    ).toBe('other');
  });

  it('serializes native and MCP active case work', async () => {
    const { pool, caseId, principal } = getContext();

    const saved = await prepareCleanup();
    await pool.query(
      `insert into moderation_action_requests(server_id,actor_id,actor_surface,action_type,target_user_id,verification_event_id,idempotency_key) values('guild','actor','web','request_captcha_challenge','target',$1,'native')`,
      [caseId]
    );
    await expect(
      intents().acceptWithoutConfirmation(principal, saved.confirmationId)
    ).rejects.toThrow('queue_conflict');
    expect(
      (await pool.query('select count(*)::int as n from message_deletion_jobs')).rows[0].n
    ).toBe(0);
  });

  it('rejects reuse of another connections cleanup preview', async () => {
    const { store, access, resources, principal, pool } = getContext();

    const { execution } = await completePreview();
    const foreign = await store.createConnection({
      userId: 'actor',
      clientId: 'client',
      selection: { mode: 'selected', guildIds: ['guild'] },
      scopes: ['drasil:moderate'],
    });
    const cleanupEffects = jest.fn();
    const service = createDelegatedActionService({
      store,
      access,
      resolver: createContainmentIntentResolver(resources),
      direct: { execute: cleanupEffects },
    });
    const result = await service.submit(
      { ...principal, connectionId: foreign.connectionId },
      invoke('execute_case_message_deletion', {
        ...options(),
        cleanupReference: execution.executionId,
      })
    );
    expect(result.state).toBe('denied');
    expect(cleanupEffects).not.toHaveBeenCalled();
    expect(
      (await pool.query('select count(*)::int as n from moderation_action_requests')).rows[0].n
    ).toBe(1);
  });

  it.each(['userId', 'clientId', 'connectionId', 'grantVersion'] as const)(
    'rejects foreign preview %s',
    async (field) => {
      const { resources, principal } = getContext();

      const { execution } = await completePreview();
      await expect(
        resources.resolvePreviewReference(
          {
            ...principal,
            [field]:
              field === 'grantVersion' ? 2 : field === 'connectionId' ? randomUUID() : 'other',
          },
          execution.executionId
        )
      ).rejects.toThrow('preview_not_found');
    }
  );

  it('binds actual generation, rejects new generation and exposes only an opaque handle', async () => {
    const { resources, principal, store, pool } = getContext();

    const { execution, jobId } = await completePreview();
    expect(await resources.resolvePreviewReference(principal, execution.executionId)).toMatchObject(
      { kind: 'cleanup', expiresAt: null, job: { id: jobId } }
    );
    const publicResult = projectExecution(
      (await store.loadExecution(principal, execution.executionId))!
    );
    expect(publicResult.previewReference).toBe(execution.executionId);
    expect(publicResult.previewExpiresAt).toBeNull();
    expect(JSON.stringify(publicResult)).not.toMatch(
      /preview_generation|fingerprint|token|message_deletion_job_id/
    );
    const saved = await intents().prepareIntent(
      principal,
      invoke('execute_case_message_deletion', {
        ...options(),
        cleanupReference: execution.executionId,
      })
    );
    await pool.query(
      `update message_deletion_jobs set previewed_at=previewed_at+interval '1 second' where id=$1`,
      [jobId]
    );
    await expect(
      intents().acceptIntent(principal, saved.confirmationId, 'client_confirmation')
    ).rejects.toThrow();
  });

  it.each(['caseId', 'targetUserId', 'scope', 'reason'] as const)(
    'rejects changed cleanup %s',
    async (field) => {
      const { principal } = getContext();

      const { execution } = await completePreview();
      await expect(
        intents().prepareIntent(
          principal,
          invoke('execute_case_message_deletion', {
            ...options(),
            cleanupReference: execution.executionId,
            [field]: field === 'scope' ? 'last_day' : 'other',
          })
        )
      ).rejects.toThrow();
    }
  );

  it('allows only one active execution intent for a frozen job', async () => {
    const { principal } = getContext();

    const { execution } = await completePreview();
    const a = await intents().prepareIntent(
      principal,
      invoke('execute_case_message_deletion', {
        ...options(),
        cleanupReference: execution.executionId,
      })
    );
    const b = await intents().prepareIntent(
      principal,
      invoke('execute_case_message_deletion', {
        ...options(),
        cleanupReference: execution.executionId,
      })
    );
    const outcomes = await Promise.allSettled([
      intents().acceptIntent(principal, a.confirmationId, 'client_confirmation'),
      intents().acceptIntent(principal, b.confirmationId, 'client_confirmation'),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
  });

  it('resolves persisted quarantine without consuming it and expires after ten minutes', async () => {
    const { principal, caseId, pool, resources, store } = getContext();

    const saved = await intents().prepareIntent(
      principal,
      invoke('preview_account_quarantine', { caseId, targetUserId: 'target' })
    );
    const execution = await intents().acceptWithoutConfirmation(principal, saved.confirmationId);
    await pool.query('update mcp_executions set started_at=now() where id=$1', [
      execution.executionId,
    ]);
    await pool.query(
      `update moderation_action_requests set status='completed',completed_at=now(),result=$2::jsonb where id=$1`,
      [
        execution.queueRequestId,
        JSON.stringify({
          action_type: 'preview_account_quarantine',
          verification_event_id: caseId,
          target_user_id: 'target',
          containment_fingerprint: 'private-fingerprint',
          planned_roles: [{ role_id: 'role' }],
          retained_roles: [],
          can_contain: true,
        }),
      ]
    );
    const preview = await resources.resolvePreviewReference(principal, execution.executionId);
    expect(await resources.resolvePreviewReference(principal, execution.executionId)).toEqual(
      preview
    );
    const confirmation = await intents().prepareIntent(
      principal,
      invoke('quarantine_compromised_account', {
        caseId,
        targetUserId: 'target',
        reason: 'Contain compromise',
        previewReference: execution.executionId,
      })
    );
    expect(confirmation.summary).toContain('role');
    expect(confirmation.summary).not.toContain('private-fingerprint');
    expect(
      projectExecution((await store.loadExecution(principal, execution.executionId))!)
        .previewExpiresAt
    ).toBeTruthy();
    await pool.query(
      `update moderation_action_requests set completed_at=now()-interval '11 minutes' where id=$1`,
      [execution.queueRequestId]
    );
    await expect(
      intents().acceptIntent(principal, confirmation.confirmationId, 'client_confirmation')
    ).rejects.toThrow();
  });

  captchaCases(context);

  recoveryCases(context);
});
