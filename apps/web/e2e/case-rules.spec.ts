import type { Page } from '@playwright/test';
import axe from 'axe-core';
import { DISCORD_PERMISSIONS as P } from '../lib/discordPermissions';
import { expect, fixtures, test } from './workspaceTest';
import { fullSource, fullStatement, workspaceIds as id } from './workspaceFixtures';

const guild = '/admin/guild/' + id.guild;
const rules = guild + '/rules';
const fromCase = rules + '?caseId=' + id.case;
const view = P.ViewChannel | P.ReadMessageHistory;
const request = 'Allow advertising in #member-chat.';

async function comparePitch(page: Page) {
  await page.getByRole('textbox').fill(request);
  await page.getByRole('button', { name: 'Compare outcomes' }).click();
  const invitation = page.getByRole('button', { name: 'Allow invited replies' });
  await expect(invitation).toBeVisible();
  await expect(page.getByLabel('Distinct pitches')).toHaveCount(0);
  await invitation.focus();
  await page.keyboard.press('Enter');
  await page.getByLabel('Distinct pitches').fill('3');
  await page.getByLabel('Time window (minutes)').fill('30');
  await page.getByRole('button', { name: 'Compare outcomes' }).click();
  const proposed = page.getByRole('region', { name: 'Proposed rule' });
  await expect(proposed).toContainText('#member-chat');
  await expect(proposed).toContainText('3 pitches in 30 minutes');
}

async function sendSuggestion(page: Page) {
  await comparePitch(page);
  await page.getByRole('button', { name: 'Rehearse and send suggestion' }).click();
  await expect(page.getByRole('status')).toContainText('Suggestion sent for administrator review');
  await expect(page.getByRole('button', { name: 'Activate for this server' })).toHaveCount(0);
  expect(
    (
      await fixtures.pool.query('select revision from moderation_protocols where server_id=$1', [
        id.guild,
      ])
    ).rows
  ).toEqual([]);
}

async function changeSetup() {
  await fixtures.pool.query(
    'update servers set heuristic_message_threshold=heuristic_message_threshold+1 where guild_id=$1',
    [id.guild]
  );
}

test('a moderator suggests from a case and an administrator reviews from settings before activating and rolling back', async ({
  page,
}) => {
  fixtures.setSelectedAuthority(false, String(view | P.ManageGuild));
  await page.goto(guild + '/inbox?kind=case&selected=case:' + id.case);
  const entry = page.getByRole('link', { name: 'Rules for future cases' });
  await expect(entry).toBeVisible();
  await entry.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: 'Back to case' })).toHaveAttribute(
    'href',
    /inbox\?.*selected=case%3A/
  );
  await expect(page.getByRole('textbox')).toHaveValue('');
  await expect(page.getByRole('link', { name: 'Try the moderation demo' })).toHaveCount(0);
  await sendSuggestion(page);
  fixtures.setSelectedAuthority(true, '8');
  await page.goto(guild + '/setup');
  await page.getByRole('link', { name: 'Rules for future cases' }).click();
  await expect(page).toHaveURL(rules);
  await expect(page.getByRole('region', { name: 'Staff suggestions' })).toContainText(
    'From a case'
  );
  await page.getByRole('button', { name: /Review suggestion/ }).click();
  const activate = page.getByRole('button', { name: 'Activate for this server' });
  await expect(page.getByRole('region', { name: 'Proposed rule' })).toContainText('#member-chat');
  await expect(page.getByRole('link', { name: 'View source case' })).toHaveAttribute(
    'href',
    guild + '/cases/' + id.case
  );
  await expect(activate).toHaveCount(0);
  await page.getByRole('button', { name: 'Rehearse rule' }).click();
  await activate.click();
  await expect(page.getByRole('heading', { name: 'Server rule · Version 1' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Rule activated');
  await page.reload();
  await page.getByText('Previous versions', { exact: true }).click();
  await page.getByRole('button', { name: 'Compare version 0' }).click();
  await expect(activate).toHaveCount(0);
  await page.getByRole('button', { name: 'Rehearse rule' }).click();
  await activate.click();
  await expect(page.getByRole('heading', { name: 'Server rule · Version 2' })).toBeVisible();
  const row = await fixtures.pool.query(
    'select status, case_revision from verification_events where server_id=$1 and id=$2',
    [id.guild, id.case]
  );
  expect(row.rows).toEqual([{ status: 'pending', case_revision: 0 }]);
});

test('case visibility and responder access are separate from permission to change setup', async ({
  page,
}) => {
  fixtures.setSelectedAuthority(false, String(P.ModerateMembers));
  await page.goto(fromCase);
  await expect(page.getByRole('main').getByRole('alert')).toContainText('do not have access');
  await expect(page.getByRole('textbox')).toHaveCount(0);
  fixtures.setSelectedAuthority(false, String(view | P.ModerateMembers));
  await page.reload();
  await expect(page.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0);
  await sendSuggestion(page);
  await changeSetup();
  fixtures.setSelectedAuthority(false, String(P.Administrator));
  await page.goto(rules);
  await page.getByRole('button', { name: /Review suggestion/ }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText(
    'This suggestion is out of date'
  );
  await expect(page.getByRole('button', { name: 'Rehearse rule' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Activate for this server' })).toHaveCount(0);
  await comparePitch(page);
});

test('on mobile a stale rehearsal requires a fresh comparison and preserves the editable draft', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 860 });
  await page.goto(rules);
  const text = page.getByRole('textbox');
  const compare = page.getByRole('button', { name: 'Compare outcomes' });
  await expect(compare).toBeDisabled();
  await text.fill('Try an unrelated change.');
  await compare.click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('No change proposed');
  await expect(text).toHaveValue('Try an unrelated change.');
  await page.getByRole('button', { name: 'Revise draft' }).click();
  await expect(text).toBeFocused();
  await comparePitch(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.addScriptTag({ content: axe.source });
  expect(
    await page.evaluate(async () =>
      (
        await axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
        })
      ).violations.map((issue) => issue.id)
    )
  ).toEqual([]);
  const rehearse = page.getByRole('button', { name: 'Rehearse rule' });
  await rehearse.click();
  const activate = page.getByRole('button', { name: 'Activate for this server' });
  await expect(activate).toBeVisible();
  await changeSetup();
  await activate.click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Compare again');
  await expect(text).toHaveValue(request);
  await expect(page.getByLabel('Invited replies in any channel')).toHaveValue('allow');
  await expect(activate).toHaveCount(0);
  await expect(rehearse).toHaveCount(0);
  await compare.click();
  await rehearse.click();
  await expect(activate).toBeVisible();
  fixtures.setIdentity(id.bot);
  await activate.click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('do not have access');
  await expect(text).toHaveCount(0);
});

test('a named responder can only suggest while their case access lasts', async ({ page }) => {
  const responder = '910000000000000020';
  await fixtures.pool.query('update servers set settings=settings || $2::jsonb where guild_id=$1', [
    id.guild,
    JSON.stringify({ case_responder_role_ids: [responder] }),
  ]);
  fixtures.setSelectedAuthority(false, String(view), [responder]);
  await page.goto(guild + '/cases/' + id.case);
  await expect(page.getByRole('heading', { name: 'Server access required' })).toBeVisible();
  // This is the private thread URL emitted by the Admin Actions control in InteractionHandler.
  await page.goto(fromCase);
  const reference = page.getByText('Case reference', { exact: true });
  const caseId = page.getByText(id.case, { exact: true });
  await expect(reference).toBeVisible();
  await expect(caseId).toBeHidden();
  await reference.click();
  await expect(caseId).toBeVisible();
  await expect(page.getByRole('main')).toContainText('Case ' + id.case);
  await reference.click();
  await expect(caseId).toBeHidden();
  await expect(page.getByRole('main')).not.toContainText(fullSource);
  await expect(page.getByRole('main')).not.toContainText(fullStatement);
  await expect(page.getByRole('link', { name: /Back to (case|settings)/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Rules for future cases' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0);
  await comparePitch(page);
  fixtures.setSelectedAuthority(false, String(view));
  await page.getByRole('button', { name: 'Rehearse and send suggestion' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('do not have access');
  await expect(page.getByRole('textbox')).toHaveCount(0);
  expect(
    (
      await fixtures.pool.query(
        'select id from moderation_protocol_proposals where server_id=$1 and rehearsal_id is not null',
        [id.guild]
      )
    ).rows
  ).toEqual([]);
});

test('missing trap setup preserves manual handling and still allows comparison', async ({
  page,
}) => {
  await page.goto(rules);
  await page.getByText('Trap checks unavailable', { exact: true }).click();
  await expect(page.getByText('Enable the trap-role guard.', { exact: true })).toBeVisible();
  await page.getByRole('textbox').fill('Send a check for trap role cases.');
  await page.getByRole('button', { name: 'Compare outcomes' }).click();
  await page.getByRole('button', { name: 'Restore automatically' }).click();
  await expect(page.getByRole('region', { name: 'Proposed rule' })).toContainText(
    'missing access role'
  );
  await page.getByRole('button', { name: 'Rehearse rule' }).click();
  await expect(page.getByRole('status')).toContainText('Finish trap check setup');
  await expect(page.getByRole('button', { name: 'Activate for this server' })).toHaveCount(0);
});
