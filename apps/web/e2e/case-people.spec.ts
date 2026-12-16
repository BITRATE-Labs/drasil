import { expect, test, fixtures } from './workspaceTest';
import { fullSource, workspaceIds as id } from './workspaceFixtures';
import type { Page } from '@playwright/test';

const casePath = `/admin/guild/${id.guild}/cases/${id.case}`;
const profile = `/admin/guild/${id.guild}/members/${id.member}`;
const avatar = `https://cdn.discordapp.com/avatars/${id.member}/fixture.png?size=128`;

async function recordBan() {
  await fixtures.pool.query(
    "insert into moderation_outcomes(server_id,user_id,verification_event_id,detection_event_id,outcome_type,source,actor_id) values ($1,$2,$3,$4,'banned','drasil',$5)",
    [id.guild, id.member, id.case, id.detection, id.actor]
  );
}

async function fakeImages(page: Page) {
  await page.route('https://cdn.discordapp.com/**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#40596d"/><circle cx="60" cy="52" r="28" fill="#f6cf8f"/><path d="M0 72L25 46L68 79L98 53L120 84V120H0Z" fill="#8ed9c8"/></svg>',
    })
  );
}

test('the case leads with its own opener and reason, with a copyable identity and a profile that preserves the review', async ({
  page,
  context,
}, testInfo) => {
  await fakeImages(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await fixtures.pool.query(
    "update verification_events set metadata=$1, notification_message_id='910000000000000097' where id=$2",
    [{ user_snapshot: { avatar_url: avatar, display_name: 'Case member' } }, id.case]
  );
  await fixtures.pool.query(
    "update detection_events set detection_type='admin_case',metadata=$1,reasons=$2 where id=$3",
    [
      { adminId: id.actor, reason: 'Unsolicited friend requests after a warning' },
      [`Admin case opened by <@${id.actor}>. Reason: Unsolicited friend requests after a warning`],
      id.detection,
    ]
  );
  await page.goto(casePath);
  const opening = page.getByRole('region', { name: 'Case opened', exact: true });
  await expect(opening.getByRole('link', { name: 'You' })).toHaveAttribute(
    'href',
    `/admin/guild/${id.guild}/members/${id.actor}`
  );
  await expect(opening).toContainText('Unsolicited friend requests after a warning');
  await expect(page.getByRole('navigation', { name: 'Evidence sources' })).toBeHidden();
  await expect(page.getByText('No source evidence saved.')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Member detection history' })).toContainText(
    'Opened this case'
  );
  const original = page.getByText(/Admin case opened by/);
  const disclosure = page
    .getByRole('region', { name: 'Member detection history' })
    .getByText('Original record', { exact: true });
  await expect(original).toBeHidden();
  await disclosure.click();
  await expect(original).toBeVisible();
  await expect(original).toContainText(`<@${id.actor}>`);
  await disclosure.click();
  const portrait = page.locator('article > header img[src*="/avatars/"]').first();
  await expect(portrait).toHaveAttribute('src', avatar);
  await expect
    .poll(() => portrait.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
  await expect(portrait).toHaveCSS('opacity', '1');
  await page.getByRole('button', { name: 'Copy member ID', exact: true }).click();
  await expect(page.getByText('Copied', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(id.member);
  const name = page.getByRole('heading', { name: 'Case member', exact: true }).getByRole('link');
  await page.screenshot({ path: testInfo.outputPath('case-open.png'), fullPage: true });
  await name.press('Enter');
  const panel = page.getByRole('dialog', { name: 'Member profile' });
  await expect(panel.getByText('@case_member')).toBeVisible();
  await expect(panel.locator('img[src*="/banners/"]')).toHaveAttribute(
    'src',
    `https://cdn.discordapp.com/banners/${id.member}/landscape.webp?size=512`
  );
  await expect(panel.getByText('Recent cases')).toBeVisible();
  await expect(panel.getByText('Reports about this member')).toBeVisible();
  await expect(panel.getByRole('link', { name: 'Full member history' })).toHaveAttribute(
    'href',
    profile
  );
  await page.screenshot({ path: testInfo.outputPath('person.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(name).toBeFocused();
  await expect(page).toHaveURL(casePath);
  await page.setViewportSize({ width: 375, height: 840 });
  await page.getByRole('button', { name: 'Advanced', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Update Discord alert', exact: true })
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Case tools', exact: true })).toHaveAttribute(
    'aria-expanded',
    'false'
  );
  await expect(page.getByText(/refresh the status and buttons/i).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Find messages to delete' })).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: testInfo.outputPath('case-mobile.png'),
    fullPage: true,
    animations: 'disabled',
  });
});

test('an evidence quote keeps both original mentions even when member IDs end alike', async ({
  page,
}) => {
  await fakeImages(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const first = '910000000000010123';
  const second = '910000000000020123';
  const quote = `I saw <@${first}> mention <@!${second}>.`;
  await fixtures.pool.query(
    "insert into report_intake_evidence(intake_id,kind,content,metadata) values ($1,'reporter_text',$2,'{}')",
    [id.linkedReport, quote]
  );
  await page.goto(casePath);
  const subject = page.locator('blockquote').filter({ hasText: 'I saw' });
  await expect(subject).toHaveText('I saw Member 1 mention Member 2.');
  await expect(subject.getByRole('link', { name: 'Member 1' })).toHaveAttribute(
    'href',
    `/admin/guild/${id.guild}/members/${first}`
  );
  await expect(subject.getByRole('link', { name: 'Member 2' })).toHaveAttribute(
    'href',
    `/admin/guild/${id.guild}/members/${second}`
  );
  await subject.evaluate((el) => window.getSelection()?.selectAllChildren(el));
  await page.keyboard.press('Control+c');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(quote);
  await page.getByRole('button', { name: 'Show original text' }).click();
  await expect(subject).toHaveText(quote);
  await page.getByRole('button', { name: 'Show member labels' }).click();
  await expect(subject).not.toContainText(first);
});

test('moderator notes keep the original mention syntax available on demand', async ({ page }) => {
  await fakeImages(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const note = 'Checked with <@910000000000010123> and <@!910000000000020123>.';
  await fixtures.pool.query('update verification_events set notes=$1 where id=$2', [note, id.case]);
  await page.goto(casePath);
  const notes = page
    .locator('details')
    .filter({ has: page.getByText('Case notes', { exact: true }) });
  await notes.locator('summary').click();
  await expect(notes).toContainText('Checked with Member 1 and Member 2.');
  await notes.getByRole('button', { name: 'Show original text' }).click();
  await expect(notes).toContainText(note);
  await notes.locator('p > span').evaluate((el) => window.getSelection()?.selectAllChildren(el));
  await page.keyboard.press('Control+c');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(note);
  await notes.getByRole('button', { name: 'Show member labels' }).click();
  await expect(notes).not.toContainText('910000000000010123');
});

test('one evidence row shared by case and report renders once, including attachments and member confirmation', async ({
  page,
}, testInfo) => {
  await fakeImages(page);
  const link = 'https://cdn.discordapp.com/attachments/fixture/one.png';
  await fixtures.pool.query(
    "insert into admin_actions(server_id,user_id,admin_id,verification_event_id,detection_event_id,action_type) values ($1,$2,$3,$4,$5,'open_case')",
    [id.guild, id.member, id.actor, id.case, id.detection]
  );
  await fixtures.pool.query(
    `insert into report_intake_evidence(intake_id,kind,content,source_channel_id,source_message_id,metadata)
      values ($1,'candidate_confirmation',$2,null,null,'{}'),
      ($1,'screenshot',null,$3,'910000000000000099',$4),
      ($1,'reporter_text','They kept sending friend requests.',$3,'910000000000000098','{}')`,
    [
      id.linkedReport,
      id.member,
      id.channel,
      { url: link, name: 'one.png', contentType: 'image/png', size: 1024 },
    ]
  );
  await page.goto(casePath);
  const origin = page.getByRole('region', { name: 'Case opened', exact: true });
  await expect(origin.getByRole('heading')).toHaveText('You opened this case');
  await expect(origin.getByRole('link', { name: 'Reporter' })).toHaveAttribute(
    'href',
    `/admin/guild/${id.guild}/members/${id.reporter}`
  );
  await expect(page.getByText(fullSource, { exact: true })).toHaveCount(1);
  await expect(page.getByText('They kept sending friend requests.', { exact: true })).toHaveCount(
    1
  );
  await expect(page.getByRole('link', { name: /Open screenshot/ })).toHaveAttribute('href', link);
  await expect(page.getByText('Content not recorded.')).toHaveCount(0);
  const target = page.getByRole('region', { name: 'Member match', exact: true });
  await expect(target).toContainText('Case member was confirmed as the reported member.');
  await expect(target.getByRole('link', { name: 'Case member' })).toHaveAttribute('href', profile);
  await expect(target).not.toContainText(id.member);
  await expect(page.getByRole('navigation', { name: 'Evidence sources' })).toContainText(
    '4 saved records'
  );
  await page.getByRole('button', { name: 'Case tools', exact: true }).click();
  await page.getByRole('button', { name: 'Advanced', exact: true }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: testInfo.outputPath('case-evidence.png'),
    fullPage: true,
    animations: 'disabled',
  });
  expect(
    (
      await fixtures.pool.query(
        'select count(*) as records from report_intake_evidence where intake_id=$1',
        [id.linkedReport]
      )
    ).rows[0].records
  ).toBe('4');
});

test('an earlier member reference cannot confirm a different account', async ({ page }) => {
  await fixtures.pool.query(
    "insert into report_intake_evidence(intake_id,kind,content) values ($1,'candidate_confirmation',$2)",
    [id.linkedReport, id.actor]
  );
  await page.goto(casePath);
  const match = page.getByRole('region', { name: 'Member match', exact: true });
  await expect(match).toContainText('The report references');
  await expect(match.getByRole('link')).toHaveAttribute(
    'href',
    `/admin/guild/${id.guild}/members/${id.actor}`
  );
  await expect(match).not.toContainText('was confirmed');
  await expect(match).not.toContainText(id.actor);
});

test('a stale screenshot link keeps the saved filename and a path to the exact source', async ({
  page,
}) => {
  const sourceId = '910000000000000099';
  await fixtures.pool.query(
    "insert into report_intake_evidence(intake_id,kind,source_channel_id,source_message_id,metadata) values ($1,'screenshot',$2,$3,$4)",
    [
      id.linkedReport,
      id.channel,
      sourceId,
      {
        url: 'https://cdn.discordapp.com/attachments/1/2/old.png?ex=5a000000&hm=fixture',
        name: 'old.png',
      },
    ]
  );
  await page.goto(casePath);
  const file = page.getByRole('region', { name: 'Screenshot', exact: true });
  await expect(file).toContainText('old.png');
  await expect(file).toContainText('Screenshot link expired.');
  await expect(file.getByRole('link', { name: /Open screenshot/ })).toHaveCount(0);
  await expect(file.getByRole('link', { name: /View in Discord/ })).toHaveAttribute(
    'href',
    `https://discord.com/channels/${id.guild}/${id.channel}/${sourceId}`
  );
});

test('older evidence without file IDs keeps filenames and links only to recognized Discord uploads', async ({
  page,
}) => {
  const url = 'https://cdn.discordapp.com/ephemeral-attachments/1/2/temporary.png?ex=ffffffff';
  await fixtures.pool.query(
    `insert into report_intake_evidence(intake_id, kind, metadata)
     values ($1,'reported_text',$2), ($1,'reported_text',$3)`,
    [
      id.linkedReport,
      { name: 'archive.png', url: 'https://example.invalid/archive.png' },
      { name: 'temporary.png', proxyUrl: url },
    ]
  );
  await page.goto(casePath);
  await expect(page.getByText('archive.png', { exact: true })).toBeVisible();
  await expect(page.getByText('Attachment link unavailable.', { exact: false })).toBeVisible();
  await expect(page.locator('a[href*="archive.png"]')).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Open attachment.*temporary\.png/ })).toHaveAttribute(
    'href',
    url
  );
});

test('exact mentions work with no cases, while access and unknown people stay scoped', async ({
  page,
  context,
}) => {
  const visitor = '910000000000000088';
  await page.goto(`/admin/guild/${id.guild}/history`);
  await page.getByRole('searchbox').fill(`<@!${visitor}>`);
  await page.getByRole('link', { name: /View member ending in 0088/ }).click();
  const panel = page.getByRole('dialog', { name: 'Member profile' });
  await expect(panel.getByRole('heading', { name: 'visiting_member' })).toBeVisible();
  await expect(panel).toContainText('No cases, reports or detections');
  expect(
    (await fixtures.pool.query('select * from users where discord_id=$1', [visitor])).rowCount
  ).toBe(0);
  expect(fixtures.calls).not.toContain(`GET /users/${visitor}`);
  await panel.getByRole('button', { name: 'Close profile' }).click();
  const response = await page.request.get('/api' + profile);
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toContain('no-store');
  fixtures.setSelectedAuthority(false, '0');
  expect((await page.request.get('/api' + profile)).status()).toBe(403);
  await context.clearCookies();
  expect((await page.request.get('/api' + profile)).status()).toBe(401);
});

test('saved member history stays read-only without the bot and requires current access', async ({
  page,
}) => {
  await recordBan();
  fixtures.setProviderFailure('guild', 404);
  await page.goto(profile);
  await expect(page.getByText('Ban recorded · Current membership unavailable')).toBeVisible();
  await expect(
    page.locator('form[action]').filter({ hasText: /Flag User|Open Case|False positive|Undo/i })
  ).toHaveCount(0);
  expect(fixtures.calls.some((call) => call.endsWith('/' + id.member))).toBe(false);
  fixtures.setServers([]);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Server access required' })).toBeVisible();
  await expect(page.getByText(/Ban recorded/)).toHaveCount(0);
});

test('a saved ban remains visible while only live membership enables member actions', async ({
  page,
}) => {
  await fakeImages(page);
  await recordBan();
  fixtures.setProviderFailure('profile', 404);
  await page.goto(casePath);
  await page.getByRole('heading', { name: 'Case member', exact: true }).getByRole('link').click();
  const panel = page.getByRole('dialog', { name: 'Member profile' });
  await expect(panel.getByText('Ban recorded · Not in server')).toBeVisible();
  await panel.getByRole('link', { name: 'Full member history' }).click();
  await expect(page).toHaveURL(profile);
  await expect(page.getByText('Ban recorded · Not in server')).toBeVisible();
  expect(
    fixtures.calls.filter((call) => call === 'GET /users/' + id.member).length
  ).toBeLessThanOrEqual(1);
  expect(fixtures.calls.filter((call) => call.endsWith('/members/' + id.member))).toHaveLength(2);
  const flag = page.locator('summary').filter({ hasText: /^Flag User$/ });
  const openCase = page.locator('summary').filter({ hasText: /^Open Case$/ });
  await expect(flag).toHaveCount(0);
  await expect(openCase).toHaveCount(0);

  fixtures.setProviderFailure('profile', 503);
  await page.reload();
  await expect(page.getByText('Ban recorded · Current membership unavailable')).toBeVisible();
  await expect(flag).toHaveCount(0);
  await expect(openCase).toHaveCount(0);

  fixtures.setProviderFailure('profile');
  await page.reload();
  await expect(page.getByText('Ban recorded · In server')).toBeVisible();
  await expect(flag).toBeVisible();
  await expect(openCase).toBeVisible();
});

test('only a manual theme change fades and reduced motion switches immediately', async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await page.goto(casePath);
  const root = page.locator('html');
  await expect(root).not.toHaveAttribute('data-theme-fade', /.+/);
  const toggle = page.getByRole('button', { name: 'Toggle light and dark mode' });
  const fade = await toggle.evaluate((button: HTMLButtonElement) => {
    button.click();
    return {
      mode: document.documentElement.dataset.themeFade,
      saved: localStorage.getItem('drasil-theme'),
    };
  });
  expect(['page', 'colors']).toContain(fade.mode);
  expect(fade.saved).toBe('dark');
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(root).not.toHaveAttribute('data-theme-fade', /.+/);
  await page.screenshot({ path: testInfo.outputPath('case-dark.png'), fullPage: true });
  await page.reload();
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(root).not.toHaveAttribute('data-theme-fade', /.+/);
  const afterTwoClicks = await toggle.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
    return localStorage.getItem('drasil-theme');
  });
  expect(afterTwoClicks).toBe('dark');
  await expect(root).not.toHaveAttribute('data-theme-fade', /.+/);
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await toggle.click();
  await expect(root).toHaveAttribute('data-theme', 'light');
  await expect(root).not.toHaveAttribute('data-theme-fade', /.+/);
});

async function seedMemberReport(reportId: string) {
  await fixtures.pool.query(
    "update users set username='Reed Ash', metadata=$2 where discord_id=$1",
    [id.member, { avatar_url: avatar }]
  );
  await fixtures.pool.query("update users set username='Avery Fields' where discord_id=$1", [
    id.reporter,
  ]);
  await fixtures.pool.query(
    "update report_intakes set created_at=now()-interval '60 days 2 minutes', updated_at=now()-interval '60 days' where id=$1",
    [reportId]
  );
  await fixtures.pool.query(
    "update report_intake_evidence set created_at=now()-interval '60 days 1 minute' where intake_id=$1",
    [reportId]
  );
  const statement = `<@${id.member}> offered to sell me a custom avatar in a direct message. I asked them to stop, but they contacted me again today.`;
  await fixtures.pool.query(
    "update report_intake_evidence set kind='reporter_text', content=$2 where intake_id=$1 and kind in ('reporter_text','reported_text')",
    [reportId, statement]
  );
  await fixtures.pool.query(
    "insert into report_intake_evidence (intake_id,kind,content,created_at) values ($1,'candidate_confirmation',$2,now()-interval '60 days')",
    [reportId, id.member]
  );
  return statement;
}

test('a report without an active case keeps the same member in the queue, evidence and full report', async ({
  page,
}, testInfo) => {
  await fakeImages(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 1520, height: 944 });
  await fixtures.pool.query(
    "update verification_events set status='verified', resolved_at=now() where id=$1",
    [id.case]
  );
  const statement = await seedMemberReport(id.report);
  await page.goto(
    `/admin/guild/${id.guild}/inbox?kind=submitted_report&selected=report:${id.report}`
  );
  const row = page.locator(`[data-inbox-item="report:${id.report}"]`);
  const selected = page.getByRole('region', { name: 'Selected inbox item' });
  await expect(selected.getByRole('heading', { name: 'Reed Ash', exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await expect(selected.locator('header img')).toHaveAttribute('src', avatar);
  await page.screenshot({ path: testInfo.outputPath('report-review.png'), fullPage: true });
  const create = selected.getByRole('button', { name: 'Create case', exact: true });
  await expect(selected.getByRole('link', { name: 'Review linked case' })).toHaveCount(0);
  await create.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('apply the configured case role');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(create).toBeFocused();
  await expect(row).toContainText('Reed Ash');
  await expect(row).not.toContainText('Avery Fields');
  await expect(row.locator('time')).toHaveCount(1);
  await expect(row).toContainText('Stale');
  await expect(row.locator('img')).toHaveAttribute('src', avatar);
  const evidence = selected.getByRole('region', { name: 'Report evidence' });
  await expect(evidence.locator('blockquote')).toContainText('Reed Ash offered');
  await expect(evidence).toContainText('Reed Ash was confirmed as the reported member.');
  await evidence.getByRole('button', { name: 'Show original text' }).click();
  await expect(evidence.locator('blockquote')).toHaveText(statement);
  await evidence.getByRole('button', { name: 'Show member labels' }).click();
  const open = evidence.getByRole('button', { name: 'View conversation' });
  await open.click();
  const conversation = selected.getByRole('region', { name: 'Channel conversation' });
  await expect(conversation.getByText(fullSource, { exact: true })).toBeVisible();
  await expect(
    conversation.getByRole('link', { name: 'Case member', exact: true }).first()
  ).toHaveAttribute('href', profile);
  await expect(conversation).not.toContainText(id.member);
  await expect(conversation.getByText('1 message loaded', { exact: true })).toBeVisible();
  await expect(conversation.getByRole('navigation', { name: 'Conversation pages' })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('report-conversation.png'), fullPage: true });
  await conversation.getByRole('button', { name: 'Back to source' }).click();
  await expect(open).toBeFocused();
  await expect(conversation).toHaveCount(0);
  await page.getByRole('button', { name: 'Toggle light and dark mode' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('html')).not.toHaveAttribute('data-theme-fade', /.+/);
  const quote = await evidence.locator('blockquote').boundingBox();
  const bar = await selected.getByRole('region', { name: 'Moderation actions' }).boundingBox();
  expect(quote!.y + quote!.height).toBeLessThan(bar!.y);
  await page.screenshot({ path: testInfo.outputPath('report-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 320, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('link', { name: 'Open report', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/reports/${id.report}\\?returnTo=`));
  await expect(page.getByRole('heading', { name: 'Reed Ash', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open report', exact: true })).toHaveCount(0);
  await expect(page.locator('article > header img')).toHaveAttribute('src', avatar);
  await page.getByRole('link', { name: /Back to inbox/ }).click();
  await expect(selected.getByRole('heading', { name: 'Reed Ash', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/kind=submitted_report/);
});

test('refresh keeps the open conversation when records from one message change order', async ({
  page,
}) => {
  await fixtures.pool.query(
    `insert into report_intake_evidence(intake_id,kind,content,source_channel_id,source_message_id,created_at)
     values ($1,'reported_text','Second record',$2,$3,now()+interval '1 minute')`,
    [id.report, id.channel, id.message]
  );
  await page.goto(
    `/admin/guild/${id.guild}/inbox?kind=submitted_report&selected=report:${id.report}`
  );
  const evidence = page.getByRole('region', { name: 'Report evidence' });
  const open = evidence.getByRole('button', { name: 'View conversation' });
  await open.click();
  const conversation = evidence.getByRole('region', { name: 'Channel conversation' });
  await expect(conversation.getByText(fullSource, { exact: true })).toBeVisible();

  await fixtures.pool.query(
    `update report_intake_evidence set created_at=now()-interval '1 day', content='Reordered record'
     where intake_id=$1 and kind='reported_text'`,
    [id.report]
  );
  await page.getByRole('button', { name: 'Refresh item' }).click();
  await expect(evidence).toContainText('Reordered record');
  await expect(conversation.getByText(fullSource, { exact: true })).toBeVisible();
  await conversation.getByRole('button', { name: 'Back to source' }).click();
  await expect(open).toBeFocused();
});

test('a report cannot link to a case for a previously confirmed member', async ({ page }) => {
  await fixtures.pool.query('update report_intakes set confirmed_target_user_id=$2 where id=$1', [
    id.linkedReport,
    id.actor,
  ]);
  await page.goto(`/admin/guild/${id.guild}/inbox?kind=submitted_report`);
  const row = page.locator(`[data-inbox-item="report:${id.linkedReport}"]`);
  await expect(row).toBeVisible();
  await expect(row).not.toContainText('Linked to a case');
  await row.click();
  const selected = page.getByRole('region', { name: 'Selected inbox item' });
  await expect(selected.locator('h1 a')).toHaveAttribute(
    'href',
    `/admin/guild/${id.guild}/members/${id.actor}`
  );
  await expect(selected.getByRole('link', { name: /linked case/i })).toHaveCount(0);
});

test('a linked report opens its existing case and returns to the filtered review', async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await fakeImages(page);
  await seedMemberReport(id.linkedReport);
  const portrait = `https://cdn.discordapp.com/guilds/${id.guild}/users/${id.member}/avatars/member.png`;
  await fixtures.pool.query('update verification_events set metadata=$1 where id=$2', [
    { user_snapshot: { avatar_url: portrait, display_name: 'Reed Ash' } },
    id.case,
  ]);
  await page.setViewportSize({ width: 1520, height: 944 });
  await page.goto(`/admin/guild/${id.guild}/inbox?kind=submitted_report`);
  const selected = page.getByRole('region', { name: 'Selected inbox item' });
  const link = page.locator(`[data-inbox-item="report:${id.linkedReport}"]`);
  await link.click();
  await expect(link).toHaveAttribute('aria-current', 'true');
  await expect(selected.locator('h1 a')).toHaveAttribute('href', profile);
  await expect(selected.locator('blockquote')).toContainText('Reed Ash offered');
  await expect(link.locator('img')).toHaveAttribute('src', portrait);
  await expect(selected.locator('header img')).toHaveAttribute('src', portrait);
  await expect(selected.getByRole('button', { name: /^(Open|Create) case$/ })).toHaveCount(0);
  const review = selected
    .getByRole('region', { name: 'Moderation actions' })
    .getByRole('link', { name: 'Review linked case' });
  await expect(review).toBeVisible();
  await expect(selected.getByRole('link', { name: /linked case/i })).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: testInfo.outputPath('linked-report.png'), fullPage: true });
  await review.click();
  await expect(page).toHaveURL(new RegExp(`/cases/${id.case}\\?returnTo=`));
  await expect(page.getByRole('region', { name: 'Case decisions' })).toBeVisible();
  await expect(page.locator('article > header h1 a')).toHaveAttribute('href', profile);
  await expect(page.locator('article > header img')).toHaveAttribute('src', portrait);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: testInfo.outputPath('linked-case.png'), fullPage: true });
  await page.getByRole('link', { name: /Back to inbox/ }).click();
  await expect(link).toHaveAttribute('aria-current', 'true');
  await expect(page).toHaveURL(/kind=submitted_report/);
  await expect(selected.locator('blockquote')).toContainText('Reed Ash offered');
  await page.getByRole('link', { name: 'Open report', exact: true }).click();
  await expect(page.locator('article > header img')).toHaveAttribute('src', portrait);
});

test('reporter IDs stay folded and can be copied without opening a profile', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  for (const item of ['report:' + id.report, 'queue:' + id.reportAttention]) {
    await page.goto(`/admin/guild/${id.guild}/inbox?selected=${item}`);
    const selected = page.getByRole('region', { name: 'Selected inbox item' });
    const copy = selected.getByRole('button', { name: 'Copy reporter ID' });
    await expect(copy).toBeHidden();
    await selected.getByText('Account details', { exact: true }).first().click();
    await copy.click();
    await expect(selected.getByText('Copied', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(id.reporter);
  }
});

test('a collapsed tool shows a live result without reopening the panel', async ({ page }) => {
  const { rows } = await fixtures.pool.query(
    `insert into moderation_action_requests
       (server_id, actor_id, actor_surface, action_type, target_user_id, verification_event_id, idempotency_key, status)
     values ($1,$2,'web','request_captcha_challenge',$3,$4,'pending-tool','queued') returning id`,
    [id.guild, id.actor, id.member, id.case]
  );
  await page.goto(casePath);
  const tools = page.getByRole('button', { name: /^Case tools/ });
  await expect(tools).toHaveAttribute('aria-expanded', 'true');
  await tools.click();
  await expect(tools.getByText('Request pending')).toBeVisible();
  await fixtures.pool.query(
    "update moderation_action_requests set status='failed', failed_at=now(), updated_at=now(), last_error='Fixture failure' where id=$1",
    [rows[0].id]
  );
  await expect(tools.getByText('Request failed')).toBeVisible({ timeout: 12000 });
  await expect(tools).toHaveAttribute('aria-expanded', 'false');
  await tools.click();
  await expect(tools.getByText('Request failed')).toBeHidden();
});

test('a failed queued decision releases the other choices without submitting a second request', async ({
  page,
}) => {
  const result = await fixtures.pool.query(
    `insert into moderation_action_requests
       (server_id, actor_id, actor_surface, action_type, target_user_id, verification_event_id, idempotency_key, status, requested_at)
     values ($1, $2, 'web', 'ban_case_user', $3, $4, 'pending-decision', 'queued', now() - interval '2 hours') returning id`,
    [id.guild, id.actor, id.member, id.case]
  );
  await page.goto(casePath);
  const row = page.getByRole('region', { name: 'Case decisions' });
  const close = row.getByRole('button', { name: 'Close case' });
  await expect(row.getByText('Ban queued')).toBeVisible();
  await expect(close).toBeVisible();
  await expect(close).toBeDisabled();
  await row.getByText('Request details').click();
  const requestId = result.rows[0].id;
  await expect(row.getByRole('link', { name: 'Request ' + requestId })).toHaveAttribute(
    'href',
    `/admin/guild/${id.guild}/operations?request=${requestId}#request-${requestId}`
  );
  await fixtures.pool.query(
    "update moderation_action_requests set status='failed', failed_at=now(), updated_at=now(), last_error='Fixture failure' where id=$1",
    [result.rows[0].id]
  );
  await expect(close).toBeEnabled({ timeout: 12000 });
  await expect(row.getByRole('button', { name: 'Ban member' })).toBeVisible();
  expect(
    (
      await fixtures.pool.query(
        'select id from moderation_action_requests where verification_event_id=$1',
        [id.case]
      )
    ).rows
  ).toEqual(result.rows);
});

test('a case decision gets one compact pending and completed result without losing the audit link', async ({
  page,
}, testInfo) => {
  await page.goto(casePath);
  const decisions = page.getByRole('region', { name: 'Case decisions' });
  await decisions.getByRole('button', { name: 'Ban member' }).click();
  const modal = page.getByRole('dialog');
  await modal.getByLabel('Reason', { exact: true }).fill('Controlled fixture only');
  await modal.getByRole('button', { name: 'Ban member' }).click();
  const status = decisions.getByRole('status');
  await expect(status).toContainText('Ban queued');
  const verify = decisions.getByRole('button', { name: 'Verify member' });
  await expect(verify).toBeVisible();
  await expect(verify).toBeDisabled();
  await expect(decisions.getByRole('button', { name: 'Close case' })).toBeDisabled();
  await expect(decisions.getByRole('button', { name: 'Kick member' })).toBeDisabled();
  await page.reload();
  await expect(status).toContainText('Ban queued');
  await expect(verify).toBeVisible();
  await expect(verify).toBeDisabled();
  await expect(decisions.getByRole('button', { name: 'Ban member' })).toBeHidden();
  await expect(status.getByText('Request details')).toBeVisible();
  await expect(status.getByRole('link', { name: /Request / })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('pending.png') });
  await recordBan();
  const requestId = await fixtures.finishCase('banned');
  await expect(status).toContainText('Member banned.', { timeout: 12000 });
  await expect(page.getByText('Banned', { exact: true })).toHaveCount(1);
  await expect(page.getByText('In server', { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: 'Moderation history' }).getByRole('link', { name: 'You' })
  ).toBeVisible();
  await expect(status.getByRole('link', { name: /Request / })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('done.png') });
  await status.getByText('Request details').click();
  await expect(status.getByRole('link', { name: 'Request ' + requestId })).toHaveAttribute(
    'href',
    `/admin/guild/${id.guild}/operations?request=${requestId}#request-${requestId}`
  );
});
