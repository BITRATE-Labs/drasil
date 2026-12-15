import { expect, test } from '@playwright/test';

test('welcome source selectors search, preserve selected IDs, and show bot avatars', async ({
  page,
}) => {
  await page.goto('/iframe.html?id=setup-welcome-cleanup--unconfigured&viewMode=story');
  await expect(
    page.getByRole('checkbox', { name: 'Delete welcome messages after bans' })
  ).toBeChecked();
  await page.locator('summary').filter({ hasText: 'Choose welcome bot' }).click();
  await page.getByRole('searchbox', { name: 'Search welcome bot' }).fill('helper');
  const bot = page.getByRole('button', { name: 'Community Helper @helper' });
  await expect(bot.locator('img')).toHaveAttribute('src', /avatars\/1.png/);
  await expect(page.getByRole('button', { name: 'Welcome Bot @welcome' })).toHaveCount(0);
  await bot.click();
  await expect(page.locator('input[name="welcomeCleanupBotId"]')).toHaveValue('123456789012345679');
  await page.locator('summary').filter({ hasText: 'Choose welcome channel' }).click();
  await page.getByRole('searchbox', { name: 'Search welcome channel' }).fill('intro');
  await page.getByRole('button', { name: '#introductions', exact: true }).click();
  await expect(page.locator('input[name="welcomeCleanupChannelId"]')).toHaveValue(
    '234567890123456780'
  );
  await page.getByRole('checkbox').uncheck();
  await expect(page.locator('input[name="welcomeCleanupBotId"]')).toHaveValue('123456789012345679');
  await expect(page.locator('input[name="welcomeCleanupChannelId"]')).toHaveValue(
    '234567890123456780'
  );
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'storybook-test-results/welcome-cleanup-mobile.png' });
});

test('unavailable bot lists preserve saved configuration', async ({ page }) => {
  await page.goto('/iframe.html?id=setup-welcome-cleanup--unavailable&viewMode=story');
  await expect(page.getByRole('status')).toContainText('saved selection is preserved');
  await expect(page.locator('input[name="welcomeCleanupBotId"]')).toHaveValue('123456789012345678');
});

test('bot typeahead finds bots outside the initial known-role list', async ({ page }) => {
  await page.goto('/iframe.html?id=setup-welcome-cleanup--bot-search&viewMode=story');
  await page.locator('summary').filter({ hasText: 'Choose welcome bot' }).click();
  await page.getByRole('searchbox', { name: 'Search welcome bot' }).fill('other');
  await page.getByRole('button', { name: 'Other Bot @other' }).click();
  await expect(page.locator('summary').filter({ hasText: 'Other Bot' })).toBeVisible();
  await expect(page.locator('input[name="welcomeCleanupBotId"]')).toHaveValue('123456789012345670');
});

test('loads bot choices on opening and retains the list after a name search', async ({ page }) => {
  await page.goto('/iframe.html?id=setup-welcome-cleanup--bot-search&viewMode=story');
  await expect(page.locator('button').filter({ hasText: 'Known Bot' })).toHaveCount(0);
  await page.locator('summary').filter({ hasText: 'Choose welcome bot' }).click();
  await expect(page.getByRole('button', { name: 'Known Bot @known' })).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search welcome bot' }).fill('other');
  await expect(page.getByRole('button', { name: 'Other Bot @other' })).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search welcome bot' }).fill('');
  await expect(page.getByRole('button', { name: 'Known Bot @known' })).toBeVisible();
});
test('welcome bot picker distinguishes a pending list, a failed search and an empty result', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2026-01-01T12:00:00Z') });
  await page.goto('/iframe.html?id=setup-welcome-cleanup--delayed-search&viewMode=story');
  const picker = page.locator('summary').filter({ hasText: 'Saved Bot' });
  await expect(picker).toBeVisible();
  await page.clock.pauseAt(new Date('2026-01-01T12:01:00Z'));
  await picker.click();
  const results = page.getByRole('group', { name: 'Welcome bot options' });
  const empty = page.getByText('No matching welcome bot found.');
  await expect(results).toHaveAttribute('aria-busy', 'true');
  await expect(page.getByText('Loading welcome bots…')).toBeVisible();
  await expect(empty).toHaveCount(0);
  await page.clock.runFor(2100);
  await expect(page.getByRole('button', { name: 'Known Bot' })).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Search welcome bot' });
  await search.fill('failure');
  await expect(page.getByText('Searching for bots…')).toBeVisible();
  await expect(empty).toHaveCount(0);
  await page.clock.runFor(2400);
  await expect(page.getByText(/Couldn’t load bots/)).toBeVisible();
  await expect(empty).toHaveCount(0);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Searching for bots…')).toBeVisible();
  await page.clock.runFor(400);
  await search.fill('none');
  await page.clock.runFor(2100);
  await expect(page.getByText(/Couldn’t load bots/)).toHaveCount(0);
  await expect(empty).toHaveCount(0);
  await page.clock.runFor(400);
  await expect(empty).toBeVisible();
  await expect(results).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('input[name="welcomeCleanupBotId"]')).toHaveValue('123456789012345678');
  await search.fill('');
  await expect(page.getByRole('button', { name: 'Known Bot' })).toBeVisible();
});
