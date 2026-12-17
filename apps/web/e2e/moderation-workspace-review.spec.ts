import { submitReportBan } from './submitReportBan';
import { expect, test, fixtures } from './workspaceTest';
import { fullSource, fullStatement, workspaceIds as id } from './workspaceFixtures';

// This journey runs against the application routes. Provider/worker effects belong
// to the controlled test environment; the browser never replaces workspace reads.
test('review report, cancel then confirm dismissal, explicitly continue to a case and return', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(`/admin/guild/${id.guild}/inbox?kind=all&freshness=all&sort=oldest`);
  await expect(page.getByRole('combobox', { name: 'Inbox kind', includeHidden: true })).toHaveValue(
    'all'
  );
  await page.locator(`[data-inbox-item="report:${id.report}"]`).click();
  const selected = page.getByRole('region', { name: 'Selected inbox item' });
  await expect(selected.getByText(fullStatement, { exact: true })).toBeVisible();
  await expect(selected.getByRole('link', { name: /screenshot/i })).toHaveAttribute(
    'href',
    /^https:/
  );
  await selected.getByRole('button', { name: 'Dismiss report', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await selected.getByRole('button', { name: 'Dismiss report', exact: true }).click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Confirm Dismiss report', exact: true }).click();
  await expect(
    selected.getByRole('status').filter({ hasText: /dismissed|closed without/i })
  ).toBeVisible();
  await expect(page).toHaveURL(/selected=/);
  await page.getByRole('button', { name: 'Next item', exact: true }).click();
  await page.getByRole('button', { name: /^Filters/ }).click();
  await page.getByRole('combobox', { name: 'Inbox kind' }).selectOption('case');
  await page.getByRole('region', { name: 'Inbox queue' }).getByRole('link').first().click();
  await page.getByRole('link', { name: 'Open case', exact: true }).click();
  await expect(page).toHaveURL(/cases\/[^?]+\?returnTo=/);
  await page.getByRole('button', { name: 'View conversation' }).first().click();
  await expect(
    page
      .getByRole('region', { name: 'Channel conversation' })
      .getByText(fullSource, { exact: true })
  ).toBeVisible();
  await page.getByRole('button', { name: 'Back to source', exact: true }).click();
  await page.getByRole('button', { name: 'Verify member', exact: true }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Verify member', exact: true })
    .click();
  await expect
    .poll(async () =>
      Number(
        (
          await fixtures.pool.query(
            "select count(*) from moderation_action_requests where server_id=$1 and verification_event_id=$2 and status='queued'",
            [id.guild, id.case]
          )
        ).rows[0].count
      )
    )
    .toBe(1);
  await fixtures.finishCase();
  await expect(page.getByText('Verified', { exact: true }).first()).toBeVisible();
  await page
    .getByRole('link', { name: /Back to inbox/ })
    .first()
    .click();
  await expect(page.getByRole('combobox', { name: 'Inbox kind', includeHidden: true })).toHaveValue(
    'case'
  );
  await expect(page.getByRole('combobox', { name: 'Inbox sort', includeHidden: true })).toHaveValue(
    'oldest'
  );
  await expect(page).not.toHaveURL(/selected=/);
  await expect(page.getByText('No inbox items match these filters.', { exact: true })).toHaveCount(
    1
  );
  await expect(page.getByRole('heading', { name: /^Inbox/ })).toBeFocused();
  expect(errors).toEqual([]);
});

for (const kind of [
  'case',
  'submitted_report',
  'observed_alert',
  'report_attention',
  'support_attention',
  'pending_screening',
]) {
  test(`release matrix: ${kind} is readable through the selected HTTP route`, async ({ page }) => {
    await page.goto(`/admin/guild/${id.guild}/inbox?kind=${kind}&freshness=all`);
    await expect(
      page.getByRole('combobox', { name: 'Inbox kind', includeHidden: true })
    ).toHaveValue(kind);
    await page.getByRole('region', { name: 'Inbox queue' }).getByRole('link').first().click();
    await expect(
      page.getByRole('region', { name: 'Selected inbox item' }).getByRole('heading', { level: 1 })
    ).toBeVisible();
    await expect(page.getByText('Item unavailable.')).toHaveCount(0);
  });
}

test('theme toggle is independent of fallback fonts and keyboard preference persists across routes', async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
  const toggle = page.getByRole('button', { name: 'Toggle light and dark mode', exact: true });
  await expect(toggle).toHaveAttribute('title', 'Switch to light mode');
  await expect(toggle).toHaveCSS('width', '32px');
  await expect(toggle).toHaveCSS('height', '32px');
  await toggle.evaluate((button) => {
    button.style.fontFamily = 'Noto Color Emoji';
  });
  const emojiFont = await toggle.screenshot();
  await toggle.evaluate((button) => {
    button.style.fontFamily = 'DejaVu Sans';
  });
  const textFont = await toggle.screenshot();
  await testInfo.attach('theme-icon-emoji-font', { body: emojiFont, contentType: 'image/png' });
  await testInfo.attach('theme-icon-text-font', { body: textFont, contentType: 'image/png' });
  expect(emojiFont.equals(textFont), 'Theme icon must not change with platform font fallback').toBe(
    true
  );
  await toggle.evaluate((button) => button.style.removeProperty('font-family'));
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.goto(`/admin/guild/${id.guild}/inbox`);
  await page.reload();
  await expect(toggle).toHaveAttribute('title', 'Switch to dark mode');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(await page.evaluate(() => localStorage.getItem('drasil-theme'))).toBe('light');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
  await expect(toggle).toHaveAttribute('title', 'Switch to light mode');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('early reporter reply and breach preserve distinct identities; screening has no decision', async ({
  page,
}) => {
  await page.goto(`/admin/guild/${id.guild}/inbox?selected=queue:${id.reportAttention}`);
  const selected = page.getByRole('region', { name: 'Selected inbox item' });
  await expect(selected.getByText('Target not confirmed', { exact: true })).toBeVisible();
  await expect(selected.getByRole('button', { name: 'Ban member', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Open report', exact: true }).click();
  await expect(page.getByText('Target not confirmed', { exact: true })).toBeVisible();
  await page.goto(`/admin/guild/${id.guild}/inbox?selected=queue:${id.breach}`);
  await expect(selected.getByText('Containment breach', { exact: true })).toBeVisible();
  await expect(selected.getByText(id.member, { exact: true }).first()).not.toBeVisible();
  await selected.getByText('Account details', { exact: true }).first().click();
  await expect(
    selected.locator('header code').filter({ hasText: id.member }).first()
  ).toBeVisible();
  await page.goto(`/admin/guild/${id.guild}/inbox?selected=queue:${id.screening}`);
  await expect(
    selected.getByRole('heading', { name: 'Discord membership screening' })
  ).toBeVisible();
  await expect(selected.getByRole('button')).toHaveCount(0);
});

test('canonical early report retains evidence and acknowledgment after attention disappears', async ({
  page,
}) => {
  const evidence = 'Unconfirmed report evidence stays readable after acknowledging the reply.';
  await fixtures.pool.query(
    "insert into report_intake_evidence(intake_id,kind,content) values($1,'reporter_text',$2)",
    [id.early, evidence]
  );
  await page.goto(`/admin/guild/${id.guild}/inbox?selected=queue:${id.reportAttention}`);
  await page.getByRole('link', { name: 'Open report', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/reports/${id.early}`));
  await expect(page.getByText(evidence, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Acknowledge reply', exact: true }).click();
  await page.getByRole('dialog').getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Confirm Acknowledge reply', exact: true }).click();
  await expect(page.getByText('Acknowledged.', { exact: true })).toBeVisible();
  // Fresh server props must remove eligibility without replacing the report or its action instance.
  await expect(page.getByRole('button', { name: 'Acknowledge reply', exact: true })).toBeDisabled();
  await expect
    .poll(
      async () =>
        (
          await fixtures.pool.query('select id from moderation_queue_items where id=$1', [
            id.reportAttention,
          ])
        ).rowCount
    )
    .toBe(0);
  await expect(
    page.getByText('Reporter follow-up · collecting evidence', { exact: true })
  ).toBeVisible();
  await expect(page.getByText(evidence, { exact: true })).toBeVisible();
  await expect(page.getByText('Acknowledged.', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText(evidence, { exact: true })).toBeVisible();
  await expect(page.getByText('Target not confirmed', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Acknowledge reply', exact: true })).toHaveCount(0);
});

test('direct resolved case and vanished pending rows remain readable after reload', async ({
  page,
}) => {
  await fixtures.pool.query(
    "update verification_events set status='verified',resolved_at=now() where id=$1",
    [id.case]
  );
  await fixtures.pool.query("update report_intakes set status='dismissed' where id=$1", [
    id.report,
  ]);
  await fixtures.pool.query('delete from moderation_queue_items where id=$1', [id.observedQueue]);
  for (const selected of [`case:${id.case}`, `report:${id.report}`, `detection:${id.observed}`]) {
    await page.goto(`/admin/guild/${id.guild}/inbox?selected=${selected}`);
    await page.reload();
    await expect(
      page.getByRole('region', { name: 'Selected inbox item' }).getByRole('heading', { level: 1 })
    ).toBeVisible();
  }
  await page.goto(
    `/admin/guild/${id.guild}/cases/${id.case}?returnTo=/admin/guild/${id.foreignGuild}/inbox`
  );
  await expect(page.getByText('Verified', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('link', { name: /Back to inbox/ })).toHaveAttribute(
    'href',
    `/admin/guild/${id.guild}/inbox`
  );
});

test('concurrent resolution rejects the captured decision and keeps selected evidence', async ({
  page,
}) => {
  await page.goto(`/admin/guild/${id.guild}/inbox?selected=case:${id.case}`);
  await page.getByRole('button', { name: 'Verify member', exact: true }).click();
  await fixtures.pool.query(
    "update verification_events set status='verified',resolved_at=now() where id=$1",
    [id.case]
  );
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Verify member', exact: true })
    .click();
  await expect(page.getByText(/Case action is no longer available/)).toBeVisible();
  await expect(page.getByText(fullSource, { exact: true }).first()).toBeVisible();
  expect(
    Number(
      (
        await fixtures.pool.query(
          'select count(*) from moderation_action_requests where server_id=$1',
          [id.guild]
        )
      ).rows[0].count
    )
  ).toBe(0);
});

for (const foreign of [true, false])
  test(`tracked request from another ${foreign ? 'guild' : 'record'} cannot attach to selected report`, async ({
    page,
  }) => {
    const result = await fixtures.pool.query(
      "insert into moderation_action_requests(server_id,actor_id,actor_surface,action_type,target_user_id,report_intake_id,detection_event_id,idempotency_key,status) values($1,$2,'web','ban_observed_detection',$3,$4,$5,'unrelated-request','failed') returning id",
      [foreign ? id.foreignGuild : id.guild, id.actor, id.member, id.linkedReport, id.detection]
    );
    await page.goto(
      `/admin/guild/${id.guild}/inbox?selected=report:${id.report}&request=${result.rows[0].id}`
    );
    await expect(page).not.toHaveURL(/request=/);
    await expect(page.getByRole('button', { name: 'Ban member', exact: true })).toBeEnabled();
    if (foreign) {
      await page.goto(`/admin/guild/${id.guild}/operations?request=${result.rows[0].id}`);
      await expect(page.locator(`[id="request-${result.rows[0].id}"]`)).toHaveCount(0);
    }
  });

for (const outcome of ['failed', 'unknown'] as const)
  test(`report ban retains exact durable ${outcome} outcome`, async ({ page }) => {
    await page.goto(`/admin/guild/${id.guild}/reports/${id.report}`);
    await page.getByRole('button', { name: 'Ban member', exact: true }).click();
    await page
      .getByRole('dialog')
      .getByLabel('Reason', { exact: true })
      .fill('Reviewed the complete source.');
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);

    await submitReportBan(dialog);

    await fixtures.pool.query(
      "update moderation_action_requests set status='failed',failed_at=now(),updated_at=now(),last_error=$3,result=$4 where server_id=$1 and report_intake_id=$2",
      [
        id.guild,
        id.report,
        outcome === 'failed' ? 'Controlled provider failure' : null,
        outcome === 'unknown'
          ? JSON.stringify({
              observed_ban_result: {
                status: 'ban_outcome_unknown',
                operationId: 'controlled-operation',
              },
            })
          : null,
      ]
    );
    await expect(
      page
        .getByText(outcome === 'failed' ? 'Controlled provider failure' : /Ban outcome unknown/i)
        .first()
    ).toBeVisible();
    await expect(page.getByText('Banned', { exact: true })).toHaveCount(0);
  });
