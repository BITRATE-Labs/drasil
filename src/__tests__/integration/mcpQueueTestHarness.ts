import { Pool } from 'pg';
import {
  createDelegatedAccess,
  createDelegatedActionService,
  type AuthorityFacts,
  type DelegatedPrincipal,
  type IntentResolver,
} from '@drasil/application';
import { createDelegationStore } from '@drasil/application/postgres';
import { createWebDelegationDatabase } from '../../../apps/web/lib/mcp/adapters/database';
import { createBotDelegationDatabase } from '../../application/adapters/delegation';
import { getPrismaClient } from '../testDb';
import { ModerationActionRequestRepository } from '../../repositories/ModerationActionRequestRepository';
import { connectSingleGuild, singleGuildDirectory } from '../fakes/delegatedGuildDirectory';

interface QueueFixture {
  pool: Pool;
  store: ReturnType<typeof createDelegationStore>;
  principal: DelegatedPrincipal;
  access: ReturnType<typeof createDelegatedAccess>;
}

export function setupMcpQueue(driver: 'pg' | 'prisma') {
  let pool: Pool;
  let context: QueueFixture;
  let authorityFacts: AuthorityFacts;
  const resolver: IntentResolver = {
    resolve: async () => ({
      delivery: { kind: 'queued', command: { kind: 'clear_moderation_queue' } },
      preconditions: { kind: 'none' },
      relevantState: {},
      summary: 'Clear queue',
      previewExpiresAt: null,
    }),
  };
  function database() {
    return driver === 'pg'
      ? createWebDelegationDatabase(pool)
      : createBotDelegationDatabase(getPrismaClient());
  }
  beforeAll(() => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    const store = createDelegationStore(database());
    await pool.query("insert into servers (guild_id) values ('guild')");
    const principal = await connectSingleGuild(store, ['drasil:read', 'drasil:moderate']);
    authorityFacts = {
      guildId: 'guild',
      userId: 'actor',
      present: true,
      owner: false,
      permissions: '8',
      roleIds: [],
    };
    const access = createDelegatedAccess({
      store,
      authority: {
        loadFresh: async () => authorityFacts,
      },
      ...singleGuildDirectory(),
    });
    context = { pool, store, principal, access };
  });
  const invocation = {
    workflowId: 'clear_moderation_queue' as const,
    guildId: 'guild',
    idempotencyKey: 'key',
    input: {},
  };
  function setPermissions(permissions: string) {
    authorityFacts = { ...authorityFacts, permissions };
  }
  type ActionOperations = Parameters<typeof createDelegatedActionService>[0]['operations'];
  function service(operations?: ActionOperations) {
    return createDelegatedActionService({
      store: context.store,
      access: context.access,
      resolver,
      direct: { execute: jest.fn() },
      ...(operations ? { operations } : {}),
    });
  }
  return { getContext: () => context, database, service, resolver, invocation, setPermissions };
}

export function queueRepository() {
  return new ModerationActionRequestRepository(getPrismaClient());
}
