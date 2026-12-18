import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

async function expectAdminPrivacy(page: Page): Promise<void> {
  await expect(
    page.getByRole('heading', { name: 'Admin alert channel privacy', exact: true })
  ).toHaveCount(1);
  const privacy = page.getByRole('group', { name: 'Channel access', exact: true });
  await expect(privacy.getByText('#drasil-admin', { exact: true })).toBeVisible();
  await expect(
    privacy.getByRole('heading', { name: 'Roles with access (1)', exact: true })
  ).toBeVisible();
  await expect(privacy.getByText('@Manual Intake', { exact: true })).toBeVisible();
  await expect(
    privacy.getByRole('heading', { name: 'Direct member access (2)', exact: true })
  ).toBeVisible();
  await expect(privacy.getByText('member-1', { exact: true })).toBeVisible();
  await expect(
    privacy.getByText('Member ending in 7426', { exact: true }).filter({ visible: true })
  ).toHaveCount(1);
  const account = privacy.getByText('920000000000007426', { exact: true });
  await expect(account).toBeHidden();
  const details = privacy.locator('summary').filter({ hasText: 'Discord IDs' });
  await details.click();
  await expect(account).toBeVisible();
  await details.click();
}

test('landing page opens the moderation workspace', async ({ page }) => {
  await page.goto('/');

  await expect(page).toHaveTitle(/Drasil Moderation/);
  await expect(page.getByRole('heading', { name: /review reports and decide/i })).toBeVisible();
  await expect(page.getByRole('link', { name: /open moderation workspace/i })).toHaveAttribute(
    'href',
    '/admin'
  );
  await expect(page.getByRole('link', { name: 'Report a user', exact: true })).toHaveAttribute(
    'href',
    '/report'
  );
});

test('Discord OAuth start builds an authorize redirect', async ({ request }) => {
  const response = await request.get('/api/auth/discord?returnTo=/admin', { maxRedirects: 0 });
  const location = response.headers().location;
  const setCookie = response.headers()['set-cookie'];

  expect(response.status()).toBe(307);
  expect(location).toBeTruthy();
  expect(setCookie).toContain('drasil_discord_oauth_state=');

  const authorizeUrl = new URL(location ?? '');
  const redirectUri = new URL(authorizeUrl.searchParams.get('redirect_uri') ?? '');

  expect(authorizeUrl.origin).toBe('https://discord.com');
  expect(authorizeUrl.pathname).toBe('/oauth2/authorize');
  expect(authorizeUrl.searchParams.get('client_id')).toBe('playwright-discord-client');
  expect(authorizeUrl.searchParams.get('scope')).toBe('identify guilds');
  expect(authorizeUrl.searchParams.get('response_type')).toBe('code');
  expect(authorizeUrl.searchParams.get('state')).toBeTruthy();
  expect(redirectUri.pathname).toBe('/api/auth/discord/callback');
});

test('report portal queues a direct user report for a shared configured guild', async ({
  page,
}) => {
  await page.goto('/report');

  await expect(page.getByRole('heading', { name: /report a member/i })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Fixture Guild' })).toBeVisible();

  await page.getByRole('link', { name: 'Start report' }).click();
  await expect(page.getByRole('heading', { name: 'Fixture Guild' })).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Your open report' })).toBeVisible();
  await page.getByLabel('Close my current report').check();
  await page.getByRole('button', { name: 'Request closure' }).click();
  await expect(page.getByText('Close request queued')).toBeVisible();

  await page.getByRole('button', { name: 'Start guided report' }).click();
  await expect(page.getByText('Private report thread requested')).toBeVisible();

  await page.getByLabel('Discord user ID').fill('123456789012345678');
  await page.getByLabel(/report reason/i).fill('Suspicious direct message and impersonation.');
  await page.getByLabel('Submit this report for moderator review').check();
  await page.getByRole('button', { name: 'Submit report' }).click();

  await expect(page.getByRole('heading', { name: 'Report queued' })).toBeVisible();
  const target = page.getByText('123456789012345678', { exact: true });
  await expect(target).not.toBeVisible();
  await page.getByText('Reported account', { exact: true }).click();
  await expect(target).toBeVisible();
});

test('the web app loads every shared token used by the dashboard styles', async ({ page }) => {
  const web = resolve(import.meta.dirname, '..');
  const files = globSync('{app,components}/**/*.css', { cwd: web });
  const tokens = new Set(
    files.flatMap((file) => readFileSync(resolve(web, file), 'utf8').match(/--bl-[\w-]+/g) ?? [])
  );
  expect(tokens.size).toBeGreaterThan(0);

  await page.goto('/admin/guild/guild-1/onboarding');
  await expect(page.getByRole('heading', { name: /review and finish/i })).toBeVisible();
  const missing = await page.evaluate(
    (names) => {
      const root = getComputedStyle(document.documentElement);
      return names.filter((name) => !root.getPropertyValue(name).trim());
    },
    [...tokens]
  );
  expect(missing).toEqual([]);
});

test('theme toggle persists a selected mode', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');

  await page.getByRole('button', { name: /toggle light and dark mode/i }).click();
  await expect
    .poll(async () => page.evaluate(() => document.documentElement.dataset.theme))
    .toBe('dark');

  await page.reload();
  await expect
    .poll(async () => page.evaluate(() => document.documentElement.dataset.theme))
    .toBe('dark');

  await page.getByRole('button', { name: /toggle light and dark mode/i }).click();
  await expect
    .poll(async () => page.evaluate(() => document.documentElement.dataset.theme))
    .toBe('light');
});

test('guided onboarding shows readiness and keeps apply actions administrator-only', async ({
  page,
}) => {
  await page.goto('/admin/guild/guild-1/onboarding');
  await expect(page.getByRole('heading', { name: /review and finish/i })).toBeVisible();
  await expect(page.getByText('Drasil passed all core setup checks.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open Inbox', exact: true })).toHaveAttribute(
    'href',
    '/admin/guild/guild-1/inbox'
  );
  await expect(page.getByRole('link', { name: 'Open full settings', exact: true })).toHaveAttribute(
    'href',
    '/admin/guild/guild-1/setup'
  );
  await expect(page.getByText('Review these warnings')).toBeVisible();
  await expectAdminPrivacy(page);
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByText('Review these warnings')).toHaveCount(0);

  await page.goto('/admin/guild/guild-2/onboarding');
  await expect(page.getByRole('heading', { name: /set up drasil for quiet guild/i })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Admin alert channel').selectOption('admin-channel-1');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('New role name').fill('');
  await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
  await page.getByLabel('New role name').fill('Drasil Case');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText(/^Permission sync: @everyone loses channel access/)).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Report instructions channel').selectOption('report-channel-1');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Review these warnings')).toBeVisible();
  await expectAdminPrivacy(page);
  await expect(page.getByText('#report-scam is not visible to @everyone.')).toBeVisible();
  await expect(page.getByText('Administrator required')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply and verify setup' })).toHaveCount(0);
});

test('guild setup exposes moderation, report, role gate, and review policy controls', async ({
  page,
}) => {
  await page.goto('/admin/guild/guild-1/setup');
  await expectAdminPrivacy(page);
  for (const group of [
    'Channels and roles',
    'Detection and response',
    'Member access',
    'Case review and reminders',
    'Verification',
    'Message cleanup',
  ]) {
    await page.locator('summary').getByText(group, { exact: true }).click();
  }

  await expect(page.getByLabel('Security check method')).toHaveValue('none');
  await expect(page.getByLabel('Security check issuance')).toHaveCount(0);
  await page.getByLabel('Security check method').selectOption('discord_image');
  await expect(page.getByLabel('Security check issuance')).toHaveValue('manual');
  await page.getByLabel('Security check issuance').selectOption('suspicious_join');
  await page.getByLabel('Security check method').selectOption('turnstile');
  await expect(page.getByLabel('Security check issuance')).toHaveValue('suspicious_join');
  await expect(page.getByLabel('Challenge lifetime hours')).toHaveValue('24');
  await page.getByLabel('Security check method').selectOption('none');
  await expect(page.getByLabel('Security check issuance')).toHaveCount(0);
  await page.getByLabel('Security check method').selectOption('discord_image');
  await expect(page.getByLabel('Security check issuance')).toHaveValue('manual');
  await page.getByLabel('Security check method').selectOption('none');
  await expect(page.getByRole('heading', { name: /fixture guild/i })).toBeVisible();
  await expect(page.getByLabel('Message burst threshold')).toHaveValue('5');
  await expect(page.getByLabel('Message burst seconds')).toHaveValue('10');
  await expect(page.getByLabel('Heuristic watch terms')).toHaveValue(/example watch term/);
  await expect(page.getByLabel('Observed alert threshold')).toHaveValue('70');
  await expect(page.getByLabel('Observed alert window minutes')).toHaveValue('60');
  await expect(page.getByLabel('Live queue channel')).toHaveValue('queue-channel-1');
  await expect(page.getByRole('button', { name: 'Queue core setup repair' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Queue report button repair' })).toBeVisible();
  const expectedReportChannel = page.locator('input[name="reportInstructionsExpectedChannelId"]');
  await expect(expectedReportChannel).toHaveValue('report-channel-1');
  await page.getByLabel('Report instructions channel').selectOption('admin-channel-1');
  await expect(expectedReportChannel).toHaveValue('report-channel-1');
  await page.getByLabel('Report instructions channel').selectOption('report-channel-1');
  await expect(
    page.getByRole('button', { name: 'Repost report button', exact: true })
  ).toBeVisible();
  await expect(page.getByLabel('Auto-kick threshold')).toHaveValue('95');
  await expect(page.getByLabel('Exempt moderators from automatic detection')).toBeChecked();
  await expect(page.getByLabel('Enable moderator ban actions')).toBeChecked();
  await expect(page.getByLabel('Report analysis authority')).toBeVisible();
  await expect(page.getByLabel('Confirmed report intake')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Role Gate' })).toBeVisible();
  await expect(page.getByLabel('Honeypot response')).toHaveValue('restrict');
  await expect(page.getByRole('heading', { name: 'Role Quarantine' })).toBeVisible();
  await expect(page.getByLabel('Quarantine mode')).toHaveValue('off');
  await expect(page.getByRole('heading', { name: 'Manual Intake' })).toBeVisible();
  await expect(page.getByLabel('Enable manual intake')).toBeChecked();
  await expect(page.getByLabel('Manual intake trigger role')).toHaveValue('manual-intake-role');
  await expect(page.getByLabel('Grace period seconds')).toHaveValue('30');
  await expect(page.getByRole('heading', { name: 'Restriction settings' })).toBeVisible();
  await expect(page.getByLabel('Read-only exception channels')).toHaveValues(['rules-channel-1']);
  await expect(page.getByLabel('Allowed lockdown categories')).toHaveCount(0);
  await expect(page.getByText(/Existing category-derived exceptions are preserved:/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Review restriction setup' })).toHaveAttribute(
    'href',
    '/admin/guild/guild-1/operations/restrictions'
  );
  await expect(
    page.getByRole('heading', { name: 'Verification Prompt And Context' })
  ).toBeVisible();
  await expect(page.getByLabel('Expected topics')).toHaveValue(/reports/);
  await expect(page.getByRole('heading', { name: 'Verification Reply Analysis' })).toBeVisible();
  await page.getByRole('button', { name: 'Queue core setup repair' }).click();
  await expect(page.getByRole('heading', { name: /fixture guild/i })).toBeVisible();
  await page.getByRole('button', { name: 'Queue report button repair' }).click();
  await expect(page.getByRole('heading', { name: /fixture guild/i })).toBeVisible();
  await page.getByRole('button', { name: 'Repost report button', exact: true }).click();
  await expect(page.getByRole('heading', { name: /fixture guild/i })).toBeVisible();
});

test('operations queues moderation queue maintenance through the shared action path', async ({
  page,
}) => {
  await page.goto('/admin/guild/guild-1/operations');

  await expect(page.getByRole('heading', { name: 'Operations', exact: true })).toBeVisible();
  await expect(page.getByText('#moderation-queue')).toBeVisible();
  const runtime = page.getByRole('heading', { name: 'Deployment Runtime' });
  await expect(runtime).not.toBeVisible();
  await page.getByText('Deployment and recovery guides', { exact: true }).click();
  await expect(runtime).toBeVisible();
  await expect(page.getByText('.github/workflows/deploy-prod.yml')).toBeVisible();
  await expect(page.getByText('docs/deploy/aws.md')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Integrity Snapshot' })).toBeVisible();
  await expect(page.getByText('Notification Pointer Missing')).toBeVisible();
  await expect(page.getByText('Queue Case Mirror Not Pending')).toBeVisible();
  const recentRequests = page.getByLabel('Recent web requests');
  await expect(recentRequests.getByText('Sync Queue')).toBeVisible();
  await expect(recentRequests.getByText('Refresh Notification')).toBeVisible();
  await expect(recentRequests.getByText('Dry run found 4 closable')).toBeVisible();
  await expect(recentRequests.getByText('Audit found 0 errors')).toBeVisible();
  await expect(recentRequests.getByText('Dry run Manual Intake')).toBeVisible();

  await page.getByRole('button', { name: 'Sync Queue' }).click();
  await expect(page.getByRole('heading', { name: 'Operations', exact: true })).toBeVisible();

  const clearQueueAction = page.locator('details.destructive-action').filter({
    hasText: 'Clear Queue',
  });
  await clearQueueAction.getByText('Clear Queue', { exact: true }).click();
  await clearQueueAction.getByLabel('Confirm Clear Queue').check();
  await clearQueueAction.getByRole('button', { name: 'Queue Clear Queue' }).click();
  await expect(page.getByRole('heading', { name: 'Operations', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Dry Run Thread Sweep' }).click();
  await expect(page.getByRole('heading', { name: 'Operations', exact: true })).toBeVisible();

  const closeThreadsAction = page.locator('details.destructive-action').filter({
    hasText: 'Close Threads',
  });
  await closeThreadsAction.getByText('Close Threads', { exact: true }).click();
  await closeThreadsAction.getByLabel('Confirm Close Resolved Threads').check();
  await closeThreadsAction.getByRole('button', { name: 'Queue Close Threads' }).click();
  await expect(page.getByRole('heading', { name: 'Operations', exact: true })).toBeVisible();

  await expect(page.getByRole('link', { name: 'Review restriction setup' })).toHaveAttribute(
    'href',
    '/admin/guild/guild-1/operations/restrictions'
  );
  await expect(page.getByRole('button', { name: 'Audit Lockdown' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Queue Apply Lockdown' })).toHaveCount(0);
  await expect(page.getByLabel('Unsync Allowed Channels')).toHaveCount(0);

  await page.getByRole('button', { name: 'Dry Run Role Intake' }).click();
  await expect(page.getByRole('heading', { name: 'Operations', exact: true })).toBeVisible();

  const executeRoleIntakeAction = page.locator('details.destructive-action').filter({
    hasText: 'Execute Role Intake',
  });
  await executeRoleIntakeAction.getByText('Execute Role Intake', { exact: true }).click();
  await executeRoleIntakeAction.getByLabel('Confirm Execute Role Intake').check();
  await executeRoleIntakeAction.getByRole('button', { name: 'Queue Execute Role Intake' }).click();
  await expect(page.getByRole('heading', { name: 'Operations', exact: true })).toBeVisible();
});

test('member history queues observed alert undo through the shared action path', async ({
  page,
}) => {
  await page.goto('/admin/guild/guild-1/members/user-500');

  await expect(page.getByRole('heading', { name: 'Observed User' })).toBeVisible();
  await expect(page.getByText('Accounting: Ignored')).toBeVisible();
  await expect(page.getByText('Observed action: False Positive')).toBeVisible();

  const openCaseAction = page.locator('details.inline-action').filter({
    has: page.locator('summary', { hasText: /^Open Case$/ }),
  });
  await openCaseAction.getByText('Open Case', { exact: true }).click();
  await openCaseAction.getByLabel('Open Case reason').fill('Manual profile review.');
  await openCaseAction.getByLabel('Confirm Open Case').check();
  await openCaseAction.getByRole('button', { name: 'Queue Open Case' }).click();
  await expect(page.getByRole('heading', { name: 'Observed User' })).toBeVisible();

  const sourceOpenCaseAction = page.locator('details.inline-action').filter({
    has: page.locator('summary', { hasText: /^Open Case from Source$/ }),
  });
  await sourceOpenCaseAction.getByText('Open Case from Source', { exact: true }).click();
  await sourceOpenCaseAction
    .getByLabel('Open Case from Source reason for det-observed-1')
    .fill('Escalated from source message.');
  await sourceOpenCaseAction.getByLabel('Confirm Open Case from Source').check();
  await sourceOpenCaseAction.getByRole('button', { name: 'Queue Open Case from Source' }).click();
  await expect(page.getByRole('heading', { name: 'Observed User' })).toBeVisible();

  const flagAction = page.locator('details.inline-action').filter({ hasText: 'Flag User' });
  await flagAction.getByText('Flag User', { exact: true }).click();
  await flagAction.getByLabel('Flag User reason').fill('Escalated from web history.');
  await flagAction.getByLabel('Confirm Flag User').check();
  await flagAction.getByRole('button', { name: 'Queue Flag User' }).click();
  await expect(page.getByRole('heading', { name: 'Observed User' })).toBeVisible();

  await page.getByRole('button', { name: 'Undo Observed Action' }).click();
  await expect(page.getByRole('heading', { name: 'Observed User' })).toBeVisible();
});

test('member history queues detection accounting actions through the shared action path', async ({
  page,
}) => {
  await page.goto('/admin/guild/guild-1/members/user-300');

  await expect(page.getByRole('heading', { name: 'Banned User' })).toBeVisible();
  const ignoreAction = page
    .locator('details.inline-action')
    .filter({ hasText: 'Ignore Detection' });
  await ignoreAction.getByText('Ignore Detection', { exact: true }).click();
  await ignoreAction.getByLabel('Ignore Detection reason').fill('Reviewed in web history.');
  await ignoreAction.getByLabel('Confirm Ignore Detection').check();
  await ignoreAction.getByRole('button', { name: 'Queue Ignore Detection' }).click();

  await expect(page.getByRole('heading', { name: 'Banned User' })).toBeVisible();
});
