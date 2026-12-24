const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const {
  MIGRATE_ARGS,
  RETRY_DELAYS_MS,
  isUnreachableBeforeMigrating,
  migrate,
  migrateEnv,
} = require('./prisma-migrate-session.js');

const root = join(__dirname, '..');
const POOLED_URL =
  'postgresql://app:not-a-real-secret@db.example.test:6543/postgres?pgbouncer=true';

// Captured from the pinned Prisma CLI.
const DATASOURCE =
  'Datasource "db": PostgreSQL database "postgres", schema "public" at "db.example.test:5432"\n\n';
const LOADED =
  'Loaded Prisma config from prisma.config.js.\n\nPrisma schema loaded from prisma/schema.prisma.\n';
const P1001 =
  "Error: P1001: Can't reach database server at `db.example.test:5432`\n\n" +
  'Please make sure your database server is running at `db.example.test:5432`.\n';
const PROGRESS = '55 migrations found in prisma/migrations\n\n';

const unreachable = { code: 1, signal: null, stdout: DATASOURCE, stderr: LOADED + P1001 };
const applied = { code: 0, signal: null, stdout: DATASOURCE + PROGRESS, stderr: LOADED };

async function runWith(results) {
  const envs = [];
  const sleeps = [];
  const logs = [];
  const code = await migrate({
    env: { DATABASE_URL: POOLED_URL, KEEP: 'yes' },
    run: async (env) => {
      envs.push(env);
      return results[envs.length - 1];
    },
    sleep: async (ms) => void sleeps.push(ms),
    log: (line) => logs.push(line),
  });
  return { code, envs, sleeps, logs };
}

test('a successful first run migrates once on the session connection', async () => {
  const { code, envs, sleeps } = await runWith([applied]);

  assert.equal(code, 0);
  assert.deepEqual(sleeps, []);
  assert.deepEqual(envs, [
    {
      DATABASE_URL: 'postgresql://app:not-a-real-secret@db.example.test:5432/postgres',
      KEEP: 'yes',
      CHECKPOINT_DISABLE: '1',
      NO_COLOR: '1',
    },
  ]);
});

test('an unreachable database is retried after 5 and 15 seconds, then migrates', async () => {
  const { code, envs, sleeps, logs } = await runWith([unreachable, unreachable, applied]);

  assert.equal(code, 0);
  assert.deepEqual(sleeps, [5_000, 15_000]);
  assert.deepEqual(RETRY_DELAYS_MS, [5_000, 15_000]);
  assert.equal(envs.length, 3);
  assert.equal(logs.length, 2);
  assert.ok(!logs.join('\n').includes('not-a-real-secret'));
});

test('a database unreachable on all three attempts fails without a fourth', async () => {
  const { code, envs, sleeps, logs } = await runWith(Array(4).fill(unreachable));

  assert.equal(code, 1);
  assert.equal(envs.length, 3);
  assert.deepEqual(sleeps, [5_000, 15_000]);
  assert.match(logs.at(-1), /after 3 attempts/);
});

const notRetried = {
  'migration progress before P1001': { ...unreachable, stdout: unreachable.stdout + PROGRESS },
  'a second error beside P1001': {
    ...unreachable,
    stderr: unreachable.stderr + 'Error: P3009\n\nmigrate found failed migrations\n',
  },
  'P1001 without the datasource line': { ...unreachable, stdout: '' },
  'P1001 without the closing guidance': {
    ...unreachable,
    stderr: LOADED + "Error: P1001: Can't reach database server at `db.example.test:5432`\n",
  },
  'P1001 without the startup lines': { ...unreachable, stderr: P1001 },
  'P1001 reported twice': { ...unreachable, stderr: unreachable.stderr + P1001 },
  'an unrecognized line': {
    ...unreachable,
    stderr: unreachable.stderr + 'warn something unexpected\n',
  },
  'a failed migration (P3018)': {
    code: 1,
    signal: null,
    stdout: DATASOURCE + PROGRESS + 'Applying migration `20250403144712_initial_prisma_schema`\n',
    stderr: LOADED + 'Error: P3018\n\nA migration failed to apply.\nDatabase error code: 3F000\n',
  },
  'an authentication failure (P1000)': {
    ...unreachable,
    stderr: LOADED + 'Error: P1000: Authentication failed against database server\n',
  },
  'a different exit code': { ...unreachable, code: 2 },
  'a signal': { ...unreachable, code: null, signal: 'SIGTERM' },
  'a spawn failure': {
    error: Object.assign(new Error('spawn'), { code: 'ENOENT' }),
    stdout: '',
    stderr: '',
  },
  'no output': { code: 1, signal: null, stdout: '', stderr: '' },
};

for (const [name, result] of Object.entries(notRetried)) {
  test(`${name} fails on the first attempt`, async () => {
    const { code, envs, sleeps, logs } = await runWith([result, applied]);

    assert.notEqual(code, 0);
    assert.equal(envs.length, 1);
    assert.deepEqual(sleeps, []);
    assert.match(logs[0], /Not retrying/);
    assert.equal(
      logs[0].includes('not the exact form'),
      (result.stderr ?? '').includes('Error: P1001')
    );
    assert.equal(isUnreachableBeforeMigrating(result), false);
  });
}

test('migrating without DATABASE_URL is refused before anything runs', async () => {
  await assert.rejects(migrate({ env: {}, run: assert.fail }), /DATABASE_URL is required/);
});

test('a malformed DATABASE_URL exits nonzero without printing it or retrying', () => {
  const result = spawnSync(process.execPath, [join(__dirname, 'prisma-migrate-session.js')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      DATABASE_URL: 'postgresql://app:not-a-real-secret@db.example.test:port/db',
    },
  });
  const output = result.stdout + result.stderr;

  assert.equal(result.status, 1);
  assert.match(output, /^DATABASE_URL is not a valid URL\.$/m);
  assert.ok(!output.includes('not-a-real-secret'));
  assert.ok(!output.includes('Retrying'));
});

test('the pinned Prisma CLI output for a closed loopback port is recognized as retryable', () => {
  // Nothing listens on loopback port 1, so the real CLI reports P1001 without reaching anything.
  const result = spawnSync(process.execPath, MIGRATE_ARGS, {
    cwd: root,
    encoding: 'utf8',
    env: migrateEnv({
      ...process.env,
      DATABASE_URL: 'postgresql://app:unused@127.0.0.1:1/postgres',
    }),
  });

  assert.equal(
    isUnreachableBeforeMigrating({
      code: result.status,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
    }),
    true,
    `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`
  );
});

test('production runs this script as the migration task command', () => {
  const workflow = readFileSync(join(root, '.github/workflows/deploy-prod.yml'), 'utf8');
  const overrides = JSON.parse(workflow.match(/MIGRATION_OVERRIDES_JSON='(.+)'/)[1]);

  assert.deepEqual(overrides.containerOverrides[0].command, [
    'node',
    'scripts/prisma-migrate-session.js',
  ]);
  assert.deepEqual(MIGRATE_ARGS.slice(1), ['migrate', 'deploy']);
});
