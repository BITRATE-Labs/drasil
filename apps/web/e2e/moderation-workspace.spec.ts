import axe from 'axe-core';
import { expect, test, fixtures } from './workspaceTest';
import { fullSource, workspaceIds as id } from './workspaceFixtures';

for (const surface of ['inbox', 'canonical'] as const)
  test(`${surface} confirmation explains all pending cases and shared server context`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: surface === 'inbox' ? 320 : 1440, height: 1000 });
    await fixtures.pool.query(
      "insert into verification_events(id,server_id,user_id,status) values('91000000-0000-4000-8000-000000000021',$1,$2,'pending')",
      [id.guild, id.member]
    );
    const destination = surface === 'inbox' ? `inbox?selected=case:${id.case}` : `cases/${id.case}`;
    await page.goto(`/admin/guild/${id.guild}/${destination}`);
    for (const label of ['Verify member', 'Close case']) {
      await page.getByRole('button', { name: label, exact: true }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('checkbox')).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: label, exact: true })).toHaveAttribute(
        'name',
        'confirmAction'
      );
      await expect(dialog).toContainText('Case member');
      await expect(dialog).toContainText('Moderation test server');
      for (const value of [id.guild, id.member, id.case]) {
        await expect(dialog.getByText(value, { exact: true })).toBeHidden();
      }
      await dialog.getByText('Account details', { exact: true }).click();
      await expect(dialog).toContainText(`Server ID ${id.guild}`);
      await expect(dialog).toContainText('all open cases for this member on this server');
      await expect(dialog).toContainText('try to restore eligible roles');
      if (label === 'Close case')
        await expect(dialog).toContainText('Account recovery restrictions stay in place');
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    }
    await fixtures.pool.query(
      "update verification_events set case_kind='compromised_account' where id=$1",
      [id.case]
    );
    await page.reload();
    await page.getByRole('button', { name: 'Verify and release', exact: true }).first().click();
    await expect(page.getByRole('dialog').getByRole('checkbox')).not.toBeChecked();
    await expect(page.getByRole('dialog')).toContainText('Confirm account recovery');
    await expect(page.getByRole('dialog')).toContainText(
      'all open cases for this member on this server'
    );
    await expect(page.getByRole('dialog')).toContainText(`Server ID ${id.guild}`);
    await page.screenshot({ path: testInfo.outputPath('confirmation.png'), fullPage: true });
  });

for (const [label, actionType, reason] of [
  ['Ban member', 'ban_case_user', 'Repeated links\nafter a warning'],
  ['Kick member', 'kick_case_user', null],
] as const)
  test(`the final ${label} press queues one case request with the server's reason policy`, async ({
    page,
  }) => {
    const path = reason ? `inbox?selected=case:${id.case}` : `cases/${id.case}`;
    await page.goto(`/admin/guild/${id.guild}/${path}`);
    const trigger = page
      .getByRole('region', { name: 'Case decisions' })
      .getByRole('button', { name: label, exact: true });
    const dialog = page.getByRole('dialog', { name: label, exact: true });
    const submit = dialog.getByRole('button', { name: label, exact: true });
    const editor = dialog.getByLabel('Reason', { exact: true });
    const requests = async () =>
      (
        await fixtures.pool.query(
          `select action_type, target_user_id, status, metadata->>'reason' as reason,
                metadata->'expected_case_revision' as revision, actor_id
         from moderation_action_requests where server_id=$1 and verification_event_id=$2`,
          [id.guild, id.case]
        )
      ).rows;

    await trigger.press('Enter');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    await expect(dialog).toContainText('Case member');
    await expect(dialog).toContainText('Moderation test server');
    const details = dialog.getByText('Account details', { exact: true });
    const memberId = dialog.getByText(id.member, { exact: true });
    await expect(memberId).toBeHidden();
    await details.press('Enter');
    await expect(memberId).toBeVisible();
    await expect(dialog).toContainText(`Member ID ${id.member}`);
    await expect(dialog).toContainText(`Server ID ${id.guild}`);
    await expect(dialog).toContainText(`Case ID ${id.case}`);
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(memberId).toBeHidden();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(trigger).toBeFocused();
    expect(await requests()).toEqual([]);

    await trigger.click();
    if (reason) {
      await submit.click();
      await expect(editor).toBeFocused();
      await editor.fill('Repeated links');
      await editor.press('End');
      await editor.press('Enter');
      await editor.pressSequentially('after a warning');
      await expect(editor).toHaveValue(reason);
      expect(await requests()).toEqual([]);
      await submit.press('Enter');
    } else {
      await expect(editor).toHaveValue('');
      await submit.click();
    }
    await expect(dialog).toHaveCount(0);
    const receipt = page
      .getByRole('status')
      .filter({ hasText: label === 'Ban member' ? 'Ban queued' : 'Kick queued' });
    await expect(receipt).toBeVisible();
    await expect(receipt.locator('details')).not.toHaveAttribute('open', '');
    await expect(trigger).toBeHidden();
    const decisions = page.getByRole('region', { name: 'Case decisions' });
    const otherAction = decisions.getByRole('button', {
      name: label === 'Ban member' ? 'Kick member' : 'Ban member',
    });
    await expect(otherAction).toBeVisible();
    await expect(otherAction).toBeDisabled();
    expect(await requests()).toEqual([
      {
        action_type: actionType,
        target_user_id: id.member,
        actor_id: id.actor,
        revision: 0,
        status: 'queued',
        // Native form transport can encode the textarea's single line break as CRLF.
        reason:
          reason === null ? null : expect.stringMatching(/^Repeated links\r?\nafter a warning$/),
      },
    ]);
  });

test('observed alert actions identify the queued member and use the current reason policy', async ({
  page,
}) => {
  await fixtures.pool.query(
    `update servers set settings=settings || '{"observed_action_kick_enabled":true}'::jsonb where guild_id=$1`,
    [id.guild]
  );
  await page.goto(`/admin/guild/${id.guild}/inbox?selected=detection:${id.observed}`);
  const selected = page.getByRole('region', { name: 'Selected inbox item' });
  await expect(selected.getByRole('heading', { name: 'Case member', exact: true })).toBeVisible();
  const header = selected.locator('article > header').first();
  await expect(header.getByText(id.member, { exact: true })).toBeHidden();
  await header.getByText('Account details').click();
  await expect(header.getByText(id.member, { exact: true })).toBeVisible();
  for (const [label, reason] of [
    ['Ban member', 'required'],
    ['Kick member', 'optional'],
  ]) {
    await page.getByRole('button', { name: label, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: label, exact: true });
    await expect(dialog).toContainText('Case member');
    await expect(dialog).toContainText(`Member ID ${id.member}`);
    await expect(dialog).toContainText(`Alert ID ${id.observed}`);
    await expect(dialog).toContainText(`Reason (${reason})`);
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
  }
});

test('recovery and breach links select actual attention records with labelled source dates', async ({
  page,
}) => {
  await fixtures.pool.query(
    "update verification_events set case_kind='compromised_account' where id=$1",
    [id.case]
  );
  await fixtures.pool.query(
    "update moderation_queue_items set metadata=$2,updated_at='2026-10-25T12:00:00Z' where id=any($1::uuid[])",
    [
      [id.support, id.breach],
      {
        latest_message_at: '2026-10-01T12:00:00Z',
        latest_message_url: `https://discord.com/channels/${id.guild}/${id.channel}/${id.message}`,
      },
    ]
  );
  for (const [queueId, label] of [
    [id.support, 'Recovery reply'],
    [id.breach, 'Containment breach'],
  ]) {
    await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
    const recovery = page.getByRole('region', { name: 'Account containment and recovery' });
    await recovery.locator(`a[href*="selected=queue%3A${queueId}"]`).click();
    await expect(page).toHaveURL(new RegExp(`selected=queue%3A${queueId}`));
    await expect(page.getByRole('region', { name: 'Selected inbox item' })).toContainText(
      new RegExp(label, 'i')
    );
    const row = page.locator(`[data-inbox-item="queue:${queueId}"]`);
    await expect(row).toContainText(label);
    await expect(row).toContainText(queueId === id.breach ? 'Posted' : 'Reply sent');
    await expect(row.locator('time').first()).toHaveAttribute(
      'datetime',
      '2026-10-01T12:00:00.000Z'
    );
    await expect(row).toContainText('Queue updated');
    if (queueId === id.breach) {
      await expect(row).toContainText(id.channel);
      await expect(row).not.toContainText('Recovery thread');
      await expect(row.locator('[data-severity="danger"]')).toBeVisible();
    }
  }
});

for (const surface of ['inbox', 'canonical'] as const)
  test(`${surface} keeps unknown and reviewed ban receipts inspectable with exact identity`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: surface === 'inbox' ? 320 : 1440, height: 1000 });
    const result = await fixtures.pool.query(
      "insert into moderation_action_requests(server_id,actor_id,actor_surface,action_type,target_user_id,report_intake_id,detection_event_id,idempotency_key,status,result,requested_at,failed_at,updated_at) values($1,$2,'web','ban_observed_detection',$3,$4,$5,'review-ban','failed',$6,'2026-10-24T12:00:00Z','2026-10-25T12:00:00Z','2026-10-25T12:00:00Z') returning id",
      [
        id.guild,
        id.actor,
        id.member,
        id.report,
        id.reportDetection,
        { observed_ban_result: { status: 'ban_outcome_unknown', operationId: 'review-operation' } },
      ]
    );
    const requestId = result.rows[0].id as string;
    await page.goto(
      `/admin/guild/${id.guild}/${surface === 'inbox' ? `inbox?selected=report:${id.report}` : `reports/${id.report}`}`
    );
    const receipt = page.getByRole('status').filter({ hasText: 'Ban outcome unknown' });
    await receipt.getByText('Request details').click();
    await expect(receipt).toContainText('Operation review-operation');
    await expect(receipt).toContainText(`/review-report-ban operation:review-operation`);
    await expect(
      receipt.getByRole('link', { name: `Member ending in ${id.actor.slice(-4)}` })
    ).toHaveAttribute('href', `/admin/guild/${id.guild}/members/${id.actor}`);
    await expect(receipt.locator('time').first()).toHaveAttribute(
      'datetime',
      '2026-10-24T12:00:00.000Z'
    );
    await expect(receipt.getByRole('link', { name: `Request ${requestId}` })).toHaveAttribute(
      'href',
      `/admin/guild/${id.guild}/operations?request=${requestId}#request-${requestId}`
    );
    await expect(page.getByRole('button', { name: 'Ban member', exact: true })).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath('unknown-receipt.png'), fullPage: true });
    await fixtures.pool.query(
      'update moderation_action_requests set result=$2,updated_at=now() where id=$1',
      [
        requestId,
        {
          observed_ban_result: {
            status: 'ban_reviewed_no_current_ban',
            operationId: 'review-operation',
          },
        },
      ]
    );
    await page.reload();
    const reviewed = page.getByRole('status').filter({ hasText: 'Reviewed: no current ban' });
    await expect(reviewed).toContainText('historical outcome remains uncertain');
    await expect(reviewed).toContainText(`Request ${requestId}`);
    await expect(reviewed).toContainText('Matching claims released.');
    await page.screenshot({ path: testInfo.outputPath('reviewed-receipt.png'), fullPage: true });
    await fixtures.pool.query(
      "insert into moderation_action_requests(server_id,actor_id,actor_surface,action_type,target_user_id,verification_event_id,idempotency_key,status) select $1,$2,'web','refresh_case_notification',$3,$4,'newer-'||n,'completed' from generate_series(1,26) n",
      [id.guild, id.actor, id.member, id.case]
    );
    await reviewed.getByText('Request details').click();
    await reviewed.getByRole('link', { name: `Request ${requestId}` }).click();
    await expect(page.locator(`[id="request-${requestId}"]`)).toBeVisible();
  });

test('completed generic maintenance stays historical after reload', async ({ page }) => {
  const result = await fixtures.pool.query(
    "insert into moderation_action_requests(server_id,actor_id,actor_surface,action_type,target_user_id,verification_event_id,idempotency_key,status,completed_at,result) values($1,$2,'web','refresh_case_notification',$3,$4,'maintenance-completed','completed','2026-10-24T12:00:00Z',$5) returning id",
    [id.guild, id.actor, id.member, id.case, { action_type: 'refresh_case_notification' }]
  );
  await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
  await page.reload();
  const advanced = page.getByRole('button', { name: 'Advanced Alert updated', exact: true });
  await expect(advanced).toHaveAttribute('aria-expanded', 'false');
  await expect(advanced.getByText('Alert updated')).toBeVisible();
  await advanced.click();
  const trigger = page.getByRole('button', { name: 'Update Discord alert', exact: true });
  await expect(trigger).toBeDisabled();
  const receipt = page
    .getByRole('status')
    .filter({ hasText: 'Discord alert updated for this case.' });
  await expect(receipt.getByText('Discord alert updated for this case.')).toBeVisible();
  await expect(receipt.getByText(/Once per case from the dashboard/)).toBeVisible();
  await expect(receipt.locator('time:visible')).toHaveAttribute(
    'datetime',
    '2026-10-24T12:00:00.000Z'
  );
  await expect(receipt.locator('details')).not.toHaveAttribute('open', '');
  await receipt.getByText('Request details').click();
  await expect(receipt).toContainText(`Request ${result.rows[0].id}`);
  await expect(
    receipt.getByRole('link', { name: `Member ending in ${id.actor.slice(-4)}` })
  ).toHaveAttribute('href', `/admin/guild/${id.guild}/members/${id.actor}`);
  await expect(receipt.locator('time').last()).toHaveAttribute(
    'datetime',
    '2026-10-24T12:00:00.000Z'
  );
});

for (const via of ['canonical', 'history'] as const)
  for (const remaining of ['next', 'previous', 'empty', 'arrival'] as const)
    test(`explicit ${via} return continues to ${remaining} after selected case resolves`, async ({
      page,
    }) => {
      const previous = '91000000-0000-4000-8000-000000000021';
      const next = '91000000-0000-4000-8000-000000000022';
      const arrival = '91000000-0000-4000-8000-000000000023';
      await fixtures.pool.query(
        "insert into verification_events(id,server_id,user_id,status,created_at) values($1,$3,$4,'pending','2026-10-20T14:40:00Z'),($2,$3,$4,'pending','2026-10-22T14:40:00Z')",
        [previous, next, id.guild, id.member]
      );
      await fixtures.pool.query(
        'update verification_events set updated_at=created_at where server_id=$1',
        [id.guild]
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/admin/guild/${id.guild}/inbox?kind=case&freshness=all&sort=oldest`);
      await page.locator(`[data-inbox-item="case:${id.case}"]`).click();
      await expect(page.getByRole('region', { name: 'Selected inbox item' })).toBeFocused();
      await page.getByRole('link', { name: 'Open case', exact: true }).click();
      const resolve =
        remaining === 'next'
          ? [id.case]
          : remaining === 'previous'
            ? [id.case, next]
            : [id.case, next, previous];
      await fixtures.pool.query(
        "update verification_events set status='verified',resolved_at=now() where id=any($1::uuid[])",
        [resolve]
      );
      if (remaining === 'arrival')
        await fixtures.pool.query(
          "insert into verification_events(id,server_id,user_id,status,created_at) values($1,$2,$3,'pending','2026-10-19T14:40:00Z')",
          [arrival, id.guild, id.member]
        );
      if (via === 'canonical')
        await page
          .getByRole('link', { name: /Back to inbox/ })
          .first()
          .click();
      else await page.goBack();
      await expect(
        page.getByRole('combobox', { name: 'Inbox kind', includeHidden: true })
      ).toHaveValue('case');
      await expect(
        page.getByRole('combobox', { name: 'Inbox sort', includeHidden: true })
      ).toHaveValue('oldest');
      if (remaining === 'empty') {
        await expect(page).not.toHaveURL(/selected=/);
        await expect(
          page.getByText('No inbox items match these filters.', { exact: true })
        ).toHaveCount(1);
        await expect(page.getByRole('region', { name: 'Selected inbox item' })).toHaveCount(0);
        await expect(page.getByRole('heading', { name: /^Inbox/ })).toBeFocused();
      } else {
        const selected =
          remaining === 'next' ? next : remaining === 'previous' ? previous : arrival;
        await expect(page).toHaveURL(new RegExp(`selected=case%3A${selected}`));
        await expect(page.getByRole('region', { name: 'Selected inbox item' })).toBeFocused();
        await page.reload();
        await expect(page).toHaveURL(new RegExp(`selected=case%3A${selected}`));
        await page.getByRole('button', { name: 'Back to inbox', exact: true }).click();
        await expect(page.locator(`[data-inbox-item="case:${selected}"]`)).toBeFocused();
        await expect(page.getByRole('region', { name: 'Inbox queue' })).toBeVisible();
      }
    });

for (const theme of ['light', 'dark'] as const)
  for (const width of [320, 390, 1024, 1440]) {
    test(`built workspace ${theme} at ${width}px keeps source, context and focused targets visible @workspace-visual`, async ({
      page,
    }) => {
      await page.clock.install({ time: new Date('2026-10-26T12:00:00Z') });
      for (const table of ['report_intakes', 'verification_events', 'moderation_queue_items']) {
        await fixtures.pool.query(
          `update ${table} set updated_at='2026-10-24T12:00:00Z'::timestamptz + right(id::text,3)::int * interval '1 minute' where server_id=$1`,
          [id.guild]
        );
      }
      await fixtures.pool.query(
        "update report_intakes set created_at='2026-10-21T14:40:00Z' where server_id=$1",
        [id.guild]
      );
      await fixtures.pool.query(
        "update report_intake_evidence set created_at='2026-10-21T14:40:00Z' where intake_id in (select id from report_intakes where server_id=$1)",
        [id.guild]
      );
      await page.setViewportSize({ width, height: 1000 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
      await expect(page.getByText(fullSource, { exact: true }).first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
      // Exercise sticky behavior with a scrollable viewport, even for a short ordinary case.
      await page.setViewportSize({ width, height: 600 });
      const headline = page.getByRole('heading', { name: 'Case member', exact: true });
      await headline.evaluate((node) =>
        window.scrollTo(0, Math.ceil(node.getBoundingClientRect().bottom + window.scrollY))
      );
      await expect(page.getByLabel('Member for these actions', { exact: true })).toContainText(
        id.member
      );
      const sources = page.getByRole('navigation', { name: 'Evidence sources' });
      for (const name of width < 1000 ? ['Checks', 'History'] : []) {
        const jump = sources.getByRole('link', { name: new RegExp(`^${name}`) });
        await jump.focus();
        await page.keyboard.press('Enter');
        const focused = page.locator(':focus');
        await expect(focused).toHaveAttribute('tabindex', '-1');
        const top = await focused.evaluate((node) => node.getBoundingClientRect().top);
        expect(top).toBeGreaterThanOrEqual(0);
        const back = page.getByRole('link', { name: 'Back to source', exact: true });
        await expect(back).toHaveCount(1);
        await page.keyboard.press('Tab');
        await expect(back).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(
          page.getByRole('heading', { name: 'Reported message', exact: true })
        ).toBeFocused();
        await expect(back).toHaveCount(0);
      }
      const sourceJump = sources.getByRole('link', { name: /Reported message/ }).first();
      await sourceJump.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator(':focus')).toHaveAttribute('tabindex', '-1');
      const actionBar = page.getByRole('region', { name: 'Case decisions' }).locator('..');
      await expect(actionBar).toHaveCSS('position', 'sticky');
      await expect(page.getByLabel('Member for these actions', { exact: true })).toContainText(
        id.member
      );
      await expect
        .poll(() =>
          actionBar.evaluate((node) => {
            const bar = node.getBoundingClientRect();
            const focusedTop = document.activeElement?.getBoundingClientRect().top ?? -1;
            return Math.min(bar.top, focusedTop - bar.bottom);
          })
        )
        .toBeGreaterThanOrEqual(0);
      await page.addScriptTag({ content: axe.source });
      const violations = await page.evaluate(
        async () =>
          (
            await axe.run(document, {
              runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
            })
          ).violations
      );
      expect(violations).toEqual([]);
      await page.getByRole('button', { name: 'Ban member', exact: true }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('dialog')).toContainText(id.member);
      await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: 'Ban member', exact: true })).toBeFocused();
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(page).toHaveScreenshot(`workspace-case-${theme}-${width}.png`, {
        fullPage: true,
      });
      await page.goto(`/admin/guild/${id.guild}/inbox`);
      await expect(page).toHaveScreenshot(`workspace-inbox-${theme}-${width}.png`, {
        fullPage: true,
      });
    });
  }
