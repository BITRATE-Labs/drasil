import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import {
  createContainmentIntentResolver,
  createIntentService,
  createDelegatedAccess,
  type DelegatedPrincipal,
  type ExecutionRecord,
  type IntentInvocation,
  type IntentRecord,
  decodeQueuedAction,
  createDelegatedActionService,
} from '@drasil/application';
import {
  createContainmentResources,
  createDelegationStore,
  type DelegationDatabase,
} from '@drasil/application/postgres';
import { createWebDelegationDatabase } from '../../../apps/web/lib/mcp/adapters/database';
import {
  createBotDelegationDatabase,
  createDelegatedWorkerAdmission,
} from '../../application/adapters/delegation';
import { getPrismaClient } from '../testDb';
import {
  createBotCaptchaRuntime,
  type BotCaptchaDependencies,
} from '../../application/adapters/captcha';
import { CaptchaChallengeService } from '../../services/CaptchaChallengeService';
import { CaptchaChallengeRepository } from '../../repositories/CaptchaChallengeRepository';
import { VerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { ModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import { mockDeep } from 'jest-mock-extended';
import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  type ModerationActionRequest,
} from '../../repositories/types';
import { prepareQueuedRequest } from '../../application/requestRuntime';
import { type QueuedRequestRuntime } from '../../application/requestDispatch';
import { connectSingleGuild, singleGuildDirectory } from '../fakes/delegatedGuildDirectory';

async function moderatorAuthority() {
  return {
    guildId: 'guild',
    userId: 'actor',
    owner: true,
    present: true,
    permissions: '8',
    roleIds: [],
  };
}

function containmentDatabase(driver: 'pg' | 'prisma', pool: Pool) {
  return driver === 'pg'
    ? createWebDelegationDatabase(pool)
    : createBotDelegationDatabase(getPrismaClient());
}

export function setupMcpContainment(driver: 'pg' | 'prisma') {
  let pool: Pool,
    database: DelegationDatabase,
    store: ReturnType<typeof createDelegationStore>,
    resources: ReturnType<typeof createContainmentResources>,
    principal: DelegatedPrincipal,
    access: ReturnType<typeof createDelegatedAccess>,
    caseId: string;

  beforeAll(() => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  });

  afterAll(async () => pool.end());

  beforeEach(async () => {
    database = containmentDatabase(driver, pool);
    store = createDelegationStore(database);
    resources = createContainmentResources(database);
    await pool.query(
      `insert into servers(guild_id,is_active,settings) values('guild',true,'{"captcha_mode":"manual","account_quarantine_enabled":true}')`
    );
    await pool.query(`insert into users(discord_id) values('target')`);
    caseId = (
      await pool.query(
        `insert into verification_events(server_id,user_id,private_evidence_thread_id) values('guild','target','evidence') returning id`
      )
    ).rows[0].id;
    principal = await connectSingleGuild(store, ['drasil:moderate']);
    access = createDelegatedAccess({
      store,
      authority: {
        loadFresh: moderatorAuthority,
      },
      ...singleGuildDirectory(),
    });
  });

  const options = () => ({
    caseId,
    targetUserId: 'target',
    mode: 'delete_only',
    scope: 'last_hour',
    reason: 'Remove spam',
    detectionEventId: null,
  });

  const invoke = (
    workflowId: IntentInvocation['workflowId'],
    input: unknown = options(),
    idempotencyKey = randomUUID()
  ): IntentInvocation => ({ workflowId, guildId: 'guild', input, idempotencyKey });

  const intents = (s = store) =>
    createIntentService({ store: s, access, resolver: createContainmentIntentResolver(resources) });

  async function prepareCleanup() {
    return intents().prepareIntent(principal, invoke('preview_case_message_deletion'));
  }

  async function completePreview(intent?: IntentRecord) {
    const saved = intent ?? (await prepareCleanup());
    const execution = await intents().acceptWithoutConfirmation(principal, saved.confirmationId);
    const jobId = saved.command.kind === 'preview_case_message_deletion' ? saved.command.jobId : '';
    const generation = new Date().toISOString();
    await pool.query(`update mcp_executions set started_at=now() where id=$1`, [
      execution.executionId,
    ]);
    await pool.query(
      `update message_deletion_jobs set status='ready',coverage='ready',candidate_count=2,previewed_at=$2 where id=$1`,
      [jobId, generation]
    );
    await pool.query(
      `update moderation_action_requests set status='completed',completed_at=now(),result=$2::jsonb where id=$1`,
      [
        execution.queueRequestId,
        JSON.stringify({
          action_type: 'preview_case_message_deletion',
          message_deletion_job_id: jobId,
          preview_generation: generation,
          target_user_id: 'target',
          verification_event_id: caseId,
          candidate_count: 2,
          status: 'ready',
        }),
      ]
    );
    return { execution, jobId, generation };
  }

  async function completeQuarantinePreview(
    fingerprint: string,
    plannedRoles: { role_id: string }[] = []
  ): Promise<Pick<ExecutionRecord, 'executionId' | 'queueRequestId'>> {
    const preview = await intents().prepareIntent(
      principal,
      invoke('preview_account_quarantine', { caseId, targetUserId: 'target' })
    );
    const execution = await intents().acceptWithoutConfirmation(principal, preview.confirmationId);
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
          containment_fingerprint: fingerprint,
          planned_roles: plannedRoles,
          retained_roles: [],
          can_contain: true,
        }),
      ]
    );
    return { executionId: execution.executionId, queueRequestId: execution.queueRequestId };
  }

  function containmentActions() {
    const effects = jest.fn();
    const service = createDelegatedActionService({
      store,
      access,
      resolver: createContainmentIntentResolver(resources),
      direct: { execute: effects },
    });
    return { effects, service };
  }

  async function queuedRequest(id: string | null) {
    return (await pool.query('select * from moderation_action_requests where id=$1', [id])).rows[0];
  }

  function admitRequest(request: Parameters<typeof store.admitQueuedExecution>[0]['request']) {
    return store.admitQueuedExecution(
      { request, action: decodeQueuedAction(request), recovery: false },
      (p, e) => access.authorizeWorkflow(p, e.guildId, e.command)
    );
  }

  function acceptIntent(confirmationId: string) {
    return intents().acceptIntent(principal, confirmationId, 'client_confirmation');
  }

  function prepareCaptcha(
    request: ModerationActionRequest,
    runtime: ReturnType<typeof captchaRuntime>['runtime']
  ) {
    return prepareQueuedRequest({
      request,
      runtime: {
        captchaRuntime: runtime,
        caseConfirmations: { recordVerified: jest.fn() },
        delegation: createDelegatedWorkerAdmission({ store, access }),
      } as unknown as QueuedRequestRuntime,
      analytics: {} as never,
    });
  }

  async function claimPending(id: string | null): Promise<void> {
    if (!id) throw new Error('Missing queued request');
    const repository = new ModerationActionRequestRepository(getPrismaClient());
    if ((await repository.findById(id))?.status === 'queued')
      expect((await repository.claimNext())?.id).toBe(id);
  }

  async function expireAndReclaim(id: string | null) {
    await pool.query(
      "update moderation_action_requests set updated_at=clock_timestamp()-interval '16 minutes' where id=$1",
      [id]
    );
    const claimed = await new ModerationActionRequestRepository(getPrismaClient()).claimNext();
    expect(claimed?.id).toBe(id);
    if (!claimed) throw new Error('Missing reclaimed queue request');
    return claimed;
  }

  function captchaRuntime() {
    const prisma = getPrismaClient();
    const repository = new CaptchaChallengeRepository(prisma);
    const events = new VerificationEventRepository(prisma);
    const deps = mockDeep<BotCaptchaDependencies>();
    deps.configService.getServerConfig.mockResolvedValue({
      settings: { captcha_mode: 'manual' },
    } as never);
    deps.confirmations.verify.mockResolvedValue(true);
    deps.client.guilds.fetch.mockResolvedValue({ members: { fetch: async () => ({}) } } as never);
    const service = new CaptchaChallengeService(
      repository,
      events,
      {} as never,
      deps.configService,
      deps.threadManager,
      deps.notificationManager,
      new ModerationActionRequestRepository(prisma)
    );
    const runtime = createBotCaptchaRuntime(
      { ...deps, verificationEventRepository: events, captchaChallengeService: service },
      {
        loadFresh: moderatorAuthority,
      }
    );
    return { repository, events, deps, service, runtime };
  }

  async function seedChallenge(repository: CaptchaChallengeRepository, actionRequestId?: string) {
    return repository.create({
      ...(actionRequestId === undefined ? {} : { actionRequestId }),
      verificationEventId: caseId,
      serverId: 'guild',
      userId: 'target',
      requestSource: CaptchaChallengeRequestSource.MODERATOR,
      passEffect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      provider: 'turnstile',
      methodRevision: 0,
      caseRevision: 0,
      tokenHash: 'private-token-hash',
      expiresAt: new Date(Date.now() + 60_000),
      requestedBy: 'actor',
    });
  }

  return {
    getContext: () => ({ pool, database, store, resources, principal, access, caseId }),
    options,
    invoke,
    intents,
    prepareCleanup,
    completePreview,
    completeQuarantinePreview,
    claimPending,
    expireAndReclaim,
    queuedRequest,
    admitRequest,
    acceptIntent,
    prepareCaptcha,
    containmentActions,
    captchaRuntime,
    seedChallenge,
  };
}

export type McpContainmentContext = ReturnType<typeof setupMcpContainment>;
