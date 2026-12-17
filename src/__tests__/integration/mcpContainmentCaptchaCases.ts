import { decodeQueuedAction } from '@drasil/application';

import { type McpContainmentContext } from './mcpContainmentTestHarness';

export function captchaCases(context: McpContainmentContext): void {
  const {
    queuedRequest,
    admitRequest,
    acceptIntent,
    prepareCaptcha,
    getContext,
    invoke,
    intents,
    claimPending,
    expireAndReclaim,
    captchaRuntime,
    seedChallenge,
  } = context;

  it('admits only recorded committed CAPTCHA continuation after the started gate', async () => {
    const { principal, caseId, pool, store } = getContext();

    const saved = await intents().prepareIntent(
      principal,
      invoke('request_captcha_challenge', { caseId, targetUserId: 'target' })
    );
    const execution = await acceptIntent(saved.confirmationId);
    await claimPending(execution.queueRequestId);
    let request = await queuedRequest(execution.queueRequestId);
    expect((await admitRequest(request)).kind).toBe('new_execution');
    expect((await admitRequest(request)).kind).toBe('already_bound');
    await pool.query(
      `update moderation_action_requests set metadata=metadata || '{"captcha_mutation_receipt":{"operation":"request","challenge_id":"challenge","generation":1}}'::jsonb where id=$1`,
      [execution.queueRequestId]
    );
    request = await queuedRequest(execution.queueRequestId);
    expect(
      (
        await store.admitQueuedExecution(
          { request, action: decodeQueuedAction(request), recovery: false },
          async () => ({ kind: 'denied', reason: 'permission_denied' })
        )
      ).kind
    ).toBe('committed_containment');
  });

  it.each(['request', 'retry', 'bypass'] as const)(
    'carries approved revision through scoped %s runtime to transactional CAS',
    async (operation) => {
      const { pool, principal, caseId } = getContext();

      const { runtime, repository, deps } = captchaRuntime();
      const challenge = operation === 'request' ? null : await seedChallenge(repository);
      if (challenge && operation === 'retry')
        await pool.query("update captcha_challenges set status='failed' where id=$1", [
          challenge.id,
        ]);
      const workflowId = {
        request: 'request_captcha_challenge',
        retry: 'retry_captcha_challenge',
        bypass: 'bypass_captcha_challenge',
      } as const;
      const saved = await intents().prepareIntent(
        principal,
        invoke(workflowId[operation], {
          caseId,
          targetUserId: 'target',
          ...(challenge
            ? { expectedChallengeId: challenge.id, expectedGeneration: challenge.generation }
            : {}),
          ...(operation === 'bypass' ? { reason: 'Reviewed' } : {}),
        })
      );
      const execution = await acceptIntent(saved.confirmationId);
      await pool.query("update moderation_action_requests set status='processing' where id=$1", [
        execution.queueRequestId,
      ]);
      await claimPending(execution.queueRequestId);
      const request = await queuedRequest(execution.queueRequestId);
      // Advance state after the service has read it, immediately before the real locked write.
      if (operation === 'request') {
        const original = repository.create.bind(repository);
        jest.spyOn(repository, 'create').mockImplementation(async (input) => {
          expect(input.caseRevision).toBe(0);
          await pool.query('update verification_events set case_revision=1 where id=$1', [caseId]);
          return original(input);
        });
      }
      if (operation === 'retry') {
        const original = repository.retry.bind(repository);
        jest.spyOn(repository, 'retry').mockImplementation(async (input) => {
          expect(input.caseRevision).toBe(0);
          await pool.query('update verification_events set case_revision=1 where id=$1', [caseId]);
          return original(input);
        });
      }
      if (operation === 'bypass') {
        const original = repository.bypass.bind(repository);
        jest.spyOn(repository, 'bypass').mockImplementation(async (...args) => {
          expect(args[5]).toBe(0);
          await pool.query('update verification_events set case_revision=1 where id=$1', [caseId]);
          return original(...args);
        });
      }
      const prepared = await prepareCaptcha(request, runtime);
      expect(await prepared.execute()).toMatchObject({ state: 'denied', code: 'stale_state' });
      const current = await repository.findByCaseId(caseId);
      expect(current?.generation ?? 0).toBe(challenge?.generation ?? 0);
      if (operation === 'bypass') expect(current?.status).toBe('pending');
      expect(deps.threadManager.sendCaptchaChallenge).not.toHaveBeenCalled();
      const persisted = (
        await pool.query('select metadata from moderation_action_requests where id=$1', [
          execution.queueRequestId,
        ])
      ).rows[0];
      expect(persisted.metadata.captcha_mutation_receipt).toBeUndefined();
    }
  );

  it('denies queued CAPTCHA when the saved case revision changes before service reads', async () => {
    const { principal, caseId, pool } = getContext();

    const { runtime, repository } = captchaRuntime();
    const saved = await intents().prepareIntent(
      principal,
      invoke('request_captcha_challenge', { caseId, targetUserId: 'target' })
    );
    const execution = await acceptIntent(saved.confirmationId);
    await pool.query('update verification_events set case_revision=1 where id=$1', [caseId]);
    await claimPending(execution.queueRequestId);
    const request = await queuedRequest(execution.queueRequestId);
    const prepared = await prepareCaptcha(request, runtime);
    expect(await prepared.execute()).toMatchObject({ state: 'denied', code: 'stale_state' });
    expect(await repository.findByCaseId(caseId)).toBeNull();
  });

  it('recovers a real committed CAPTCHA mutation after revocation without another issue or delivery', async () => {
    const { principal, caseId, pool, store } = getContext();

    const { runtime, repository, deps } = captchaRuntime();
    const saved = await intents().prepareIntent(
      principal,
      invoke('request_captcha_challenge', { caseId, targetUserId: 'target' })
    );
    const execution = await acceptIntent(saved.confirmationId);
    await pool.query("update moderation_action_requests set status='processing' where id=$1", [
      execution.queueRequestId,
    ]);
    await claimPending(execution.queueRequestId);
    let request = await queuedRequest(execution.queueRequestId);
    await admitRequest(request);
    if (!execution.queueRequestId) throw new Error('Missing CAPTCHA queue request');
    await seedChallenge(repository, execution.queueRequestId);
    await store.revokeConnection(principal, 1);
    request = await queuedRequest(execution.queueRequestId);
    request = await expireAndReclaim(execution.queueRequestId);
    const create = jest.spyOn(repository, 'create');
    const prepared = await prepareCaptcha(request, runtime);
    const result = await prepared.execute();
    expect(result).toMatchObject({
      action_type: 'request_captcha_challenge',
      resumed: true,
      delivered: false,
    });
    expect(create).not.toHaveBeenCalled();
    expect(deps.client.guilds.fetch).not.toHaveBeenCalled();
    if (!prepared.onComplete) throw new Error('Expected a queued action completion callback');
    await prepared.onComplete(result);
    expect(
      (await store.loadExecution(principal, execution.executionId))?.outcome?.result.state
    ).toBe('partial');
  });
}
