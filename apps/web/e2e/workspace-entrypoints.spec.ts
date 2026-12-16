import { createHash } from 'node:crypto';
import { inspectEntryPresentation } from './entrypointPresentation';
import type { Page } from '@playwright/test';
import { expect, test, fixtures } from './workspaceTest';
import { workspaceIds as id } from './workspaceFixtures';

async function chrome(page: Page) {
  await expect(page.getByRole('main')).toHaveCount(1);
  await expect(
    page.getByRole('link', { name: 'Drasil', exact: true }).filter({ visible: true })
  ).toHaveCount(1);
  await expect(
    page.locator('img[src="/brand/drasil-tree.png"]').filter({ visible: true })
  ).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test('entrypoints retain brand, account and active workspace destinations', async ({ page }) => {
  const signIns: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/auth/discord') signIns.push(request.url());
  });
  await page.goto('/');
  const openWorkspace = page.getByRole('link', { name: 'Open moderation workspace', exact: true });
  await openWorkspace.hover();
  await page.waitForLoadState('networkidle');
  expect(signIns).toEqual([]);
  await chrome(page);
  await expect(openWorkspace).toHaveAttribute('href', '/admin');
  await openWorkspace.click();
  await expect(page).toHaveURL('/admin');
  expect(signIns).toEqual([]);
  await chrome(page);
  await expect(page.getByText('Test moderator', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Inbox', exact: true }).click();
  for (const [label, path] of [
    ['Inbox', 'inbox'],
    ['History', 'history'],
    ['Rules', 'rules'],
    ['Settings', 'setup'],
    ['Operations', 'operations'],
  ]) {
    await page
      .getByRole('navigation', { name: 'Workspace', exact: true })
      .getByRole('link', { name: label, exact: true })
      .click();
    await expect(page).toHaveURL(`/admin/guild/${id.guild}/${path}`);
    await chrome(page);
    await expect(
      page
        .getByRole('navigation', { name: 'Workspace', exact: true })
        .locator('[aria-current="page"]')
    ).toHaveText(label);
    await expect(page.getByText('Test moderator', { exact: true })).toBeVisible();
    await expect(page.getByText('Moderation test server', { exact: true }).first()).toBeVisible();
  }
  await page.goto(`/admin/guild/${id.guild}/members/${id.member}`);
  await chrome(page);
  await expect(
    page
      .getByRole('navigation', { name: 'Workspace', exact: true })
      .locator('[aria-current="page"]')
  ).toHaveText('History');
  await page
    .getByRole('button', { name: 'Moderation test server, switch server', exact: true })
    .click();
  await page.getByRole('link', { name: 'All servers' }).click();
  await expect(page.getByRole('heading', { name: 'Choose a server' })).toBeVisible();
});

test('the server picker shows progress until permissions arrive', async ({ page }) => {
  const release = fixtures.pauseDirectory();
  const status = page.getByRole('status').filter({ hasText: 'Checking your Discord servers' });
  try {
    await page.goto('/admin', { waitUntil: 'commit' });
    await expect(status).toBeVisible();
    await expect(page.getByText('No servers available')).toHaveCount(0);
    await expect(page.getByRole('article')).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.getByRole('article').getByText('Moderation test server')).toBeVisible();
  await expect(status).toHaveCount(0);
  expect(fixtures.calls.filter((call) => call.includes('/users/@me/guilds'))).toHaveLength(1);
});

test('a temporary directory outage offers a fresh lookup instead of an empty server list', async ({
  page,
}) => {
  fixtures.setProviderFailure('directory', 503);
  await page.goto('/admin');
  await expect(
    page.getByRole('alert').getByRole('heading', { name: 'Couldn’t load your Discord servers' })
  ).toBeVisible();
  await expect(page.getByText('No servers available')).toHaveCount(0);
  await expect(page.getByRole('article')).toHaveCount(0);
  fixtures.setProviderFailure('directory');
  await page.getByRole('link', { name: 'Try again' }).click();
  await expect(page.getByRole('article').getByText('Moderation test server')).toBeVisible();
});

for (const status of [401, 403]) {
  test(`denied directory access (${status}) offers sign-in without starting it automatically`, async ({
    page,
  }) => {
    const signIns: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/auth/discord') signIns.push(request.url());
    });
    fixtures.setProviderFailure('directory', status);
    await page.goto('/admin');
    const signIn = page.getByRole('alert').getByRole('link', { name: 'Sign in with Discord' });
    await expect(signIn).toHaveAttribute('href', '/api/auth/discord?returnTo=%2Fadmin');
    await expect(page.getByRole('article')).toHaveCount(0);
    await expect(page.getByText('Controlled provider failure')).toHaveCount(0);
    await signIn.hover();
    expect(signIns).toEqual([]);
    expect(fixtures.calls.filter((call) => call.includes('/users/@me/guilds'))).toHaveLength(1);
  });
}

for (const [section, failure] of [
  ['history', 500],
  ['setup', 524],
] as const) {
  const destination = `/admin/guild/${id.guild}/${section}`;

  test(`${section} sends an unauthorized moderator to the server picker without retrying`, async ({
    page,
  }) => {
    await page.goto(`/admin/guild/${id.foreignGuild}/${section}`);
    const notice = page.getByRole('alert');
    await expect(notice.getByRole('heading', { name: 'Server access required' })).toBeVisible();
    await expect(notice.getByRole('link', { name: 'Choose a server' })).toHaveAttribute(
      'href',
      '/admin'
    );
    await expect(page.getByText('Try again', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Sign in with Discord', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0);
    await expect(page.getByText('Moderation test server', { exact: true })).toHaveCount(0);
    expect(fixtures.calls.filter((call) => call.endsWith('/users/@me/guilds'))).toHaveLength(1);
    expect(fixtures.calls.filter((call) => call.endsWith('/users/@me'))).toHaveLength(1);
    await notice.getByRole('link', { name: 'Choose a server' }).click();
    await expect(page.getByRole('article').getByText('Moderation test server')).toBeVisible();
  });

  test(`${section} waits for access before showing any server information`, async ({ page }) => {
    // Exercise the live directory path when the bot cannot see the selected server.
    fixtures.setProviderFailure('guild', 404);
    const release = fixtures.pauseDirectory();
    const status = page.getByRole('status').filter({ hasText: 'Checking your access' });
    try {
      await page.goto(destination, { waitUntil: 'commit' });
      await expect(status).toBeVisible();
      await expect(page.getByText('Moderation test server', { exact: true })).toHaveCount(0);
      await expect(page.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0);
    } finally {
      release();
    }
    await expect(page.getByRole('navigation', { name: 'Workspace' })).toBeVisible();
    await expect(status).toHaveCount(0);
  });

  test(`${section} can recover in place after a Discord ${failure}`, async ({ page }) => {
    fixtures.setProviderFailure('guild', 404);
    fixtures.setProviderFailure('directory', failure);
    await page.goto(destination);
    const retry = page.getByRole('alert').getByRole('link', { name: 'Try again' });
    await expect(retry).toHaveAttribute('href', destination);
    await expect(page.getByText('Controlled provider failure')).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0);
    expect(fixtures.calls.filter((call) => call.includes('/users/@me/guilds'))).toHaveLength(1);
    fixtures.setProviderFailure('directory');
    await retry.click();
    await expect(page).toHaveURL(destination);
    await expect(page.getByRole('navigation', { name: 'Workspace' })).toBeVisible();
  });

  test(`${section} preserves the sign-in destination when Discord declines access`, async ({
    page,
  }) => {
    fixtures.setProviderFailure('guild', 403);
    fixtures.setProviderFailure('directory', 401);
    await page.goto(destination);
    const link = page.getByRole('alert').getByRole('link', { name: 'Sign in with Discord' });
    await expect(link).toBeVisible();
    const target = new URL((await link.getAttribute('href'))!, page.url());
    expect(target.pathname).toBe('/api/auth/discord');
    expect(target.searchParams.get('returnTo')).toBe(destination);
    await expect(page.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0);
  });
}

test('selected admin pages can open without enumerating servers but recheck permission on every visit', async ({
  page,
}) => {
  fixtures.setProviderFailure('directory', 429);
  fixtures.setSelectedAuthority(false, '32');
  for (const section of ['history', 'setup', 'operations']) {
    await page.goto(`/admin/guild/${id.guild}/${section}`);
    await expect(page.getByRole('navigation', { name: 'Workspace' })).toBeVisible();
  }
  fixtures.setSelectedAuthority(false, '0');
  for (const section of ['history', 'setup', 'operations']) {
    await page.goto(`/admin/guild/${id.guild}/${section}`);
    await expect(page.getByRole('heading', { name: 'Server access required' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0);
  }
  expect(fixtures.calls.filter((call) => call.endsWith('/users/@me/guilds'))).toHaveLength(0);
});

test('an identity failure never falls back to a more permissive directory', async ({ page }) => {
  const destination = `/admin/guild/${id.guild}/history`;
  fixtures.setProviderFailure('identity', 401);
  await page.goto(destination);
  await expect(page.getByRole('link', { name: 'Sign in with Discord' })).toHaveAttribute(
    'href',
    '/api/auth/discord?' + new URLSearchParams({ returnTo: destination })
  );
  fixtures.setProviderFailure('identity');
  for (const error of [403, 500]) {
    fixtures.setProviderFailure('roles', error);
    await page.goto(destination);
    await expect(page.getByRole('link', { name: 'Try again' })).toBeVisible();
  }
  await expect(page.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0);
  expect(fixtures.calls.filter((call) => call.endsWith('/users/@me/guilds'))).toHaveLength(0);
});

test('signed-out visitors return to their original destination after Discord sign-in', async ({
  context,
  page,
}) => {
  await context.clearCookies();
  for (const destination of [
    '/admin',
    '/report',
    `/admin/guild/${id.guild}/history`,
    `/admin/guild/${id.guild}/setup`,
  ]) {
    const response = await page.request.get(destination, { maxRedirects: 0 });
    expect(response.status()).toBe(307);
    const signIn = new URL(response.headers().location, response.url());
    expect(signIn.pathname).toBe('/api/auth/discord');
    expect(signIn.searchParams.get('returnTo')).toBe(destination);
  }
});

test('mobile menu restores keyboard focus and theme persists through public reporting', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/admin/guild/${id.guild}/history`);
  await chrome(page);
  const menu = page.getByRole('button', { name: 'Moderation test server workspace menu' });
  await menu.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Inbox', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expect(menu).toBeFocused();
  await page.getByRole('button', { name: 'Toggle light and dark mode' }).click();
  // The next page must honor the preference even if navigation interrupts the fade.
  const theme = await page.evaluate(() => localStorage.getItem('drasil-theme'));
  expect(theme).toMatch(/^(light|dark)$/);
  await page.goto('/');
  await page.getByRole('link', { name: 'Report a user', exact: true }).click();
  await expect(page).toHaveURL('/report');
  await chrome(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme!);
  await page.getByRole('link', { name: 'Start report', exact: true }).click();
  await chrome(page);
  await expect(page.getByRole('button', { name: 'Submit report', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Change server', exact: true }).click();
  await expect(page).toHaveURL('/report');
});

test('missing pages remain 404 and unexpected reads recover with a fresh GET', async ({ page }) => {
  const response = await page.goto('/missing-controlled-entry');
  expect(response?.status()).toBe(404);
  await chrome(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
  // A non-authentication client error still exercises the segment's generic error boundary.
  fixtures.setProviderFailure('directory', 400);
  await page.goto('/admin');
  await chrome(page);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Unable to load this workspace' })
  ).toBeVisible();
  await expect(page.getByText('Controlled provider failure')).toHaveCount(0);
  fixtures.setProviderFailure('directory');
  const navigation = page.waitForRequest(
    (request) => request.isNavigationRequest() && new URL(request.url()).pathname === '/admin'
  );
  await page.getByRole('button', { name: 'Try again' }).click();
  expect((await navigation).method()).toBe('GET');
  await expect(page.getByRole('heading', { name: 'Choose a server' })).toBeVisible();
});

test('server settings retain folded fields and reveal a validation error before submission', async ({
  page,
}) => {
  await page.goto(`/admin/guild/${id.guild}/setup`);
  const group = page.locator('summary').filter({ hasText: 'Detection and response' });
  const threshold = page.getByLabel('Message burst threshold');
  // The streamed settings can be attached inside a hidden Suspense segment before reveal.
  await expect(group).toBeVisible();
  await expect(threshold).not.toBeVisible();
  await group.press('Enter');
  await expect(threshold).toBeVisible();
  await threshold.fill('7');
  await group.click();
  await expect(threshold).not.toBeVisible();
  await group.click();
  await expect(threshold).toHaveValue('7');
  await threshold.fill('-1');
  await group.click();
  await expect(threshold).not.toBeVisible();
  await page.getByRole('button', { name: 'Save setup', exact: true }).click();
  await expect(threshold).toBeVisible();
  await expect(threshold).toBeFocused();
  await expect(threshold).toHaveValue('-1');
});

test('entry presentation stays flat and readable in desktop/mobile light/dark', async ({
  page,
}) => {
  test.setTimeout(120_000);
  for (const [name, destination] of [
    ['home', '/'],
    ['server-picker', '/admin'],
    ['history', `/admin/guild/${id.guild}/history`],
    ['settings', `/admin/guild/${id.guild}/setup`],
    ['onboarding', `/admin/guild/${id.guild}/onboarding`],
    ['operations', `/admin/guild/${id.guild}/operations`],
    ['member-history', `/admin/guild/${id.guild}/members/${id.member}`],
    ['report-servers', '/report'],
    ['report-form', `/report/guild/${id.guild}`],
    ['captcha-unavailable', '/captcha/unavailable-controlled-link'],
    ['mcp-disabled', '/mcp/connect'],
    ['not-found', '/missing-controlled-entry'],
  ]) {
    await page.goto(destination);
    await inspectEntryPresentation(page, name);
  }
  const token = 'controlled-pending-captcha-'.padEnd(43, 'x');
  await fixtures.pool.query(
    `insert into captcha_challenges
    (verification_event_id, server_id, user_id, request_source, pass_effect, case_revision_at_issue,
    method_revision, link_token_hash, expires_at)
    values ($1,$2,$3,'moderator','evidence_only',0,1,$4,now()+interval '1 hour')`,
    [id.case, id.guild, id.member, createHash('sha256').update(token).digest('hex')]
  );
  await page.goto(`/captcha/${token}`);
  await expect(page.getByRole('link', { name: 'Continue with Discord' })).toHaveAttribute(
    'href',
    `/api/captcha/auth/${token}`
  );
  await inspectEntryPresentation(page, 'captcha-pending-login');
});
