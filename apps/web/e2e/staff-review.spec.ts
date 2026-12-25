import { expect, fixtures, test } from './workspaceTest';
import { workspaceIds as id } from './workspaceFixtures';

const closedCase = '91000000-0000-4000-8000-000000000201';
const records = `select status, resolved_by, resolved_at, updated_at, case_revision,
    metadata - 'staff_review' as metadata, metadata->'staff_review' as review,
    (select count(*) from admin_actions where server_id=ve.server_id) as actions,
    (select count(*) from moderation_action_requests where server_id=ve.server_id) as requests
  from verification_events ve where id=$1`;

test('marking an automatically closed case reviewed changes only its marker', async ({ page }) => {
  await fixtures.pool.query(
    `insert into verification_events(id,server_id,user_id,status,created_at,updated_at,resolved_at,resolved_by,metadata)
      values($1,$2,$3,'closed_no_action','2026-10-01T00:00:00Z','2026-12-23T20:00:00Z','2026-12-23T20:00:00Z','drasil:stale-case',$4)`,
    [
      closedCase,
      id.guild,
      id.member,
      JSON.stringify({
        kept: true,
        subject_evidence_message_ids: [id.message],
        review_activity: { kind: 'evidence', at: '2026-11-01T00:00:00Z' },
        staff_review: {
          requested_at: '2026-12-24T00:00:00.000Z',
          requested_by: id.actor,
          reason: 'rollout_closure_access_restored',
          dismissal_id: '91000000-0000-4000-8000-000000000202',
        },
      }),
    ]
  );
  const { review: opened, ...before } = (await fixtures.pool.query(records, [closedCase])).rows[0];

  await page.goto('/admin/inbox');
  await page.getByRole('link', { name: /1 closed case for staff review/ }).click();
  const section = page.getByRole('region', { name: 'Staff review', exact: true });
  await expect(section).toContainText('Closed automatically. Member access is unchanged.');
  await expect(section).toContainText('New evidence before closing');

  await section.getByRole('link', { name: /Case member/ }).click();
  await expect(page).toHaveURL(new RegExp(closedCase));
  await expect(page.getByRole('region', { name: 'Staff review for this case' })).toContainText(
    'does not reopen the case or restrict the member'
  );
  await page.getByRole('button', { name: 'Case tools', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Reopen/ })).toBeVisible();
  await page.getByRole('link', { name: /Back to inbox/ }).click();

  await section.getByRole('button', { name: 'Mark reviewed', exact: true }).click();
  await expect(section).toHaveCount(0);

  const { review, ...after } = (await fixtures.pool.query(records, [closedCase])).rows[0];
  expect(after).toEqual(before);
  expect(review).toEqual({ ...opened, reviewed_at: expect.any(String), reviewed_by: id.actor });

  await page.goto(`/admin/guild/${id.guild}/cases/${closedCase}`);
  await expect(page.getByRole('region', { name: 'Moderation history' })).toContainText(
    'Staff review completed'
  );
  await expect(section).toHaveCount(0);
});
