import { Prisma, PrismaClient } from '../../db/prisma';
import { Pool } from 'pg';
import { VerificationStatus } from '../../repositories/types';
import { getPrismaClient } from '../testDb';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import {
  fixture,
  suspiciousMessageDetection,
  createPausePoint,
  integration,
  reuseTransactionClient,
} from './reportBanRecoveryTestHarness';

jest.mock('../../../apps/web/lib/setupDataAdapter', () => ({ getPostgresPool: jest.fn() }));

integration('report-ban stale worker recovery with real services and Postgres', () => {
  it.each([true, false])(
    'serializes an uncommitted automatic case admission before confirmed cleanup (request exists=%s)',
    async (requestExists) => {
      const f = await fixture();
      if (!requestExists)
        await getPrismaClient().moderation_action_requests.delete({ where: { id: f.request.id } });

      const banRequest = createPausePoint();
      const caseInsert = createPausePoint();
      f.ban.mockImplementation(async () => {
        banRequest.arrive();
        await banRequest.gate;
      });
      jest.spyOn(f.cases, 'createFromDetection').mockImplementation(async (...args) =>
        getPrismaClient().$transaction(
          async (transaction) => {
            const client = reuseTransactionClient(transaction);
            const event = await new VerificationEventRepository(client).createFromDetection(
              ...args
            );
            caseInsert.arrive();
            await caseInsert.gate;
            return event;
          },
          { timeout: 15000 }
        )
      );
      const executionState = { finished: false };
      let execution: ReturnType<typeof f.execute> | undefined;
      const startExecution = () => {
        execution = f.execute().finally(() => {
          executionState.finished = true;
        });
      };
      if (requestExists) {
        startExecution();
        await banRequest.reached;
      }
      const setup = f.security.handleSuspiciousMessage(f.member, suspiciousMessageDetection());
      try {
        await caseInsert.reached;
        if (!requestExists) {
          Object.assign(
            f.request,
            await f.requests.enqueue(f.retryInput({ metadata: { reason: 'Confirmed spam' } }))
          );
          startExecution();
          await banRequest.reached;
        }
        banRequest.resume();
        // Wait for the real database lock, or the old implementation's incorrect completion.
        const deadline = Date.now() + 10000;
        while (!executionState.finished) {
          const waiting = await getPrismaClient().$queryRaw<
            { count: bigint }[]
          >`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND (query LIKE '%moderation_action_requests%' OR query LIKE '%pg_advisory_xact_lock%')`;
          if (Number(waiting[0].count) > 0) break;
          if (Date.now() > deadline)
            throw new Error('Neither confirmation lock nor completion observed');
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        caseInsert.resume();
        expect(await setup).toBe(true);
        expect(await execution).toEqual({ status: 'banned' });
        const events = await f.cases.findByUserAndServer('target', 'guild');
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          status: 'banned',
          metadata: { report_ban_operation_id: f.request.id },
        });
        expect((await f.requests.findById(f.request.id))?.metadata).toMatchObject({
          report_ban_case_ids: [events[0].id],
        });
        expect(f.ban).toHaveBeenCalledTimes(1);
        expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(1);
      } finally {
        caseInsert.resume();
        banRequest.resume();
        await Promise.all([setup, execution]);
      }
    }
  );

  it('rejects an admission that saw no request before confirmed cleanup wins the target fence', async () => {
    const f = await fixture();
    const prisma = getPrismaClient();
    await prisma.moderation_action_requests.delete({ where: { id: f.request.id } });

    const caseTransaction = createPausePoint();
    const client = new Proxy(prisma, {
      get(target, property) {
        if (property === '$transaction')
          // eslint-disable-next-line no-unused-vars -- Callback type only.
          return (callback: (_transaction: Prisma.TransactionClient) => Promise<unknown>) =>
            prisma.$transaction(
              (transaction) =>
                callback(
                  new Proxy(transaction, {
                    get(inner, key) {
                      if (key === '$executeRaw')
                        return async (...args: Parameters<typeof transaction.$executeRaw>) => {
                          caseTransaction.arrive();
                          await caseTransaction.gate;
                          return transaction.$executeRaw(...args);
                        };
                      return Reflect.get(inner, key);
                    },
                  })
                ),
              { timeout: 15000 }
            );
        return Reflect.get(target, property);
      },
    });
    jest
      .spyOn(f.cases, 'createFromDetection')
      .mockImplementation((...args) =>
        new VerificationEventRepository(client).createFromDetection(...args)
      );
    const setup = f.security.handleSuspiciousMessage(f.member, suspiciousMessageDetection());
    try {
      await caseTransaction.reached;
      Object.assign(
        f.request,
        await f.requests.enqueue(f.retryInput({ metadata: { reason: 'Confirmed spam' } }))
      );
      expect(await f.execute()).toEqual({ status: 'banned' });
      caseTransaction.resume();
      expect(await setup).toBe(true);
      expect(await f.cases.findByUserAndServer('target', 'guild')).toHaveLength(0);
      expect(f.roles.assignCaseRole).not.toHaveBeenCalled();
      expect(f.threads.createVerificationThread).not.toHaveBeenCalled();
      expect(f.ban).toHaveBeenCalledTimes(1);
      expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(1);
    } finally {
      caseTransaction.resume();
      await setup;
    }
  });

  it.each([false, true])(
    'bounds admission when confirmation wins the request lock (new membership=%s)',
    async (newerMembership) => {
      const f = await fixture();

      const banRequest = createPausePoint();
      f.ban.mockImplementation(async () => {
        banRequest.arrive();
        await banRequest.gate;
      });

      const caseAdmission = createPausePoint();
      const prisma = getPrismaClient();
      const admissionClient = new Proxy(prisma, {
        get(target, property) {
          if (property === '$transaction')
            return async (callback: Parameters<PrismaClient['$transaction']>[0]) => {
              caseAdmission.arrive();
              await caseAdmission.gate;
              return prisma.$transaction(callback as never);
            };
          return Reflect.get(target, property);
        },
      });
      jest
        .spyOn(f.cases, 'createFromDetection')
        .mockImplementation((...args) =>
          new VerificationEventRepository(admissionClient).createFromDetection(...args)
        );
      const execution = f.execute();
      await banRequest.reached;
      const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
      const lock = await pool.connect();
      let setup: Promise<boolean> | undefined;
      const waitForLocks = async (minimum: number) => {
        const deadline = Date.now() + 10000;
        for (;;) {
          const result = await pool.query(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%moderation_action_requests%'"
          );
          if (Number(result.rows[0].count) >= minimum) return;
          if (Date.now() > deadline) throw new Error('Expected request lock wait did not occur');
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      };
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT id FROM moderation_action_requests WHERE id = $1 FOR UPDATE', [
          f.request.id,
        ]);
        if (newerMembership)
          Object.assign(f.member, { joinedAt: new Date('2025-02-01T00:00:00Z') });
        setup = f.security.handleSuspiciousMessage(f.member, suspiciousMessageDetection());
        await caseAdmission.reached;
        banRequest.resume();
        await waitForLocks(1);
        caseAdmission.resume();
        await waitForLocks(2);
        await lock.query('COMMIT');
        expect(await setup).toBe(true);
        expect(await execution).toEqual({ status: 'banned' });
        const events = await f.cases.findByUserAndServer('target', 'guild');
        expect(events).toHaveLength(newerMembership ? 1 : 0);
        if (newerMembership) expect(events[0].status).toBe('pending');
        else {
          expect(f.roles.assignCaseRole).not.toHaveBeenCalled();
          expect(f.threads.createVerificationThread).not.toHaveBeenCalled();
        }
        expect(f.ban).toHaveBeenCalledTimes(1);
        expect(await f.actionRepo.getActionHistory('target', 'guild')).toHaveLength(1);
        expect((await f.requests.findById(f.request.id))?.status).toBe('completed');
      } finally {
        await lock.query('ROLLBACK');
        lock.release();
        banRequest.resume();
        caseAdmission.resume();
        await Promise.all([setup, execution]);
        await pool.end();
      }
    }
  );

  it('preserves genuinely post-confirmation admissions and guards pending thread writes', async () => {
    const f = await fixture();
    expect(await f.execute()).toEqual({ status: 'banned' });
    const confirmedAt = String(
      ((await f.requests.findById(f.request.id))!.metadata as Record<string, unknown>)
        .report_ban_confirmed_at
    );
    while (Date.now() <= Date.parse(confirmedAt))
      await new Promise<void>((resolve) => setImmediate(resolve));
    const event = await f.cases.createFromDetection(
      null,
      'guild',
      'target',
      VerificationStatus.PENDING,
      { user_snapshot: { joined_at: f.member.joinedAt!.toISOString() } }
    );
    expect(event.status).toBe('pending');
    expect(event.created_at > new Date(confirmedAt)).toBe(true);
    expect(
      await f.cases.setThreadIdentity(event.id, 'original', 'verification', {}, null)
    ).not.toBeNull();
    expect(
      await f.cases.setThreadIdentity(event.id, 'replacement', 'verification', {}, null)
    ).toBeNull();
    await f.cases.update(event.id, {
      status: VerificationStatus.VERIFIED,
      metadata: { retained: true },
    });
    expect(
      await f.cases.setThreadIdentity(event.id, 'replacement', 'verification', {}, 'original')
    ).toBeNull();
    expect(
      await f.cases.patchMetadata(
        event.id,
        { initial_verification_prompt_message_id: 'late-prompt' },
        { expectedPendingThreadId: 'original' }
      )
    ).toBeNull();
    expect(await f.cases.findById(event.id)).toMatchObject({
      status: 'verified',
      thread_id: 'original',
      metadata: { retained: true },
    });
    expect(f.ban).toHaveBeenCalledTimes(1);
  });
});
