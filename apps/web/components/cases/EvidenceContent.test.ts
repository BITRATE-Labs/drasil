import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { EvidenceContent } from './EvidenceContent';

const guildId = '910000000000000075';
const memberId = '910000000000000076';
const otherId = '910000000000000077';

function render(content: string, confirmedTargetId: string | null, superseded = false) {
  return renderToStaticMarkup(
    createElement(EvidenceContent, {
      guildId,
      memberId,
      memberName: 'Finch',
      confirmedTargetId,
      item: {
        content,
        kind: 'candidate_confirmation',
        attachment: null,
        source: {
          versionState: superseded ? 'superseded' : 'current',
          sourceState: 'available',
          analysisState: 'unknown',
          currentSourceVersion: null,
          sourceVersion: null,
        },
      },
    })
  );
}

it('requires a current record, the report target and the same case member to show confirmation', () => {
  expect(render(memberId, memberId)).toContain('was confirmed as the reported member');
  for (const html of [
    render(memberId, null),
    render(memberId, otherId),
    render(otherId, otherId),
    render(memberId, memberId, true),
  ]) {
    expect(html).not.toContain('was confirmed');
    expect(html).toContain('The report references');
    expect(html).toContain('/members/');
  }
});

it('separates rejection from a note or an unknown value', () => {
  expect(render('rejected', null)).toContain('The proposed member match was rejected.');
  expect(render('No reply received', null)).toContain('>No reply received</blockquote>');
});
