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
  await expect(page.getByRole('button', { name: 'Rehearse rule' })).toHaveCount(0);
}

test.beforeEach(async ({ page }) => {
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === 'http://localhost:3000'
      ? route.continue()
      : route.abort()
  );
  await page.goto('http://localhost:3000/practice');
  await page.getByRole('button', { name: 'Change this rule' }).click();
  await page
    .getByLabel('Choose a change')
    .selectOption({ label: 'Allow advertising in #self-promo.' });
  await page.getByRole('textbox').fill(sentence);
  await page.getByRole('button', { name: 'Compare outcomes' }).click();
  await page.getByRole('button', { name: '#gallery (' + second + ')' }).click();
  await page.getByRole('button', { name: 'Allow invited replies' }).click();
});

test('Undo restores the latest sentence, clarified answers and unsubmitted limit', async ({
  page,
}) => {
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
  await expect(comparison).toContainText('#gallery (' + second + ')');
  await expect(comparison).toContainText('7 pitches in 82 minutes');
});

test('Undo restores unsubmitted revisions, leaving invalid fields editable until corrected', async ({
  page,
}) => {
  const compare = page.getByRole('button', { name: 'Compare outcomes' });
  await compare.click();
  await page.getByRole('button', { name: 'Rehearse rule' }).click();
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
  await expect(comparison).toContainText('#gallery (' + first + ')');
  await expect(comparison).toContainText('Send invited replies to staff');
  await expect(comparison).toContainText('5 pitches in 93 minutes');
  await expect(page.getByRole('button', { name: 'Rehearse rule' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Accept in practice' })).toHaveCount(0);
});
