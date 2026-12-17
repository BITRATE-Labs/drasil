import type { Locator } from '@playwright/test';
import { expect, fixtures } from './workspaceTest';
import { workspaceIds as id } from './workspaceFixtures';

export async function submitReportBan(dialog: Locator) {
  await dialog.getByRole('button', { name: 'Ban member', exact: true }).click();
  await expect
    .poll(async () =>
      Number(
        (
          await fixtures.pool.query(
            'select count(*) from moderation_action_requests where server_id=$1 and report_intake_id=$2',
            [id.guild, id.report]
          )
        ).rows[0].count
      )
    )
    .toBe(1);
}
