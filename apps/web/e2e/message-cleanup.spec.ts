import { expect, test, fixtures } from './workspaceTest';
import { workspaceIds as id } from './workspaceFixtures';

for (const scope of ['source_message', 'last_hour', 'last_day', 'last_7_days'])
  test(`cleanup ${scope} preview confirms scope, member and reason before persistence`, async ({
    page,
  }) => {
    await fixtures.pool.query(
      'update verification_events set private_evidence_thread_id=$2 where id=$1',
      [id.case, id.thread]
    );
    await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
    await page.getByRole('button', { name: 'Case tools', exact: true }).click();
    await page.getByRole('combobox', { name: 'Scope', exact: true }).selectOption(scope);
    await page.getByRole('button', { name: 'Find messages to delete', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(id.member);
    await expect(dialog).toContainText('up to 500 matching messages');
    await expect(dialog).toContainText('No messages will be deleted.');
    await expect(dialog).toContainText('up to 100 messages afterward.');
    await dialog.getByLabel('Reason', { exact: true }).fill('Review messages for this case.');
    await dialog.getByRole('checkbox').check();
    await dialog.getByRole('button', { name: 'Find messages', exact: true }).click();
    await expect
      .poll(async () =>
        Number(
          (
            await fixtures.pool.query(
              'select count(*) from message_deletion_jobs where verification_event_id=$1',
              [id.case]
            )
          ).rows[0].count
        )
      )
      .toBe(1);
    const row = (
      await fixtures.pool.query(
        'select scope,reason,mode,status from message_deletion_jobs where verification_event_id=$1',
        [id.case]
      )
    ).rows[0];
    expect(row).toMatchObject({
      scope,
      reason: 'Review messages for this case.',
      mode: 'delete_only',
      status: 'queued',
    });
  });
