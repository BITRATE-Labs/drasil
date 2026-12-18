import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';

const inbox = '/iframe.html?id=moderation-workspace-inbox-controller--mixed&viewMode=story';
const story = inbox + '&selected=case%3Acase-stale';

async function expectTouchTarget(control: Locator) {
  await expect(control).toBeVisible();
  const box = await control.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(44);
  expect(box?.height).toBeGreaterThanOrEqual(44);
}

async function fontSize(text: Locator) {
  return text.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
}

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

test('the case view loads every shared token used by the dashboard styles', async ({ page }) => {
  const web = resolve(import.meta.dirname, '..');
  const files = globSync('{app,components}/**/*.css', { cwd: web });
  const tokens = new Set(
    files.flatMap((file) => readFileSync(resolve(web, file), 'utf8').match(/--bl-[\w-]+/g) ?? [])
  );
  expect(tokens.size).toBeGreaterThan(0);

  await page.goto(story);
  await expect(page.getByRole('region', { name: 'Case decisions' })).toBeVisible();
  const missing = await page.evaluate(
    (names) => {
      const root = getComputedStyle(document.documentElement);
      return names.filter((name) => !root.getPropertyValue(name).trim());
    },
    [...tokens]
  );
  expect(missing).toEqual([]);
});

test('the phone case actions keep two rows, visible keyboard focus and readable evidence', async ({
  page,
}) => {
  await page.goto(story);
  const decisions = page.getByRole('region', { name: 'Case decisions' }).getByRole('button');
  await expect(decisions).toHaveCount(4);
  await expect(page.getByRole('region', { name: 'Selected inbox item' })).toBeFocused();
  await page.evaluate(() => document.fonts.ready);
  for (const decision of await decisions.all()) await expectTouchTarget(decision);

  const rows = await decisions.evaluateAll((buttons) =>
    buttons.map((button) => button.getBoundingClientRect().top)
  );
  expect(rows[0]).toBe(rows[1]);
  expect(rows[1]).toBeLessThan(rows[2]);
  expect(rows[2]).toBe(rows[3]);

  await decisions.first().focus();
  await page.keyboard.press('Tab');
  await expect(decisions.nth(1)).toBeFocused();
  await expect(decisions.nth(1)).toHaveCSS('outline-style', 'solid');

  await page.setViewportSize({ width: 320, height: 600 });
  const statement = page.locator('blockquote').first();
  const memberId = page.getByText('user-100', { exact: true }).first();
  const originalSize = await fontSize(statement);
  const originalIdSize = await fontSize(memberId);
  await page.locator('html').evaluate((html) => (html.style.fontSize = '200%'));
  expect(await fontSize(statement)).toBeCloseTo(2 * originalSize);
  expect(await fontSize(memberId)).toBeCloseTo(2 * originalIdSize);
  // The real decisions include icons. At double size, let each label use the row.
  for (const button of await decisions.all()) {
    await expectTouchTarget(button);
    expect((await button.boundingBox())?.width).toBeGreaterThan(200);
  }
  await decisions.nth(1).focus();
  await page.keyboard.press('Enter');
  const confirmation = page.getByRole('dialog');
  await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
  expect(await confirmation.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await confirmation.evaluate((dialog) => dialog.scrollTo(0, dialog.scrollHeight));
  const submit = confirmation.locator('button[type="submit"]');
  await expectTouchTarget(submit);
  await expect(submit).toBeInViewport({ ratio: 1 });
  await confirmation.evaluate((dialog) => dialog.scrollTo(0, 0));
  await expect(confirmation.getByRole('heading', { name: 'Close case' })).toBeInViewport({
    ratio: 1,
  });
  await page.keyboard.press('Escape');
  await expect(decisions.nth(1)).toBeFocused();
  const evidence = page.getByRole('navigation', { name: 'Evidence sources' });
  await evidence.getByRole('link').first().focus();
  const first = evidence.getByRole('link').first();
  await expect(first).toBeInViewport();
  expect(
    await first.evaluate((link) => {
      const { left, top, width, height } = link.getBoundingClientRect();
      return link.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    })
  ).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test('report actions share rows on a phone and stack when their labels grow', async ({ page }) => {
  await page.goto(inbox + '&selected=report%3Areport-1');
  const actions = page.getByRole('region', { name: 'Moderation actions' }).getByRole('button');
  await expect(actions).toHaveCount(4);
  await page.evaluate(() => document.fonts.ready);
  const tops = () =>
    actions.evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top));
  expect(new Set(await tops()).size).toBe(2);

  await page.setViewportSize({ width: 320, height: 844 });
  await page.locator('html').evaluate((html) => (html.style.fontSize = '200%'));
  expect(new Set(await tops()).size).toBe(4);
  const screenshot = page.getByRole('link', { name: /Open screenshot/ });
  await expect(screenshot).toHaveAccessibleName(/Open screenshot nitro-proof\.png in a new tab/);
  await expect(screenshot.getByText('·', { exact: true })).toBeHidden();
  for (const button of await actions.all()) {
    await expectTouchTarget(button);
    expect((await button.boundingBox())?.width).toBeGreaterThan(200);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test('enlarging inbox text scales the member name and summary with the controls', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(inbox);
  const queue = page.getByRole('region', { name: 'Inbox queue' });
  const item = queue.locator('a[data-inbox-item]').filter({ hasText: 'Prize Patrol' });
  const text = [
    item.getByText('Prize Patrol'),
    item.getByText('Latest detection: Content analysis.'),
  ];
  const sizes = await Promise.all(text.map(fontSize));
  await page.locator('html').evaluate((html) => (html.style.fontSize = '200%'));
  for (const [index, label] of text.entries()) {
    expect(await fontSize(label)).toBeCloseTo(2 * sizes[index]);
  }
  expect(await queue.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const search = page.getByRole('searchbox', { name: 'Search inbox' });
  const hint = queue.getByText('Search', { exact: true });
  await expect(hint).toBeVisible();
  await search.fill('Prize');
  await expect(hint).toBeHidden();
  await expect(item).toBeVisible();
  await search.clear();
  await expect(hint).toBeVisible();

  await page.setViewportSize({ width: 1024, height: 1000 });
  const filters = queue.getByRole('button', { name: /Filters/ });
  const filterBox = await filters.boundingBox();
  const searchBox = await search.boundingBox();
  expect(searchBox?.width).toBeGreaterThan(250);
  expect(searchBox!.y).toBeGreaterThanOrEqual(filterBox!.y + filterBox!.height);

  await page.setViewportSize({ width: 1440, height: 1000 });
  const initials = queue.locator('a[data-inbox-item] [data-kind][aria-hidden="true"]');
  await expect(initials.first()).toBeVisible();
  expect(
    await initials.evaluateAll((nodes) =>
      nodes.every((node) => node.scrollHeight <= node.clientHeight + 1)
    )
  ).toBe(true);
});

test('clearing server search by touch returns focus and keeps the current server identifiable', async ({
  page,
}) => {
  await page.route('**/api/admin/servers', (route) => route.fulfill({ json: [] }));
  await page.setViewportSize({ width: 320, height: 844 });
  const start = new Date('2026-06-06T12:00:00Z');
  await page.clock.install({ time: start });
  await page.goto(inbox);
  const item = page.getByRole('region', { name: 'Inbox queue' }).getByRole('link', {
    name: /Prize Patrol/,
  });
  await expect(item).toBeVisible();
  await page.clock.pauseAt(new Date(start.getTime() + 60_000));
  await item.tap();
  await page.locator('html').evaluate((html) => (html.style.fontSize = '200%'));
  const trigger = page.getByRole('button', { name: 'Example server, switch server' });
  const label = trigger.getByText('Example server');
  await expect(label).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  expect(await label.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
  await expectTouchTarget(page.getByRole('button', { name: /toggle light and dark mode/i }));
  await trigger.tap();
  const search = page.getByRole('searchbox', { name: 'Find a server' });
  await search.fill('Ex');
  const clear = page.getByRole('button', { name: 'Clear server search' });
  await expectTouchTarget(search);
  await expectTouchTarget(clear);
  await expectTouchTarget(page.getByRole('button', { name: 'Close server switcher' }));
  await clear.tap();
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  // Let the selected case arrive while the server switcher still owns focus.
  await page.clock.runFor(1000);
  await expect(page.locator('[aria-label="Selected inbox item"]')).toContainText('Prize Patrol');
  await expect(search).toBeFocused();
  await page.clock.resume();
  await page.keyboard.press('Escape');
  await expect(search).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('the restriction chooser keeps enlarged findings and the review action in reach', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 600 });
  await page.goto('/iframe.html?id=operations-restriction-audit--choose&viewMode=story');
  const finding = page.getByText('Keep #rules read-only', { exact: true });
  const main = page.getByRole('main');
  const review = page.getByRole('button', { name: 'Review changes' });
  const originalSize = await fontSize(finding);
  await page.locator('html').evaluate((html) => (html.style.fontSize = '200%'));
  await page.evaluate(() => document.fonts.ready);
  expect(await fontSize(finding)).toBeCloseTo(2 * originalSize);
  expect(await main.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expectTouchTarget(review);
  await expect(review).toBeInViewport({ ratio: 1 });

  const choice = page.getByRole('checkbox', { name: /Keep #rules read-only/ });
  await choice.focus();
  await expect(choice).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  const details = page.getByText('What changes', { exact: true }).first();
  await expect(details).toBeFocused();
  await expect(details).toHaveCSS('outline-style', 'solid');
  await expect(details).toBeInViewport({ ratio: 1 });
});

test.describe('desktop pointer targets', () => {
  test.use({ hasTouch: false, viewport: { width: 1440, height: 1000 } });

  test('copy and theme buttons stay compact while evidence links keep a full row', async ({
    page,
  }) => {
    await page.goto(story);
    const copy = page.getByRole('button', { name: 'Copy member ID', exact: true });
    const theme = page.getByRole('button', { name: 'Toggle light and dark mode' });
    const sources = page.getByRole('navigation', { name: 'Evidence sources' });
    await expect(sources).toBeVisible();
    expect(await page.evaluate(() => matchMedia('(any-pointer: coarse)').matches)).toBe(false);

    for (const control of [copy, theme]) {
      await expect(control).toBeVisible();
      expect(await control.boundingBox()).toMatchObject({ width: 32, height: 32 });
    }
    const links = sources.getByRole('link');
    await expect(links.first()).toBeVisible();
    for (const link of await links.all()) {
      await expect(link).toHaveCSS('min-height', '44px');
      expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
  });
});
