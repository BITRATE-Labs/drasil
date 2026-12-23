import type { Page } from '@playwright/test';
import { fullSource, fullStatement, workspaceIds as id } from './workspaceFixtures';
import { expect, fixtures, test } from './workspaceTest';

const inbox = '/admin/inbox';
const harborCase = '91000000-0000-4000-8000-000000000101';
const allServers = (page: Page) =>
  page.getByRole('link', { name: 'All servers inbox', exact: true });
const next = (page: Page) => page.getByRole('link', { name: /^Review next/ });

function caseRow(page: Page, caseId: string, server: string) {
  return page.getByRole('list').locator(`a[href*="${caseId}"]`).filter({ hasText: server });
}

async function moderationRequests() {
  const requests = await fixtures.pool.query(
    'select server_id, verification_event_id from moderation_action_requests where server_id=any($1::text[])',
    [[id.guild, id.foreignGuild]]
  );
  return requests.rows;
}

test.beforeEach(async () => {
  fixtures.setServers([
    { id: id.guild, name: 'Pine Grove', icon: null, owner: true, permissions: '8' },
    { id: id.foreignGuild, name: 'Harbor Studio', icon: null, owner: true, permissions: '8' },
  ]);
  await fixtures.pool.query(
    `update verification_events set created_at=now()-interval '1 day', updated_at=now(),
       metadata=jsonb_build_object('review_activity',jsonb_build_object('kind','reply','at',now()))
      where id=$1`,
    [id.case]
  );
  // The same member has an older case elsewhere. A decision belongs to just one server.
  await fixtures.pool.query(
    `insert into verification_events(id,server_id,user_id,status,created_at,updated_at)
      values($1,$2,$3,'pending',now()-interval '30 days',now()-interval '30 days')`,
    [harborCase, id.foreignGuild, id.member]
  );
});

test('a new reply outranks an older case and a confirmed decision advances across servers', async ({
  page,
}) => {
  // Isolate the two decisions from the unrelated alerts and reports in the mixed fixture.
  await fixtures.pool.query('delete from moderation_queue_items where server_id=$1', [id.guild]);
  await fixtures.pool.query(
    "update report_intakes set status='dismissed' where server_id=$1 and status='submitted'",
    [id.guild]
  );
  await page.goto('/admin');
  await allServers(page).click();
  await expect(page).toHaveURL(inbox);
  await expect(page.getByRole('heading', { name: 'All servers inbox' })).toBeVisible();
  await expect(caseRow(page, harborCase, 'Harbor Studio')).toBeVisible();
  await expect(caseRow(page, id.case, 'Pine Grove')).toContainText('Member replied');
  await expect(next(page)).toHaveAttribute('href', new RegExp(id.case));
  await next(page).click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === `/admin/guild/${id.guild}/inbox` &&
      url.searchParams.get('selected') === `case:${id.case}` &&
      url.searchParams.get('from') === 'unified'
  );

  const decisions = page.getByRole('region', { name: 'Case decisions' });
  const verify = { name: 'Verify member', exact: true };
  await decisions.getByRole('button', verify).click();
  await page.getByRole('dialog').getByRole('button', verify).click();
  await expect(decisions.getByRole('status')).toContainText('Verification queued');
  await fixtures.finishCase();
  await expect(decisions.getByRole('status')).toContainText('Member verified', { timeout: 12000 });

  await allServers(page).click();
  await expect(page).toHaveURL(inbox);
  await expect(next(page)).toHaveAttribute('href', new RegExp(harborCase));
  await expect(page.locator(`a[href*="${id.case}"]`)).toHaveCount(0);
  expect(await moderationRequests()).toEqual([
    { server_id: id.guild, verification_event_id: id.case },
  ]);
});

test('scheduled cases stay in Waiting while reports and alerts remain available on mobile', async ({
  page,
}, testInfo) => {
  await fixtures.pool.query(
    "update verification_events set review_after=now()+interval '1 day' where id=$1",
    [harborCase]
  );
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(inbox);
  const queue = page.getByRole('list', { name: 'Needs review' });
  await expect(queue.locator(`a[href*="${id.report}"]`)).toBeVisible();
  await expect(queue.locator(`a[href*="${id.observed}"]`)).toBeVisible();
  await expect(caseRow(page, harborCase, 'Harbor Studio')).toHaveCount(0);
  const html = await page.content();
  for (const evidence of [fullSource, fullStatement])
    expect(html).not.toContain(evidence.split('\n')[0]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('unified-mobile.png'), fullPage: true });
  await page.getByRole('button', { name: /^Waiting/ }).click();
  await expect(caseRow(page, harborCase, 'Harbor Studio')).toContainText('Review scheduled');
  await expect(next(page)).toHaveCount(0);
  await expect(page.locator(`a[href*="${id.report}"]`)).toHaveCount(0);
});

test('a waiting review only prompts for refresh within the selected servers', async ({ page }) => {
  await fixtures.pool.query(
    "update verification_events set review_after=now()+interval '1 day' where id=$1",
    [harborCase]
  );
  await page.clock.setFixedTime(new Date(Date.now() + 2 * 86_400_000));
  await page.goto(inbox);
  const due = page.getByText('A waiting review is due.', { exact: false });
  await expect(due).toBeVisible();
  await page.getByRole('button', { name: /^Waiting/ }).click();
  const filter = page.getByRole('combobox', { name: 'Filter by server' });
  await filter.selectOption(id.guild);
  await expect(page.getByText('No waiting cases.')).toBeVisible();
  await expect(due).toHaveCount(0);
  await filter.selectOption(id.foreignGuild);
  await expect(due).toBeVisible();
});

test('skipping a breach only changes this view and filtering starts with the selected server', async ({
  page,
}, testInfo) => {
  await page.goto(inbox);
  await expect(next(page)).toHaveAttribute('href', new RegExp(id.breach));
  await page.screenshot({ path: testInfo.outputPath('unified-desktop.png'), fullPage: true });
  const links = page.getByRole('list', { name: 'Needs review' }).getByRole('link');
  const order = () => links.evaluateAll((items) => items.map((item) => item.getAttribute('href')));
  await expect(links.first()).toContainText('Quarantine breach');
  const original = await order();
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await expect(next(page)).toHaveAttribute('href', original[1]!);
  expect(await order()).toEqual([...original.slice(1), original[0]]);
  const filter = page.getByRole('combobox', { name: 'Filter by server' });
  await filter.selectOption(id.foreignGuild);
  await expect(next(page)).toHaveAttribute('href', new RegExp(harborCase));
  await expect(caseRow(page, id.case, 'Pine Grove')).toHaveCount(0);
  await filter.selectOption('');
  await expect(next(page)).toHaveAttribute('href', new RegExp(id.breach));
  expect(await order()).toEqual(original);
  expect(await moderationRequests()).toEqual([]);
});

test('a large directory can continue to the last server and return from its case', async ({
  page,
}) => {
  const extra = Array.from({ length: 11 }, (_, index) =>
    String(910000000000000701n + BigInt(index))
  );
  const servers = [id.guild, ...extra, id.foreignGuild];
  fixtures.setServers(
    servers.map((guildId, index) => ({
      id: guildId,
      name: `Server ${index + 1}`,
      icon: null,
      owner: true,
      permissions: '8',
    }))
  );
  await fixtures.pool.query(
    "insert into servers(guild_id,is_active,settings) select unnest($1::text[]),true,'{}'",
    [extra]
  );
  try {
    await page.goto(inbox);
    await expect(page.locator(`a[href*="${harborCase}"]`)).toHaveCount(0);
    const retry = page.getByRole('alert').getByRole('link', { name: 'Retry this group' });
    await expect(retry).toHaveAttribute('href', inbox);
    await page.getByRole('link', { name: 'Next servers' }).click();
    await expect(page).toHaveURL(inbox + '?start=12');
    await expect(next(page)).toHaveAttribute('href', new RegExp(harborCase));
    await next(page).click();
    await allServers(page).click();
    await expect(page).toHaveURL(inbox + '?start=12');
    await expect(next(page)).toHaveAttribute('href', new RegExp(harborCase));
    await page.getByRole('link', { name: 'First servers' }).click();
    await expect(page).toHaveURL(inbox);
    await expect(next(page)).toHaveAttribute('href', new RegExp(id.breach));
  } finally {
    await fixtures.pool.query('delete from servers where guild_id=any($1::text[])', [extra]);
  }
});

test('an unavailable server leaves other work visible and recovers on retry', async ({ page }) => {
  fixtures.setProviderFailure('member', 503);
  await page.goto(inbox);
  await expect(caseRow(page, harborCase, 'Harbor Studio')).toBeVisible();
  const alert = page.getByRole('alert').filter({ hasText: '1 server is unavailable' });
  await expect(alert).toBeVisible();
  expect(await page.content()).not.toContain(id.case);

  fixtures.setProviderFailure('member');
  await alert.getByRole('link', { name: 'Try again' }).click();
  await expect(caseRow(page, id.case, 'Pine Grove')).toBeVisible();
});

test('a fresh sign-in resumes the selected cross-server review without carrying extra parameters', async ({
  context,
  page,
}) => {
  await context.clearCookies();
  const target = `/admin/guild/${id.guild}/inbox?selected=case%3A${id.case}&from=unified`;
  const response = await page.request.get(`${target}&request=old&returnTo=other`, {
    maxRedirects: 0,
  });
  expect(response.status()).toBe(307);
  const login = new URL(response.headers().location, response.url());
  expect(login.pathname).toBe('/api/auth/discord');
  expect(login.searchParams.get('returnTo')).toBe(target);
});

test('delivery failures outrank recent replies and are distinct from acknowledged alerts', async ({
  page,
}) => {
  await fixtures.pool.query(
    "delete from moderation_queue_items where server_id=$1 and item_type='quarantine_breach_attention'",
    [id.guild]
  );
  // Playwright loads this seed as ESM. The application test helpers run under CommonJS.
  const response = {
    action: 'kick',
    outcome: 'kicked',
    attention: 'required',
    caseId: null,
    updatedAt: '2026-11-11T00:00:00.000Z',
    failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
  };
  const update = (attention: string) =>
    fixtures.pool.query('update detection_events set metadata=$2 where id=$1', [
      id.observed,
      { automatic_moderation_response: { ...response, attention } },
    ]);
  await update('required');
  await page.goto(inbox);
  await expect(next(page)).toHaveAttribute('href', new RegExp(id.observed));
  await expect(
    page.getByRole('list', { name: 'Needs review' }).getByRole('link').first()
  ).toContainText('Delivery failed');
  await update('acknowledged');
  await page.reload();
  await expect(next(page)).not.toHaveAttribute('href', new RegExp(id.observed));
  await expect(page.getByRole('link', { name: /Acknowledged, response incomplete/ })).toBeVisible();
});

test('losing permission blocks an existing link and removes the server on the next read', async ({
  page,
}) => {
  await page.goto(inbox);
  const primary = caseRow(page, id.case, 'Pine Grove');
  await expect(primary).toBeVisible();
  fixtures.setSelectedAuthority(false, '0');
  await primary.click();
  await expect(page.getByText('Server access required', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Verify member' })).toHaveCount(0);

  await page.goto(inbox);
  await expect(caseRow(page, harborCase, 'Harbor Studio')).toBeVisible();
  const html = await page.content();
  for (const privateValue of [id.case, id.report, id.observed, 'Pine Grove'])
    expect(html).not.toContain(privateValue);
});

test.describe('cross-server inbox on touch screens', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 720 } });

  test('server controls stay reachable and row details scale with enlarged text', async ({
    page,
  }) => {
    await page.goto('/admin');
    const open = allServers(page);
    await expect(open).toBeVisible();
    expect((await open.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await page.locator('html').evaluate((el) => (el.style.fontSize = '200%'));
    const server = page.getByRole('article').filter({ hasText: 'Pine Grove' });
    const setup = server.getByRole('link', { name: /Finish setup/ });
    const alternate = server.getByRole('link', { name: 'Inbox', exact: true });
    await expect(setup).toBeVisible();
    const setupBox = (await setup.boundingBox())!;
    expect((await alternate.boundingBox())?.y).toBeGreaterThanOrEqual(setupBox.y + setupBox.height);
    const arrow = setup.locator('svg');
    const labelSize = await arrow.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect((await arrow.boundingBox())?.width).toBeGreaterThanOrEqual(labelSize);
    await open.tap();
    await expect(page).toHaveURL(inbox);

    const filter = page.getByRole('combobox', { name: 'Filter by server' });
    const refresh = page.getByRole('link', { name: 'Refresh inbox', exact: true });
    const waiting = page.getByRole('button', { name: /^Waiting/ });
    const ready = page.getByRole('button', { name: /^Needs review/ });
    const skip = page.getByRole('button', { name: 'Skip for now' });
    for (const control of [filter, refresh, waiting, ready, skip, next(page)]) {
      await expect(control).toBeVisible();
      const target = await control.boundingBox();
      expect(target?.height).toBeGreaterThanOrEqual(44);
      expect(target?.width).toBeGreaterThanOrEqual(44);
    }

    const timestamp = page.getByRole('list', { name: 'Needs review' }).locator('time').first();
    const size = () => timestamp.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    const original = await size();
    await page.locator('html').evaluate((el) => (el.style.fontSize = '200%'));
    expect(await size()).toBeCloseTo(2 * original);
    const reason = page.getByText('Quarantine breach', { exact: true }).first();
    const reasonBox = (await reason.boundingBox())!;
    expect((await timestamp.boundingBox())?.y).toBeGreaterThanOrEqual(
      reasonBox.y + reasonBox.height
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );

    await waiting.tap();
    await expect(waiting).toHaveAttribute('aria-pressed', 'true');
    await ready.tap();
    await filter.selectOption(id.foreignGuild);
    await expect(next(page)).toHaveAttribute('href', new RegExp(harborCase));
    await next(page).tap();
    await allServers(page).tap();
    await expect(page).toHaveURL(inbox);
    await expect(next(page)).toHaveAttribute('href', new RegExp(id.breach));
  });
});
