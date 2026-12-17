import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { assertCiResults } from './check-ci-results.mjs';

test('functional CI checks require a successful Chromium launch and visual checks install fonts', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const command = 'bash scripts/install-ci-chromium.sh';
  assert.deepEqual(
    workflow
      .split('\n')
      .filter((line) => line.includes(command))
      .map((line) => line.trim()),
    [
      'run: ' + command + ' "${{ matrix.lane }}"',
      'run: ' + command + ' smoke',
      'run: ' + command + ' visual',
    ]
  );
  const script = readFileSync(new URL('install-ci-chromium.sh', import.meta.url), 'utf8');
  for (const [lane, state, code, expected] of [
    ['mcp', 'ready', 0, 'shell probe'],
    ['smoke', 'missing', 0, 'shell probe full probe'],
    ['smoke', 'broken', 1, 'shell probe full probe'],
    ['mcp', 'timeout', 0, 'shell timeout full probe'],
    ['mcp', 'failed-install', 7, 'shell probe full'],
    ['workspace', 'ready', 0, 'full'],
    ['visual', 'ready', 0, 'full'],
    ['unknown', 'ready', 2, ''],
  ]) {
    const result = spawnSync('bash', ['-s', '--', lane], {
      encoding: 'utf8',
      cwd: new URL('../', import.meta.url),
      input: `PATH=/empty
state=${state}
repaired=false
sudo() { :; }
npm() {
  [[ "$*" == *" --only-shell chromium" || "$*" == *" --only-shell --with-deps chromium" ]] || return 2
  if [[ "$*" != *--with-deps* ]]; then echo shell; return 0; fi
  echo full
  if [[ "$state" == failed-install ]]; then return 7; fi
  repaired=true
}
timeout() {
  [[ "$*" == "-k 5s 60s node --input-type=module -e "* ]] || return 2
  if [[ "$state" == timeout && "$repaired" == false ]]; then echo timeout; return 124; fi
  echo probe
  [[ "$state" == ready || ( "$state" != broken && "$repaired" == true ) ]]
}
${script}`,
    });
    assert.equal(result.status, code, result.stderr);
    assert.equal(result.stdout.trim().split(/\s+/).join(' '), expected, lane);
  }
});

const jobs = ['static-unit', 'database-acceptance', 'browser-smoke', 'package-smoke'];
const successful = () => Object.fromEntries(jobs.map((job) => [job, { result: 'success' }]));

test('only workspace and MCP are optional and pushes require successful direct deploy gates', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const context = '.github/ci-context.md';
  assert.ok(workflow.includes(`context-path: ${context}`));
  assert.ok(readFileSync(new URL(`../${context}`, import.meta.url), 'utf8').trim());
  const matrix = workflow.slice(
    workflow.indexOf('  database-acceptance:'),
    workflow.indexOf('    services:')
  );
  assert.match(matrix, /needs: select-ci\s+if: \$\{\{ !cancelled\(\) \}\}/);
  assert.ok(matrix.includes('lane: [native-database, workspace, mcp]'));
  assert.ok(matrix.includes('part: [1, 2]'));
  assert.deepEqual(
    [...matrix.matchAll(/contains\(needs\.select-ci\.outputs\.skip-list, ',([^,]+),'/g)].map(
      (match) => match[1]
    ),
    ['workspace', 'mcp']
  );
  const fallback = workflow.slice(
    workflow.indexOf('      - name: Validate workspace production build without Playwright'),
    workflow.indexOf('      - name: Workspace acceptance')
  );
  assert.ok(fallback.includes("matrix.lane == 'native-database'"));
  const selection =
    "needs.select-ci.result == 'success' && contains(needs.select-ci.outputs.skip-list, ',workspace,')";
  assert.ok(matrix.includes(`${selection} && 'workspace'`));
  assert.ok(fallback.replace(/\s+/g, ' ').includes(selection));
  assert.ok(fallback.includes('run: npm --ignore-scripts run ci:workspace:build'));
  const deploy = workflow.slice(workflow.indexOf('  deploy-web-prod:'));
  assert.ok(
    deploy.includes(
      "!cancelled() && !failure() && github.ref == 'refs/heads/main' && github.event_name == 'push'"
    )
  );
  for (const gate of deploy.match(/needs: \[(.+?)\]/)[1].split(', ')) {
    assert.ok(deploy.includes(`needs.${gate}.result == 'success'`));
  }
});

test('accepts success from every required execution job', () => {
  assert.doesNotThrow(() => assertCiResults(successful()));
});

for (const job of jobs) {
  test(`${job} cannot be absent or unsuccessful`, () => {
    for (const result of ['failure', 'cancelled', 'skipped', 'in_progress', undefined]) {
      const results = successful();
      results[job] = { result };
      assert.throws(() => assertCiResults(results), { message: new RegExp(job) });
    }
    const missing = successful();
    delete missing[job];
    assert.throws(() => assertCiResults(missing), { message: new RegExp(job) });
  });
}

test('rejects empty or invalid results', () => {
  for (const value of [{}, null, undefined, [], 'success'])
    assert.throws(() => assertCiResults(value));
});

test('also requires any additional workflow prerequisite to succeed', () => {
  for (const result of ['failure', 'cancelled', 'skipped', 'in_progress', undefined]) {
    assert.throws(() => assertCiResults({ ...successful(), 'additional-check': { result } }), {
      message: /additional-check/,
    });
  }
  assert.doesNotThrow(() =>
    assertCiResults({ ...successful(), 'additional-check': { result: 'success' } })
  );
});

test('CLI rejects missing or malformed JSON and propagates failure', () => {
  for (const value of ['', '{', JSON.stringify({}), JSON.stringify(successful())]) {
    const result = spawnSync(process.execPath, ['scripts/check-ci-results.mjs'], {
      env: { ...process.env, CI_RESULTS: value },
      encoding: 'utf8',
    });
    assert.equal(result.status, value === JSON.stringify(successful()) ? 0 : 1);
  }
});
