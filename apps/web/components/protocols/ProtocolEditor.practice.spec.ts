import { expect, test, type Page } from '@playwright/test';

// Run against an existing local sandbox. The normal web test server hides /practice.
// From the repo root: npx playwright test -c apps/web/components/protocols ProtocolEditor.practice.spec.ts --workers=1
test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

const sentence = 'Allow advertising in #gallery.';
const first = '920000000000000005';
const second = '920000000000000006';

async function replaceAndUndo(page: Page) {
  await page
    .getByLabel('Choose a change')
    .selectOption({ label: 'Stop sending checks for trap role cases.' });
  await page.getByRole('button', { name: 'Undo choice' }).click();
  await expect(page.getByRole('textbox')).toHaveValue(sentence);
  await expect(page.getByRole('button', { name: 'Test rule' })).toHaveCount(0);
}

test.beforeEach(async ({ page }) => {
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === 'http://localhost:3000'
      ? route.continue()
      : route.abort()
  );
  await page.goto('http://localhost:3000/practice');
  await expect(page.getByRole('button', { name: 'Restore access' })).toBeEnabled();
});

async function beginAdvertisingRule(page: Page) {
  await page.getByRole('button', { name: 'Edit rule' }).click();
  await page
    .getByLabel('Choose a change')
    .selectOption({ label: 'Allow advertising in #self-promo.' });
  await page.getByRole('textbox').fill(sentence);
  await page.getByRole('button', { name: 'Compare outcomes' }).click();
  await page.getByRole('button', { name: '#gallery (Photography)' }).click();
  await page.getByRole('button', { name: 'Allow invited replies' }).click();
}

test('Undo restores the latest sentence, clarified answers and unsubmitted limit', async ({
  page,
}) => {
  await beginAdvertisingRule(page);
  const count = page.getByLabel('Distinct pitches');
  const minutes = page.getByLabel('Time window (minutes)');
  await count.fill('7');
  await minutes.fill('82');
  await replaceAndUndo(page);
  await expect(page.getByLabel('Permitted channel')).toHaveValue(second);
  await expect(page.getByLabel('Invited replies in any channel')).toHaveValue('allow');
  await expect(count).toHaveValue('7');
  await expect(minutes).toHaveValue('82');
  await page.getByRole('button', { name: 'Compare outcomes' }).click();
  const comparison = page.getByRole('region', { name: 'Proposed rule' });
  await expect(comparison).toContainText('#gallery (Photography)');
  await expect(comparison).toContainText('7 pitches in 82 minutes');
});

test('Undo restores unsubmitted revisions, leaving invalid fields editable until corrected', async ({
  page,
}) => {
  await beginAdvertisingRule(page);
  const compare = page.getByRole('button', { name: 'Compare outcomes' });
  await compare.click();
  await page.getByRole('button', { name: 'Test rule' }).click();
  await page.getByRole('button', { name: 'Revise draft' }).click();
  const channel = page.getByLabel('Permitted channel');
  const invited = page.getByLabel('Invited replies in any channel');
  const count = page.getByLabel('Distinct pitches');
  const minutes = page.getByLabel('Time window (minutes)');
  await channel.selectOption(first);
  await invited.selectOption('review');
  await count.fill('21');
  await minutes.fill('');
  await replaceAndUndo(page);
  await expect(channel).toHaveValue(first);
  await expect(invited).toHaveValue('review');
  await expect(count).toHaveValue('21');
  await expect(minutes).toHaveValue('');
  await compare.click();
  await expect(count).toBeFocused();
  await expect(page.getByRole('region', { name: 'Proposed rule' })).toHaveCount(0);
  await count.fill('5');
  await minutes.fill('93');
  await compare.click();
  const comparison = page.getByRole('region', { name: 'Proposed rule' });
  await expect(comparison).toContainText('#gallery (Artwork)');
  await expect(comparison).toContainText('Send invited replies to staff');
  await expect(comparison).toContainText('5 pitches in 93 minutes');
  await expect(page.getByRole('button', { name: 'Test rule' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use in demo' })).toHaveCount(0);
});

async function restoreRiver(page: Page) {
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'Let Drasil handle routine checks'
  );
  await page.getByRole('button', { name: 'Restore access' }).click();
  const dialog = page.getByRole('dialog', { name: 'Restore access for River Fern?' });
  await expect(dialog.getByText('920000000000000011')).toBeHidden();
  await dialog.getByRole('button', { name: 'Restore access' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Cases for review');
  await expect(page.getByText('River Fern’s case is closed.')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Current case' })).toContainText('Moss Kite');
  await expect(page.getByRole('button', { name: 'Try this rule' })).toHaveCount(0);
}

test('moderators can keep reviewing cases without making a rule decision', async ({ page }) => {
  await restoreRiver(page);
  const offer = page.getByRole('button', { name: 'Preview rule' });
  await expect(offer).toBeVisible();
  await page.getByRole('button', { name: 'Follow up in 30 minutes' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Schedule follow-up' }).click();
  await expect(page.getByRole('region', { name: 'Current case' })).toContainText('Orbit Finch');
  await expect(page.getByRole('complementary')).toContainText(
    'Moss Kite · Follow-up in 30 minutes'
  );
  await expect(page.getByText(/Ash Reed|Juniper Cove/)).toHaveCount(0);
  await expect(offer).toHaveCount(0);
});

test('leaving a rule preview keeps the selected case and the current rule', async ({ page }) => {
  await restoreRiver(page);
  const offer = page.getByRole('button', { name: 'Preview rule' });
  await page.getByRole('button', { name: /Orbit Finch/ }).click();
  await offer.press('Enter');
  const edit = page.getByRole('button', { name: 'Edit rule' });
  await edit.click();
  await expect(page.getByRole('textbox')).toHaveValue('Restore access after a clean check.');
  await page.getByRole('button', { name: 'Back to preview' }).click();
  await expect(edit).toBeFocused();
  await page.getByRole('button', { name: 'Back to cases' }).click();
  await expect(offer).toBeFocused();
  await expect(page.getByRole('region', { name: 'Current case' })).toContainText('Orbit Finch');
  await expect(page.getByRole('complementary')).toContainText('Moss Kite');
  await expect(page.getByText(/Ash Reed|Juniper Cove/)).toHaveCount(0);
  await offer.click();
  await expect(page.getByRole('button', { name: 'Try this rule' })).toBeVisible();
});

test('back from results keeps the original case even when a new report takes priority', async ({
  page,
}) => {
  await restoreRiver(page);
  await page.getByRole('button', { name: 'Preview rule' }).click();
  await page.getByRole('button', { name: 'Try this rule' }).click();
  await page.getByRole('button', { name: 'Back to cases' }).click();
  await expect(page.getByRole('region', { name: 'Current case' })).toContainText('Moss Kite');
  const queue = page.getByRole('complementary');
  await expect(queue.getByRole('button', { name: /Ash Reed/ })).toHaveCount(1);
  await expect(queue).not.toContainText('Juniper Cove');
  await expect(page.getByRole('button', { name: 'Preview rule' })).toHaveCount(0);
});

test('the rule opens separately and only its exception returns to the queue', async ({ page }) => {
  await restoreRiver(page);
  await page.getByRole('button', { name: 'Preview rule' }).click();
  const queue = page.getByRole('complementary');
  const current = page.getByRole('region', { name: 'Current case' });
  await expect(queue).toHaveCount(0);
  await expect(current).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ban', exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('heading', { level: 1, name: /Rules for future cases/ })
  ).toBeFocused();
  const preview = page.getByRole('region', { name: 'Rules for future cases' });
  await expect(preview).toContainText('Check passed, another report open');
  await expect(preview.getByText('Check could not be delivered')).toBeHidden();
  await preview.getByText('3 more examples').click();
  await expect(preview.getByText('Check could not be delivered')).toBeVisible();
  await page.getByRole('button', { name: 'Try this rule' }).click();
  await expect(preview).toContainText('Access restored automatically');
  await expect(preview).toContainText('Needs a moderator');
  await expect(current).toHaveCount(0);
  await expect(queue).toHaveCount(0);
  await page.getByRole('button', { name: 'Review Ash Reed' }).click();
  await expect(queue).not.toContainText('Juniper Cove');
  await expect(page.getByRole('button', { name: 'Preview rule' })).toHaveCount(0);
  await expect(current).toContainText('Ash sent me an invite');
  await page.getByRole('button', { name: 'Start over' }).click();
  await expect(current).toContainText('River Fern');
  await expect(queue).not.toContainText('Ash Reed');
});

test('the name and action are visible, IDs are optional and only a named confirmation commits', async ({
  page,
}) => {
  const trigger = page.getByRole('button', { name: 'Ban', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toHaveAccessibleName('Ban River Fern?');
  await expect(dialog).not.toContainText('Submit');
  const id = dialog.getByText('920000000000000011');
  await expect(id).toBeHidden();
  await dialog.getByText('Account details').press('Enter');
  await expect(id).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(id).toBeHidden();
  await dialog.getByRole('button', { name: 'Ban member' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('complementary')).toContainText('River Fern · banned');
  await expect(page.getByRole('button', { name: 'Preview rule' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try this rule' })).toHaveCount(0);
  await page.getByRole('button', { name: /Orbit Finch/ }).click();
  await page.getByRole('button', { name: 'Kick', exact: true }).click();
  const kick = dialog.getByRole('button', { name: 'Kick member' });
  await expect(kick).toBeDisabled();
  await dialog.getByRole('textbox').fill('  ');
  await expect(kick).toBeDisabled();
  await dialog.getByRole('textbox').fill('Repeated pitches after a warning');
  await kick.click();
  await expect(page.getByRole('complementary')).toContainText('Orbit Finch · kicked');
});
