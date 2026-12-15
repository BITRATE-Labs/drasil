import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { assertCiResults } from './check-ci-results.mjs';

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
