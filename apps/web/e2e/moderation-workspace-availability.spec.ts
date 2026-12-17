import { expect, test, fixtures } from './workspaceTest';
import { fullSource, workspaceIds as id } from './workspaceFixtures';

test('unavailable live source retains full saved evidence and keyboard return', async ({
  page,
}) => {
  fixtures.setUnavailable(true);
  await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
  const open = page.getByRole('button', { name: 'View conversation' }).first();
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(
    page
      .getByRole('region', { name: 'Channel conversation' })
      .getByText(/no longer available|do not have access/)
  ).toBeVisible();
  await expect(page.getByText(fullSource, { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Back to source', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(open).toBeFocused();
});

for (const state of ['incomplete', 'parked'] as const)
  test(`quarantine saved preview and ${state} recovery state use current case bindings`, async ({
    page,
  }) => {
    await fixtures.pool.query(
      'update servers set settings=settings || \'{"account_quarantine_enabled":true}\' where guild_id=$1',
      [id.guild]
    );
    await fixtures.pool.query(
      "update verification_events set case_kind='compromised_account',containment_status=$2,attention_state=$3 where id=$1",
      [
        id.case,
        state === 'parked' ? 'contained' : 'incomplete',
        state === 'parked' ? 'parked' : 'review_required',
      ]
    );
    await fixtures.pool.query(
      "insert into moderation_action_requests(server_id,actor_id,actor_surface,action_type,target_user_id,verification_event_id,idempotency_key,status,completed_at,result) values($1,$2,'web','preview_account_quarantine',$3,$4,'owned-preview','completed',now(),$5)",
      [
        id.guild,
        id.actor,
        id.member,
        id.case,
        JSON.stringify({
          action_type: 'preview_account_quarantine',
          previewed_at: new Date().toISOString(),
          enabled: true,
          can_contain: false,
          case_role_ready: true,
          admin_notification_ready: true,
          recovery_thread_ready: true,
          planned_roles: [],
          retained_roles: [],
          privileged_roles: [],
          unremovable_privilege_reasons: ['Original unremovable role evidence'],
          lockdown_error_count: 1,
        }),
      ]
    );
    await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
    await expect(
      page.getByRole('heading', { name: 'Account containment and recovery' })
    ).toBeVisible();
    await expect(page.getByRole('region', { name: 'Saved quarantine preview' })).toBeVisible();
    await expect(page.getByText('Original unremovable role evidence')).toBeVisible();
    const attempt = page.getByRole('button', { name: 'Attempt account quarantine', exact: true });
    if (state === 'parked') await expect(attempt).toBeDisabled();
    else await expect(attempt).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Close case', exact: true })).toHaveCount(0);
  });

for (const passEffect of ['evidence_only', 'verify_join_only'] as const)
  test(`security check generations preserve ${passEffect} pass effects`, async ({ page }) => {
    await fixtures.pool.query(
      "insert into captcha_challenges(verification_event_id,server_id,user_id,provider,method_revision,status,request_source,pass_effect,generation,case_revision_at_issue,link_token_hash,expires_at) values($1,$2,$3,'discord_image',2,'failed','moderator',$4,3,0,'workspace-controlled-link',now()+interval '10 minutes')",
      [id.case, id.guild, id.member, passEffect]
    );
    await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
    await expect(page.getByText(/Method revision 2 · Generation 3/)).toBeVisible();
    await expect(
      page.getByText(
        passEffect === 'evidence_only'
          ? /A pass leaves the case open/
          : /A pass requests automatic verification/
      )
    ).toBeVisible();
    await page.getByRole('button', { name: 'Retry security check', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('generation 3');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await fixtures.pool.query(
      "update captcha_challenges set status='passed',passed_at=now() where verification_event_id=$1",
      [id.case]
    );
    await page.reload();
    await expect(
      page.getByRole('button', { name: 'Retry security check', exact: true })
    ).toHaveCount(0);
  });

const cleanupStates = {
  blocked: {
    mode: 'delete_only',
    status: 'ready',
    coverage: 'indexing',
    deleted: 0,
    denied: 0,
    ban: 'not_requested',
    finalization: 'not_applicable',
  },
  partial: {
    mode: 'ban_with_cleanup',
    status: 'completed',
    coverage: 'ready',
    deleted: 1,
    denied: 1,
    ban: 'succeeded',
    finalization: 'succeeded',
  },
  finalization: {
    mode: 'ban_with_cleanup',
    status: 'completed',
    coverage: 'ready',
    deleted: 1,
    denied: 0,
    ban: 'succeeded',
    finalization: 'failed',
  },
} as const;
async function seedCleanupJob(state: keyof typeof cleanupStates) {
  const job = cleanupStates[state];

  await fixtures.pool.query(
    'update verification_events set private_evidence_thread_id=$2 where id=$1',
    [id.case, id.thread]
  );
  const result = await fixtures.pool.query(
    "insert into message_deletion_jobs(server_id,user_id,verification_event_id,requested_by,actor_surface,mode,scope,status,coverage,reason,evidence_thread_id,previewed_at,candidate_count,preserved_count,deleted_count,permission_denied_count,ban_status,case_finalization_status) values($1,$2,$3,$4,'web_case',$5,'source_message',$6,$7,'Reviewed frozen source',$8,now(),2,2,$9,$10,$11,$12) returning id",
    [
      id.guild,
      id.member,
      id.case,
      id.actor,
      job.mode,
      job.status,
      job.coverage,
      id.thread,
      job.deleted,
      job.denied,
      job.ban,
      job.finalization,
    ]
  );
  const jobId = result.rows[0].id;
  for (const suffix of ['1', '2'])
    await fixtures.pool.query(
      "insert into message_deletion_items(job_id,message_id,channel_id,author_id,message_created_at,content_preview,discovery_source,evidence_status,status) values($1,$2,$3,$4,now(),$5,'source_message','preserved',$6)",
      [
        jobId,
        id.message + suffix,
        id.channel,
        id.member,
        fullSource,
        suffix === '1' && state !== 'blocked' ? 'deleted' : 'pending',
      ]
    );
  if (state === 'finalization')
    await fixtures.pool.query("update verification_events set status='banned' where id=$1", [
      id.case,
    ]);
  return jobId;
}

for (const state of ['blocked', 'partial', 'finalization'] as const)
  test(`cleanup ${state} uses dedicated frozen job and preserves ordinary ban`, async ({
    page,
  }) => {
    const jobId = await seedCleanupJob(state);
    await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
    await expect(page.getByRole('heading', { name: 'Message cleanup', exact: true })).toBeVisible();
    if (state === 'blocked') {
      await expect(page.getByText(/Discord is indexing/)).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Delete 2 messages', exact: true })
      ).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Ban member', exact: true })).toBeEnabled();
    } else {
      await page
        .getByRole('combobox', { name: 'Cleanup action', exact: true })
        .selectOption('ban_with_cleanup');
      await expect(page.getByText(/Cleanup completed. 1 deleted/)).toBeVisible();
      if (state === 'finalization') {
        await page.getByRole('button', { name: 'Retry case finalization', exact: true }).click();
        await page.getByRole('dialog').getByRole('checkbox').check();
        await page
          .getByRole('button', { name: 'Confirm Retry case finalization', exact: true })
          .click();
        await expect
          .poll(async () =>
            Number(
              (
                await fixtures.pool.query(
                  'select count(*) from moderation_action_requests where server_id=$1 and message_deletion_job_id=$2',
                  [id.guild, jobId]
                )
              ).rows[0].count
            )
          )
          .toBe(1);
        await fixtures.pool.query(
          "update message_deletion_jobs set case_finalization_status='succeeded',updated_at=now() where id=$1",
          [jobId]
        );
        await fixtures.pool.query(
          "update moderation_action_requests set status='completed',completed_at=now(),updated_at=now() where message_deletion_job_id=$1",
          [jobId]
        );
        await expect(
          page.getByText('Ban succeeded. Case finalization succeeded.', { exact: true })
        ).toBeVisible();
        expect(
          Number(
            (
              await fixtures.pool.query(
                'select count(*) from message_deletion_jobs where verification_event_id=$1',
                [id.case]
              )
            ).rows[0].count
          )
        ).toBe(1);
      }
    }
    fixtures.setProviderFailure('directory', 503);
    await page.getByRole('link', { name: 'View cleanup job', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/message-cleanup/${jobId}$`));
    await expect(
      page.getByRole('heading', { name: 'Message outcomes', exact: true })
    ).toBeVisible();
  });

test('selected reads and confirmed mutations reauthorize after initial page access', async ({
  page,
}) => {
  await page.goto(`/admin/guild/${id.guild}/cases/${id.case}`);
  await page.getByRole('button', { name: 'Verify member', exact: true }).click();
  fixtures.setSelectedAuthority(false, '0');
  const response = await page.request.get(`/api/admin/guild/${id.guild}/inbox/case:${id.case}`);
  expect(response.status()).toBe(403);
  fixtures.setSelectedAuthority(true, '8');
  fixtures.setUnauthorized(true);
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Verify member', exact: true })
    .click();
  await expect(page.getByRole('alert')).toBeVisible();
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

test('native Back restores the filtered selection after canonical record navigation', async ({
  page,
}) => {
  await page.goto(`/admin/guild/${id.guild}/inbox?kind=case&sort=oldest&selected=case:${id.case}`);
  await page.getByRole('link', { name: 'Open case', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Case member', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('combobox', { name: 'Inbox kind', includeHidden: true })).toHaveValue(
    'case'
  );
  await expect(page.getByRole('combobox', { name: 'Inbox sort', includeHidden: true })).toHaveValue(
    'oldest'
  );
  await expect(page).toHaveURL(new RegExp(`selected=case(?:%3A|:)${id.case}`));
  await expect(
    page
      .getByRole('region', { name: 'Selected inbox item' })
      .getByRole('heading', { name: 'Case member', exact: true })
  ).toBeVisible();
});
