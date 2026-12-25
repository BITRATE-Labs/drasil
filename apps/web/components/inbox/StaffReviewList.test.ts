import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { StaffReviewEntry } from '@/lib/staffReviewInbox';
import { StaffReviewList } from './StaffReviewList';

const entry = (
  caseId: string,
  priorActivity: StaffReviewEntry['priorActivity']
): StaffReviewEntry => ({
  caseId,
  userId: `member-${caseId}`,
  displayLabel: `Synthetic ${caseId}`,
  requestedAt: '2026-12-24T00:00:00.000Z',
  reason: 'rollout_closure_access_restored',
  closedAt: '2026-12-23T20:00:00.000Z',
  priorActivity,
  priorActivityAt: null,
});
const render = (reviews: readonly StaffReviewEntry[]) =>
  renderToStaticMarkup(
    createElement(StaffReviewList, {
      guildId: 'guild-1',
      reviews,
      returnHref: '/admin/guild/guild-1/inbox?view=all',
      action: vi.fn(),
    })
  );

it('omits the section when no case is marked', () => {
  expect(render([])).toBe('');
});

it.each([
  ['reply', 'Member replied before closing'],
  ['evidence', 'New evidence before closing'],
  [null, null],
] as const)('labels %s activity as %s', (activity, label) => {
  const html = render([entry('case-1', activity)]);
  for (const text of ['Member replied before closing', 'New evidence before closing'])
    expect(html.includes(text)).toBe(text === label);
  if (!label) expect(html).not.toMatch(/repl(?:y|ied)|evidence|silent|no activity/i);
  expect(html).toContain('Closed automatically. Member access is unchanged.');
  expect(html).toContain('dateTime="2026-12-23T20:00:00.000Z"');
  expect(html).toContain('Mark reviewed');
});

it('keeps the supplied order and links each case back to this inbox', () => {
  const html = render([entry('b', null), entry('c', 'reply'), entry('a', 'evidence')]);
  expect(html.match(/Synthetic \w/g)).toEqual(['Synthetic b', 'Synthetic c', 'Synthetic a']);
  expect(html).toContain(
    '/admin/guild/guild-1/cases/b?returnTo=%2Fadmin%2Fguild%2Fguild-1%2Finbox%3Fview%3Dall'
  );
});
