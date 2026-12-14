import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { moderationReasonFormCopy } from '@drasil/application/protocols';
import PracticePage from '../../app/practice/page';
import { PracticeDialog } from './PracticeDialog';
import {
  createPractice,
  decideCase,
  practiceReviews,
  practiceEditor,
  ruleEntry,
  futureCase,
} from './practice';
import { ProtocolEditor, type EditorRequest } from '../protocols/ProtocolEditor';

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('404');
  },
}));
afterEach(() => vi.unstubAllEnvs());

it.each([
  ['production', 'true'],
  ['test', 'true'],
  ['development', undefined],
  ['development', 'false'],
])('hides practice in %s with sandbox %s', (environment, flag) => {
  vi.stubEnv('NODE_ENV', environment);
  vi.stubEnv('DRASIL_SANDBOX', flag);
  expect(PracticePage).toThrow('404');
});

it('offers one next case, the alternate server policy and a rule correction without login', () => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('DRASIL_SANDBOX', 'true');
  const html = renderToStaticMarkup(PracticePage());
  for (const part of [
    '/brand/drasil-tree.png',
    'Practice',
    '3 need review',
    '1 waiting',
    'Check passed',
    'Restore access',
    'Ban',
    'Kick',
    'Reason required',
    'Change this rule',
    'Start over',
  ]) {
    expect(html).toContain(part);
  }
  expect(html).not.toMatch(/\/api\/|\/admin\/|sign in/i);
});

it('keeps evidence visible while the practice controls wait for hydration', () => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('DRASIL_SANDBOX', 'true');
  const html = renderToStaticMarkup(PracticePage());
  expect(html).toContain('River Fern');
  expect(html).toContain('I picked the wrong role');
  expect(html).toContain('Preparing practice controls');
  expect(html).toMatch(/<main [^>]*aria-busy="true"/);
  for (const label of ['Ban', 'Kick', 'Restore access', 'Start over', 'Change this rule']) {
    expect(html).toMatch(new RegExp('<button [^>]*disabled=""[^>]*>' + label + '</button>'));
  }
});

it.each(['ban', 'kick'] as const)(
  'renders the shared %s form as the final step for either policy',
  (action) => {
    const { actionable } = practiceReviews(createPractice());
    for (const { item } of [actionable[0], actionable[2]]) {
      const copy = moderationReasonFormCopy({
        source: 'case',
        action,
        reasonRequired: item.reasonRequired,
      });
      const html = renderToStaticMarkup(
        <PracticeDialog item={item} action={action} onCancel={vi.fn()} onSubmit={vi.fn()} />
      );
      for (const text of [
        item.name,
        item.id,
        copy.title,
        copy.label,
        copy.prompt,
        copy.effect,
        'Cancel',
        'Submit',
      ])
        expect(html).toContain(text);
      expect(html).toContain('maxLength="' + copy.maxLength + '"');
      expect(html.includes('required=""')).toBe(item.reasonRequired);
      expect(html).not.toContain('checkbox');
    }
  }
);

it('moves to fresh evidence once, preserves the decision, and resets the local queue', () => {
  const start = createPractice();
  const { actionable, waiting } = practiceReviews(start);
  expect(actionable.map(({ reason }) => reason)).toEqual(['reply', 'evidence', 'decision']);
  expect(waiting).toHaveLength(1);
  const first = actionable[0].item;
  const next = decideCase(start, first.id, 'restore');
  expect(next.decisions).toHaveLength(1);
  expect(practiceReviews(next).actionable[0].item).toEqual(actionable[1].item);
  expect(decideCase(next, first.id, 'ban')).toBe(next);
  expect(decideCase(next, waiting[0].item.id, 'ban')).toBe(next);
  expect(createPractice()).toEqual(start);
});

it('allows an optional blank, rejects required whitespace, retains an edited reason and supports follow-up', () => {
  const start = createPractice();
  const { actionable } = practiceReviews(start);
  const [first, second, third] = actionable.map(({ item }) => item);
  const next = decideCase(start, first.id, 'kick', '');
  expect(next.decisions[0].action).toBe('kick');
  expect(decideCase(next, third.id, 'ban', '    ')).toBe(next);
  const after = decideCase(next, third.id, 'ban', '  Repeated pitch  ');
  expect(after.decisions[1].reason).toBe('Repeated pitch');
  const done = decideCase(after, second.id, 'followUp');
  expect(practiceReviews(done).actionable).toHaveLength(0);
  expect(practiceReviews(done).waiting).toHaveLength(2);
});

it('starts from the applicable exercise without treating a payment report as a clean pass', () => {
  const start = createPractice();
  const editor = practiceEditor(start.state, () => {});
  const [pass, report, pitches] = practiceReviews(start).actionable.map(({ item }) => item);
  expect(ruleEntry(pass, editor.current.rule).prompt).toContain('clean check');
  const payment = ruleEntry(report, editor.current.rule);
  expect(payment.action).toBe('Review rules');
  expect(payment.prompt).toContain('report');
  expect(payment.initialText).toBe('');
  const ads = ruleEntry(pitches, editor.current.rule);
  expect(ads.prompt).toContain('pitches');
  const html = renderToStaticMarkup(<ProtocolEditor {...editor} initialText={ads.initialText} />);
  expect(html).toContain('Allow advertising in #self-promo.');
  expect(html).not.toContain('Restore access after a clean check.</textarea>');
});

it('evaluates a fresh case after activation and rollback without changing the original cases or decisions', async () => {
  const initial = createPractice();
  const [pass, report] = practiceReviews(initial).actionable.map(({ item }) => item);
  let practice = decideCase(initial, report.id, 'kick', 'Requested a second payment');
  const history = practice.decisions;
  const original = practice.cases;
  const editor = () =>
    practiceEditor(practice.state, (state) => {
      practice = { ...practice, state };
    });
  async function publish(input: EditorRequest) {
    const controller = editor();
    const result = await controller.compare(input, controller.current.revision);
    if (result.kind !== 'comparison') throw new Error('Expected draft');
    await controller.activate(await controller.rehearse(result.draft), controller.current.revision);
  }
  expect(futureCase(practice.state)).toBeNull();
  await publish({ text: 'Restore access after a clean check.' });
  expect(futureCase(practice.state)?.decision.outcome).toBe('restore');
  expect(futureCase(practice.state)?.name).not.toBe(pass.name);
  await publish({ kind: 'rollback', revision: 1 });
  expect(futureCase(practice.state)?.decision.outcome).toBe('staff');
  await publish({
    text: 'Allow advertising in #self-promo.',
    invitedReplies: 'allow',
    repeat: { count: 3, windowMinutes: 30 },
  });
  expect(futureCase(practice.state)?.decision.outcome).toBe('allow');
  const adEntry = ruleEntry(practiceReviews(initial).actionable[2].item, editor().current.rule);
  expect(adEntry.initialText).toBe('Be stricter about repeat pitches.');
  await publish({ text: 'Flag 2 pitches in 30 minutes.' });
  expect(futureCase(practice.state)?.decision.outcome).toBe('staff');
  expect(futureCase(practice.state)?.decision.reason).toContain('2 distinct pitches');
  expect(practice.decisions).toEqual(history);
  expect(practice.cases).toEqual(original);
  expect(pass.context).toContain('Staff decide');
});
