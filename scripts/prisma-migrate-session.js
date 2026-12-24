const { spawn } = require('node:child_process');

// Prisma runs directly so only its own output, fixed by the pinned dependency, is matched below.
const MIGRATE_ARGS = [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'];
const RETRY_DELAYS_MS = [5_000, 15_000];
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

// A retry is only safe when Prisma never connected. In that case the pinned CLI prints exactly
// these lines in this order. A missing, extra or different line (migration progress, another
// error, truncated output) means the run cannot be proven untouched, so it fails without a retry.
const STDOUT_BEFORE_CONNECTING = [
  /^Datasource "db": PostgreSQL database "[^"]*", schema "[^"]*" at "[^"]*"$/,
];
const STDERR_WHEN_UNREACHABLE = [
  /^Loaded Prisma config from \S+\.$/,
  /^Prisma schema loaded from \S+\.$/,
  /^Error: P1001: Can't reach database server at `[^`]*`$/,
  /^Please make sure your database server is running at `[^`]*`\.$/,
];

function lines(output) {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function isExactly(output, expected) {
  const actual = lines(output);
  return (
    actual.length === expected.length && expected.every((pattern, i) => pattern.test(actual[i]))
  );
}

function isUnreachableBeforeMigrating({ error, signal, code, stdout, stderr }) {
  return (
    !error &&
    !signal &&
    code === 1 &&
    isExactly(stdout, STDOUT_BEFORE_CONNECTING) &&
    isExactly(stderr, STDERR_WHEN_UNREACHABLE)
  );
}

// Migrations need a session connection: the transaction pooler port and flag do not support them.
function sessionUrl(databaseUrl) {
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required for Prisma migrations.');
  }

  let migrationUrl;
  try {
    migrationUrl = new URL(databaseUrl);
  } catch {
    // The parser's own error carries the full input, password included, so it is not passed on.
    throw new Error('DATABASE_URL is not a valid URL.');
  }

  if (migrationUrl.port === '6543') {
    migrationUrl.port = '5432';
  }

  migrationUrl.searchParams.delete('pgbouncer');

  return migrationUrl.toString();
}

// No update notice or color codes: the output matched above must not depend on the environment.
function migrateEnv(env) {
  return {
    ...env,
    DATABASE_URL: sessionUrl(env.DATABASE_URL),
    CHECKPOINT_DISABLE: '1',
    NO_COLOR: '1',
  };
}

function runMigrate(env) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(process.execPath, MIGRATE_ARGS, {
      env,
      stdio: ['inherit', 'pipe', 'pipe'],
    });

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on('error', (error) => resolve({ error, stdout, stderr }));
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeFailure({ error, signal, code }) {
  if (error) return `could not start (${error.code ?? 'spawn error'})`;
  if (signal) return `was stopped by ${signal}`;
  return `exited with code ${code}`;
}

// Tells a database that stayed unreachable apart from a migration failure in the task log.
function whyNotRetried({ stderr = '' }) {
  return stderr.includes('Error: P1001')
    ? 'P1001 was reported, but the output was not the exact form Prisma prints before connecting, so a retry is not proven safe.'
    : 'Only a P1001 before connecting is retried.';
}

async function migrate({
  env = process.env,
  run = runMigrate,
  sleep = wait,
  log = console.error,
} = {}) {
  const childEnv = migrateEnv(env);

  for (let attempt = 1; ; attempt++) {
    const result = await run(childEnv);

    if (!result.error && !result.signal && result.code === 0) {
      return 0;
    }

    if (!isUnreachableBeforeMigrating(result)) {
      log(
        `Prisma migrate ${describeFailure(result)} on attempt ${attempt}. Not retrying: ${whyNotRetried(result)}`
      );
      return result.code || 1;
    }

    if (attempt === MAX_ATTEMPTS) {
      log(`Database still unreachable (P1001) after ${MAX_ATTEMPTS} attempts. No migration ran.`);
      return 1;
    }

    const delayMs = RETRY_DELAYS_MS[attempt - 1];
    log(
      `Database unreachable (P1001) before any migration ran. Retrying in ${delayMs / 1000}s (attempt ${attempt + 1} of ${MAX_ATTEMPTS}).`
    );
    await sleep(delayMs);
  }
}

module.exports = {
  MIGRATE_ARGS,
  migrateEnv,
  RETRY_DELAYS_MS,
  isUnreachableBeforeMigrating,
  migrate,
};

if (require.main === module) {
  migrate().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    }
  );
}
