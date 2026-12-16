import { expect, test, fixtures } from './workspaceTest';
import { fullSource, workspaceIds as id } from './workspaceFixtures';

test('server navigation and old queue URLs adopt the inbox views', async ({ page }) => {
  await page.goto('/admin');
  await page.getByRole('link', { name: 'Inbox', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Moderation inbox' })).toBeVisible();
  for (const [path, kind] of [
    ['cases', 'case'],
    ['reports', 'submitted_report'],
  ]) {
    await page.goto(`/admin/guild/${id.guild}/${path}`);
    await expect(page).toHaveURL(`/admin/guild/${id.guild}/inbox?kind=${kind}`);
    await expect(
      page.getByRole('combobox', { name: 'Inbox kind', includeHidden: true })
    ).toHaveValue(kind);
  }
});

test('embedded cases keep one back control, readable evidence and reachable actions across panel widths', async ({
  page,
}) => {
  await page.goto(`/admin/guild/${id.guild}/inbox?kind=case&selected=case:${id.case}`);
  const detail = page.getByRole('region', { name: 'Selected inbox item' });
  const source = detail.getByText(fullSource, { exact: true }).first();
  await expect(source).toBeVisible();
  await expect(detail.getByText('Saved with case and report', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Back to inbox' })).toHaveCount(1);
  await expect(page.getByRole('link', { name: /Back to inbox/ })).toHaveCount(0);
  for (const width of [780, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const box = await source.boundingBox();
    expect(box?.width, 'reading width at ' + width).toBeGreaterThan(275);
    expect(box?.height, 'source height at ' + width).toBeLessThan(220);
    const jumps = detail.getByRole('navigation', { name: 'Evidence sources' });
    for (const label of ['Checks', 'History']) {
      const text = jumps.getByText(label, { exact: true });
      await expect(text).toBeVisible();
      expect(
        await text.evaluate(
          (element) => element.clientHeight / parseFloat(getComputedStyle(element).lineHeight)
        )
      ).toBeLessThan(1.5);
    }
    await expect(page.getByRole('button', { name: 'Refresh item' })).toBeInViewport();
    await expect(detail.getByRole('button', { name: 'Verify member', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width
    );
  }
  const open = page.getByRole('link', { name: 'Open case', exact: true });
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: /Back to inbox/ })).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Rules for future cases' })).toBeVisible();
});

test('history and member destinations still open the canonical resolved workspace', async ({
  page,
}) => {
  await fixtures.pool.query(
    "update verification_events set status='verified',resolved_at=now() where id=$1",
    [id.case]
  );
  await page.goto(`/admin/guild/${id.guild}/history`);
  await page.getByRole('link', { name: 'Case member', exact: true }).click();
  await expect(page).toHaveURL(`/admin/guild/${id.guild}/cases/${id.case}`);
  await expect(page.getByText('Verified', { exact: true }).first()).toBeVisible();
  await page.getByRole('link', { name: 'Member history', exact: true }).click();
  await expect(page).toHaveURL(`/admin/guild/${id.guild}/members/${id.member}`);
  await expect(page.getByRole('heading', { name: 'Case member', exact: true })).toBeVisible();
});
