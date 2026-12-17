import { expect, fixtures, test } from './workspaceTest';
import type { Locator, Page } from '@playwright/test';
import { workspaceIds as id } from './workspaceFixtures';

const inbox = `/admin/guild/${id.guild}/inbox`;
const selected = inbox + '?selected=case:' + id.case;
const label = 'Pine Grove, switch server';
const alternate = 'Harbor Studio';
const names = [
  'Pine Grove',
  alternate,
  'Lunar Arcade',
  'Hiking Club',
  'Night School',
  'Studio Seven',
  'Garden Room',
  'Open Sessions',
];
const demoServers = names.map((name, index) => ({
  name,
  id: [id.guild, id.foreignGuild][index] ?? '91000000000000015' + index,
  icon: index === 5 ? null : (index === 0 ? 'a_' : '') + (index + 1).toString().repeat(32),
  permissions: index === 1 ? '32' : '0',
  owner: index !== 1,
}));
const directoryCalls = () =>
  fixtures.calls.filter((call) => call.endsWith('/users/@me/guilds')).length;
const trigger = (page: Page) => page.getByRole('button', { name: label });
const popup = (page: Page) => page.getByRole('dialog', { name: 'Switch server' });

// Synthetic art, served only by the local browser fixture.
const icons = [
  ['none', '#37ac81', 'M60 13L33 51H45L23 81H51V100H69V81H97L75 51H87Z'],
  ['#254c86', '#fcdd9c', 'M57 15V74H19ZM65 29L100 74H65ZM15 81H105L89 99H32Z'],
  [
    'none',
    '#9a75ed',
    'M65 16a43 43 0 1 0 38 64A50 50 0 0 1 65 16M88 23l5 10 11 2-8 8 2 11-10-5-10 5 2-11-8-8 11-2Z',
  ],
  ['#a3442b', '#ffd19d', 'M10 92L49 28L69 60L83 42L111 92Z'],
  ['#242c4d', '#c5c5ff', 'M15 42L60 21L105 42L60 63ZM32 58L60 71L88 58V84L60 98L32 84Z'],
  null,
  ['#cedfba', '#47694b', 'M18 21Q78 19 56 67Q17 68 18 21M65 99Q43 45 105 49Q100 98 65 99'],
  [
    '#ffd693',
    '#784629',
    'M19 47H30V73H19ZM37 31H48V89H37ZM55 20H66V100H55ZM73 37H84V83H73ZM91 48H102V72H91Z',
  ],
];
async function expectUnframedIcon(parent: Locator) {
  const icon = parent.locator('span:has(> picture)');
  await expect(icon).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(icon).toHaveCSS('box-shadow', 'none');
  await expect(icon).toHaveCSS('border-radius', '0px');
  await expect(icon.locator('img')).toHaveCSS('object-fit', 'contain');
}

async function prepare(page: Page) {
  fixtures.setServers([
    ...demoServers,
    { ...demoServers[0], id: '910000000000000188', name: 'Outside scope', owner: false },
  ]);
  await fixtures.pool.query(
    `update servers set case_role_id='role',admin_channel_id='admin',verification_channel_id='verify' where guild_id = any($1::text[])`,
    [[id.guild, id.foreignGuild]]
  );
  await page.route('https://cdn.discordapp.com/icons/**', async (route) => {
    const index = demoServers.findIndex((item) =>
      route
        .request()
        .url()
        .includes('/' + item.id + '/')
    );
    const art = icons[index];
    if (!art) return route.abort();
    const [background, ink, path] = art;
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="${background}"/><path d="${path}" fill="${ink}"/></svg>`,
    });
  });
}

test('server selection shows ready icons first, filters locally and never prefetches a workspace', async ({
  page,
}, testInfo) => {
  await prepare(page);
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
  const speculative: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/admin/guild/'))
      speculative.push(request.url());
  });
  await page.goto('/admin');
  const entries = page.getByRole('article');
  await expect(entries).toHaveCount(8);
  await expect(entries.first().getByRole('link', { name: /Pine Grove Inbox/ })).toHaveAttribute(
    'href',
    inbox
  );
  await expect(entries.nth(1).getByRole('link', { name: /Harbor Studio Inbox/ })).toHaveAttribute(
    'href',
    `/admin/guild/${id.foreignGuild}/inbox`
  );
  await expect(entries.nth(2).getByRole('link', { name: /Install Drasil/ })).toHaveAttribute(
    'href',
    `/admin/guild/${demoServers[2].id}/onboarding`
  );
  const initials = entries.nth(5).locator('[data-initials]');
  await expect(initials).toHaveAttribute('data-initials', 'SS');
  await expect(initials).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expectUnframedIcon(entries.first());
  await expectUnframedIcon(entries.nth(2));
  await expect(page.getByText('Outside scope')).toHaveCount(0);
  const img = entries.first().locator('img');
  await expect
    .poll(() => img.evaluate((node) => (node as HTMLImageElement).currentSrc))
    .toContain('animated=true');
  await expect
    .poll(() => img.evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  await expect(entries.nth(1).locator('img')).not.toHaveAttribute('src', /animated=true/);
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: testInfo.outputPath('server-home.png'), fullPage: true });
  expect(speculative).toEqual([]);
  const search = page.getByRole('searchbox', { name: 'Find a server' });
  await search.fill('  harbor');
  await expect(entries).toHaveCount(1);
  await search.fill('no match here');
  await expect(page.getByText('No matching servers.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear server search' }).click();
  await expect(search).toBeFocused();
  await expect(entries).toHaveCount(8);
  expect(directoryCalls()).toBe(1);
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await expect
    .poll(() => img.evaluate((node) => (node as HTMLImageElement).currentSrc))
    .not.toContain('animated=true');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath('server-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 320, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('slow scripts leave server controls visibly busy until the first interaction will work', async ({
  page,
}) => {
  await prepare(page);
  let scripts = Promise.resolve();
  await page.route('**/_next/static/**', async (route) => {
    if (route.request().resourceType() === 'script') await scripts;
    await route.continue();
  });

  async function loadSlowly(path: string, control: Locator) {
    let release!: () => void;
    scripts = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await page.goto(path, { waitUntil: 'commit' });
      await expect(control).toBeVisible();
      await expect(control).toBeDisabled();
      await expect(control).toHaveAttribute('aria-busy', 'true');
    } finally {
      release();
    }
    await expect(control).toBeEnabled();
    await expect(control).not.toHaveAttribute('aria-busy', 'true');
  }

  await loadSlowly(inbox, trigger(page));
  expect(directoryCalls()).toBe(0);
  await trigger(page).click();
  await expect(popup(page).getByRole('link', { name: alternate })).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Find a server' });
  await loadSlowly('/admin', search);
  await search.fill('harbor');
  await expect(page.getByRole('article')).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Harbor Studio Inbox' })).toBeVisible();
  expect(directoryCalls()).toBe(1);
});

test('only ready server tiles request banners and a missing image leaves the Inbox link usable', async ({
  page,
}) => {
  await prepare(page);
  const banner = 'a_' + 'a'.repeat(32);
  fixtures.setServers(demoServers.map((server) => ({ ...server, banner })));
  const requested: string[] = [];
  await page.route('https://cdn.discordapp.com/banners/**', async (route) => {
    const url = route.request().url();
    requested.push(url);
    if (!url.includes('/' + id.guild + '/')) return route.fulfill({ status: 404 });
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="288"><rect width="512" height="288" fill="white"/><path d="M0 0L512 288H0Z" fill="black"/></svg>',
    });
  });

  await page.goto('/admin');
  const ready = page.getByRole('link', { name: 'Pine Grove Inbox' });
  const fallback = page.getByRole('link', { name: 'Harbor Studio Inbox' });
  const background = 'img[src*="/banners/"]';
  await expect(ready.locator(background)).toHaveJSProperty('naturalWidth', 512);
  await expect(ready.locator(background)).toHaveAttribute('alt', '');
  await expect(ready.locator(background)).toHaveAttribute('fetchpriority', 'low');
  await expect(ready.locator('picture img')).toHaveAttribute('src', /animated=true/);
  await expect(fallback.locator(background)).toHaveCount(0);
  await expect(fallback.locator('picture img')).toBeVisible();
  await expect(page.locator(background)).toHaveCount(1);
  expect(requested.sort()).toEqual(
    [id.guild, id.foreignGuild]
      .sort()
      .map(
        (guildId) =>
          'https://cdn.discordapp.com/banners/' + guildId + '/' + banner + '.webp?size=512'
      )
  );
  expect(directoryCalls()).toBe(1);

  await page.emulateMedia({ forcedColors: 'active' });
  await expect(ready.locator(background)).toBeHidden();
  await expect(ready).toBeVisible();
  await page.emulateMedia({ forcedColors: 'none' });
  await expect(ready.locator(background)).toBeVisible();

  await fallback.click();
  await expect(page.getByRole('button', { name: 'Harbor Studio, switch server' })).toBeVisible();
  await page.getByRole('button', { name: 'Harbor Studio, switch server' }).click();
  await expect(popup(page).getByRole('link', { name: 'Pine Grove' })).toBeVisible();
  await expect(page.locator(background)).toHaveCount(0);
  expect(requested).toHaveLength(2);
  expect(directoryCalls()).toBe(1);
});

test('an invalid server bookmark returns to server selection without a Discord lookup', async ({
  page,
}) => {
  const server = '/admin/guild/retired-server';
  const paths = [
    'history',
    'setup',
    'operations',
    'inbox',
    `members/${id.member}`,
    `cases/${id.case}/message-cleanup/${id.case}`,
  ];
  for (const path of paths) {
    const response = await page.goto(`${server}/${path}`);
    expect(response?.status()).toBeLessThan(500);
    await expect(page.getByRole('heading', { name: 'Server access required' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Choose a server' })).toHaveAttribute(
      'href',
      '/admin'
    );
    await expect(page.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0);
  }
  const profile = await page.request.get(`/api${server}/members/${id.member}`);
  expect(profile.status()).toBe(403);
  expect(await profile.json()).toEqual({ code: 'access_denied' });
  expect(fixtures.calls).toEqual([]);
});

test('repeat visits reuse navigation but never grant access, and refresh reads Discord again', async ({
  page,
}) => {
  await prepare(page);
  await page.goto('/admin');
  const pine = page.getByRole('link', { name: 'Pine Grove Inbox' });
  await expect(pine).toBeVisible();
  await page.reload();
  await expect(pine).toBeVisible();
  expect(directoryCalls()).toBe(1);
  fixtures.setSelectedAuthority(false, '0');
  await pine.click();
  await expect(page.getByText('Server access required', { exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0);

  fixtures.setServers([demoServers[1]!]);
  await page.goto('/admin');
  await page.getByRole('link', { name: 'Refresh server list' }).click();
  await expect(page.getByRole('link', { name: 'Harbor Studio Inbox' })).toBeVisible();
  await expect(pine).toHaveCount(0);
  expect(directoryCalls()).toBe(2);
  await expect(page).toHaveURL('/admin');
  await page.reload();
  await expect(page.getByRole('link', { name: 'Harbor Studio Inbox' })).toBeVisible();
  await expect(pine).toHaveCount(0);
  expect(directoryCalls()).toBe(2);
});

test('server switcher opens beside a selected review, reuses one lookup and switches to a clean inbox', async ({
  page,
}, testInfo) => {
  await prepare(page);
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
  await page.goto(selected);
  const action = page.getByRole('button', { name: 'Verify member', exact: true });
  await expect(action).toBeVisible();
  const original = page.url();
  expect(directoryCalls()).toBe(0);
  const button = trigger(page);
  await expect(button.locator('img')).toHaveAttribute('src', /animated=true/);
  const release = fixtures.pauseDirectory();
  const panel = popup(page);
  try {
    await expect(button).toBeEnabled();
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(panel.getByRole('status')).toHaveText('Loading servers…');
    await page.keyboard.press('Escape');
    await expect(button).toBeFocused();
    await button.click();
    await expect(panel.getByRole('status')).toBeVisible();
  } finally {
    release();
  }
  const other = panel.getByRole('link', { name: alternate, exact: true });
  await expect(other).toBeVisible();
  await expect(panel.getByText('Outside scope')).toHaveCount(0);
  await expect(panel.getByRole('link', { name: 'All servers' })).toHaveAttribute('href', '/admin');
  const current = panel.getByRole('button', { name: 'Pine Grove' });
  await expect(current).toHaveAttribute('aria-current', 'true');
  await expect(current.locator('img')).toHaveAttribute('src', /animated=true/);
  await expectUnframedIcon(button);
  await expectUnframedIcon(current);
  const box = await button.boundingBox();
  expect((await panel.boundingBox())!.x).toBeGreaterThanOrEqual(box!.x + box!.width);
  await page.screenshot({ path: testInfo.outputPath('server-picker.png'), animations: 'disabled' });
  await current.click();
  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(original);
  await expect(action).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('pine-inbox.png'), animations: 'disabled' });
  const link = page.getByRole('link', { name: /^Open case/i }).first();
  await expect(link).toBeVisible();
  const linkBox = await link.boundingBox();
  await button.click();
  await expect(panel).toBeVisible();
  // Dismissing over the link must not activate the case underneath the popover.
  await page.mouse.click(linkBox!.x + linkBox!.width / 2, linkBox!.y + linkBox!.height / 2);
  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(original);
  await button.focus();
  await page.keyboard.press('Enter');
  const search = panel.getByRole('searchbox');
  await expect(search).toBeFocused();
  await search.fill('Harbor');
  await page.keyboard.press('ArrowDown');
  await expect(other).toBeFocused();
  expect(directoryCalls()).toBe(1);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`/admin/guild/${id.foreignGuild}/inbox`);
  await expect(page.getByRole('button', { name: alternate + ', switch server' })).toBeVisible();
  await expect(action).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('harbor-inbox.png'), animations: 'disabled' });
  expect(directoryCalls()).toBe(1);
});

test('opening the switcher above a long case keeps the entire menu in view', async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto(selected);
  const action = page.getByRole('button', { name: 'Verify member', exact: true });
  await expect(action).toBeVisible();
  const original = page.url();
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(780);

  await trigger(page).click();
  const menu = popup(page);
  await expect(menu.getByRole('searchbox')).toBeFocused();
  await expect(menu.getByRole('link', { name: alternate })).toBeVisible();
  await expect(menu).toBeInViewport({ ratio: 0.99 });

  await page.setViewportSize({ width: 640, height: 360 });
  const close = menu.getByRole('button', { name: 'Close server switcher' });
  await expect(close.getByText('Close', { exact: true })).toBeInViewport();
  await expect(menu.getByRole('link', { name: alternate })).toBeInViewport();
  await close.click();
  await expect(trigger(page)).toBeFocused();
  await expect(page).toHaveURL(original);
  await expect(action).toBeVisible();
});

test('a malformed server list leaves the inbox open and supports retry', async ({ page }) => {
  await prepare(page);
  await page.route(
    '**/api/admin/servers',
    (route) => route.fulfill({ json: [{ id: id.foreignGuild }] }),
    { times: 1 }
  );
  await page.goto(inbox);
  await trigger(page).click();
  await expect(popup(page).getByRole('alert')).toContainText('Couldn’t load servers');
  await popup(page).getByRole('button', { name: 'Try again' }).click();
  await expect(popup(page).getByRole('link', { name: alternate })).toBeVisible();
  await expect(page).toHaveURL(inbox);
});

test('mobile switcher fits in the viewport, keeps the inbox on failure and can retry', async ({
  page,
}, testInfo) => {
  await prepare(page);
  await page.setViewportSize({ width: 320, height: 660 });
  fixtures.setProviderFailure('directory', 503);
  await page.goto(inbox);
  await trigger(page).click();
  const panel = popup(page);
  await expect(panel.getByRole('alert')).toContainText('Couldn’t load servers');
  await expect(page).toHaveURL(inbox);
  fixtures.setProviderFailure('directory');
  await panel.getByRole('button', { name: 'Try again' }).click();
  await expect(panel.getByRole('link', { name: alternate })).toBeVisible();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 760 });
    const b = await panel.boundingBox();
    expect(b!.x).toBeGreaterThanOrEqual(0);
    expect(b!.x + b!.width).toBeLessThanOrEqual(width);
    expect(b!.y + b!.height).toBeLessThanOrEqual(760);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
  }
  await page.screenshot({ path: testInfo.outputPath('server-compact.png') });
  await page.keyboard.press('Escape');
  await expect(trigger(page)).toBeFocused();
  await expect(page).toHaveURL(inbox);
});

test('server images use static fallbacks after CDN failure and the report picker shares the animated source', async ({
  page,
}) => {
  await prepare(page);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/report');
  const img = page.getByRole('article').filter({ hasText: 'Pine Grove' }).locator('img');
  await expect(img).toHaveAttribute('src', /animated=true/);
  await expectUnframedIcon(page.getByRole('article').filter({ hasText: 'Pine Grove' }));
  await page.route('https://cdn.discordapp.com/icons/**', (route) => route.abort());
  await page.goto(inbox);
  await expect(trigger(page).locator('img')).toHaveCount(0);
  const fallback = trigger(page).locator('[data-initials]');
  await expect(fallback).toHaveAttribute('data-initials', 'PG');
  await expect(fallback).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(fallback).toBeVisible();
  expect(await fallback.evaluate((icon) => getComputedStyle(icon, '::before').content)).toBe(
    '"PG"'
  );
});

test('an expired session in the switcher does not redirect or reveal another server', async ({
  page,
}) => {
  await prepare(page);
  await page.goto(selected);
  fixtures.setProviderFailure('directory', 401);
  const response = page.waitForResponse((r) => r.url().endsWith('/api/admin/servers'));
  await trigger(page).click();
  const result = await response;
  expect(result.status()).toBe(401);
  expect(result.headers()['cache-control']).toContain('no-store');
  await expect(popup(page).getByRole('link', { name: 'Sign in with Discord' })).toHaveAttribute(
    'href',
    `/api/auth/discord?returnTo=${encodeURIComponent(inbox)}`
  );
  await expect(page).toHaveURL(selected);
  await expect(popup(page).getByText(alternate)).toHaveCount(0);
});

test('long server names stay readable in the picker without displacing mobile navigation', async ({
  page,
}) => {
  const name = 'Orchard Community ' + 'x'.repeat(80);
  fixtures.setServers([{ ...demoServers[0], name, icon: null }]);
  await page.goto(inbox);
  for (const width of [320, 390, 700, 1024, 1440]) {
    await page.setViewportSize({ width, height: 780 });
    const button = page.getByRole('button', { name: name + ', switch server' });
    await expect(button).toBeVisible();
    expect((await button.boundingBox())!.height).toBeLessThan(68);
    await button.click();
    const panel = popup(page);
    const current = panel.getByRole('button', { name, exact: true });
    await expect(current).toBeVisible();
    expect(await current.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await panel.getByRole('button', { name: 'Close server switcher' }).click();
    await expect(button).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
  }
});
