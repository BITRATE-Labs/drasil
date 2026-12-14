import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import {
  currentProtocol,
  emptyProtocolState,
  type ProtocolState,
} from '@drasil/application/protocols';
import { createPractice, practiceEditor } from '../practice/practice';
import { ProtocolEditor } from './ProtocolEditor';
import { Comparison, Clarification, AnsweredDetails } from './ProtocolReview';
import { editorRequest } from './editorRequest';

const restore = 'Restore access after a clean check.';

it('offers the manual baseline after first activation and rehearses a return to version zero', async () => {
  let state = emptyProtocolState(createPractice().state.guildId);
  const editor = () =>
    practiceEditor(state, (next) => {
      state = next;
    });
  expect(renderToStaticMarkup(<ProtocolEditor {...editor()} scope="server" />)).not.toContain(
    'Previous versions'
  );
  const proposal = await editor().compare({ text: restore }, 0);
  if (proposal.kind !== 'comparison') throw new Error('Expected an initial draft');
  await editor().activate(await editor().rehearse(proposal.draft), 0);
  expect(editor().history.map((entry) => entry.revision)).toEqual([1]);
  const html = renderToStaticMarkup(<ProtocolEditor {...editor()} scope="server" />);
  expect(html).toContain('Compare version 0');
  expect(html).toContain('Staff handle trap roles manually.');
  const back = await editor().compare({ kind: 'rollback', revision: 0 }, 1);
  if (back.kind !== 'comparison') throw new Error('Expected a manual rollback');
  const rehearsal = await editor().rehearse(back.draft);
  expect(editor().current.rule.trap).toBe('restore');
  await editor().activate(rehearsal, 1);
  expect(editor().current).toMatchObject({
    revision: 2,
    rule: { trap: 'manual', advertising: null, guidance: '' },
  });
});

it('edits just one answer after comparing a disambiguated channel without losing other answers', async () => {
  const { editor, current } = setup();
  const { channels, compare } = editor();
  const [first, second] = channels.filter((entry) => entry.name === 'gallery');
  const request = {
    text: 'Allow advertising in #gallery.',
    channelId: second.id,
    invitedReplies: 'review' as const,
    repeat: { count: 3, windowMinutes: 45 },
  };
  const original = await compare(request, current().revision);
  if (original.kind !== 'comparison') throw new Error('Expected a comparison');
  const form = new FormData();
  form.set('count', '2');
  form.set('minutes', '45');
  const edited = editorRequest('rule', request.text, request, form);
  expect(edited).toEqual({ ...request, repeat: { count: 2, windowMinutes: 45 } });
  const result = await compare(edited, current().revision);
  if (result.kind !== 'comparison') throw new Error('Prior choices should carry forward');
  expect(result.draft.rule.advertising).toEqual({
    channelId: second.id,
    invitedReplies: 'review',
    repeat: { count: 2, windowMinutes: 45 },
  });
  const html = renderToStaticMarkup(<AnsweredDetails request={edited} channels={channels} />);
  expect(html).toContain('name="channelId"');
  expect(html).toContain('value="' + second.id + '" selected=""');
  expect(html).toContain('value="review" selected=""');
  expect(html).toContain('name="count" value="2"');
  expect(html).toContain('name="minutes" value="45"');
  form.set('channelId', first.id);
  form.set('invitedReplies', 'allow');
  expect(editorRequest('rule', request.text, edited, form)).toEqual({
    ...edited,
    channelId: first.id,
    invitedReplies: 'allow',
  });
  expect(editorRequest('rule', restore, edited, form)).toEqual({ text: restore });
  expect(editorRequest('guidance', 'Check for context.', edited, form)).toEqual({
    text: 'Guidance: Check for context.',
  });
});

function setup() {
  let state = createPractice().state;
  const editor = () =>
    practiceEditor(state, (next: ProtocolState) => {
      state = next;
    });
  return { editor, current: () => currentProtocol(state) };
}

it('offers editable examples and a separate assessment guidance field, keeping answers scoped to the instruction', () => {
  const { editor } = setup();
  const html = renderToStaticMarkup(<ProtocolEditor {...editor()} />);
  for (const part of [restore, 'Compare', 'Guidance', '#self-promo']) expect(html).toContain(part);
  const previous = { text: 'Allow advertising in #self-promo', invitedReplies: 'review' as const };
  expect(editorRequest('rule', previous.text, previous)).toEqual(previous);
  expect(editorRequest('rule', restore, previous)).toEqual({ text: restore });
  expect(editorRequest('guidance', 'Check invitations.', previous)).toEqual({
    text: 'Guidance: Check invitations.',
  });
});

it('compares one changed clean pass in five, rehearses, accepts, then rehearses a rollback separately', async () => {
  const { editor, current } = setup();
  const first = editor();
  const result = await first.compare({ text: restore }, current().revision);
  if (result.kind !== 'comparison') throw new Error('Expected a draft');
  const html = renderToStaticMarkup(
    <Comparison comparison={result.comparison} channels={first.channels} />
  );
  expect(html).toContain('1 of 5');
  expect(html).toContain('Check passed, another report open');
  expect(html).toContain('Restore access');
  const rehearsal = await first.rehearse(result.draft);
  expect(current().rule.trap).toBe('staff');
  await first.activate(rehearsal, first.current.revision);
  expect(current().rule.trap).toBe('restore');
  const second = editor();
  await expect(second.rehearse(result.draft)).rejects.toThrow(/changed/);
  const back = await second.compare(
    { kind: 'rollback', revision: first.current.revision },
    current().revision
  );
  if (back.kind !== 'comparison') throw new Error('Expected a rollback');
  expect(current().rule.trap).toBe('restore');
  await second.activate(await second.rehearse(back.draft), current().revision);
  expect(current().rule.trap).toBe('staff');
  expect(editor().history).toHaveLength(3);
});

it('asks one question at a time and keeps the channel and invitations when tightening the limit', async () => {
  const { editor, current } = setup();
  const { compare, channels } = editor();
  const request = { text: 'Allow advertising in #self-promo' };
  const invitation = await compare(request, current().revision);
  if (invitation.kind !== 'question') throw new Error('Expected a question');
  expect(invitation.field).toBe('invitedReplies');
  const html = renderToStaticMarkup(
    <Clarification
      question={invitation}
      request={request}
      channels={channels}
      current={current().rule}
      onAnswer={() => {}}
    />
  );
  expect(html).toContain(invitation.question);
  expect(html).not.toContain('minutes');
  const answer = { ...request, invitedReplies: 'allow' as const };
  expect(await compare(answer, current().revision)).toMatchObject({
    kind: 'question',
    field: 'repeat',
  });
  const proposal = await compare(
    { ...answer, repeat: { count: 3, windowMinutes: 30 } },
    current().revision
  );
  if (proposal.kind !== 'comparison') throw new Error('Expected advertising draft');
  const examples = renderToStaticMarkup(
    <Comparison comparison={proposal.comparison} channels={channels} />
  );
  expect(examples).toContain('Existing handling');
  expect(examples).toContain('How this rule handles 4 examples');
  expect(examples).not.toContain('outcomes would change');
  await editor().activate(await editor().rehearse(proposal.draft), current().revision);
  const next = editor();
  const lower = { text: 'Be stricter about repeat pitches' };
  expect(await next.compare(lower, current().revision)).toMatchObject({
    kind: 'question',
    field: 'repeat',
  });
  const revised = await next.compare(
    { ...lower, repeat: { count: 2, windowMinutes: 30 } },
    current().revision
  );
  if (revised.kind !== 'comparison') throw new Error('Expected repeat draft');
  expect(revised.comparison.changes.map((change) => change.field)).toEqual(['repeat']);
  const summary = renderToStaticMarkup(
    <Comparison comparison={revised.comparison} channels={channels} />
  );
  expect(summary).toContain('2 pitches in 30 minutes');
  expect(revised.draft.rule.advertising).toEqual({
    ...current().rule.advertising,
    repeat: { count: 2, windowMinutes: 30 },
  });
});

it('keeps unsupported instructions distinct from guidance and discloses the fixed sample classifications', async () => {
  const { editor, current } = setup();
  const { compare, channels } = editor();
  const text = 'Look for explicit invitations.';
  expect(await compare({ text }, current().revision)).toMatchObject({ kind: 'unsupported' });
  const result = await compare(editorRequest('guidance', text), current().revision);
  if (result.kind !== 'comparison') throw new Error('Expected a guidance draft');
  expect(result.draft.rule.guidance).toBe(text);
  expect(
    renderToStaticMarkup(<Comparison comparison={result.comparison} channels={channels} />)
  ).toContain('fixed');
});

it('only offers matching duplicate channels, retains the selection across the invitation and threshold prompts, and permits revision', async () => {
  const { editor, current } = setup();
  const { compare, channels } = editor();
  const request = { text: 'Allow advertising in #gallery.' };
  const which = await compare(request, current().revision);
  if (which.kind !== 'question') throw new Error('Expected a channel choice');
  expect(which.field).toBe('channelId');
  const html = renderToStaticMarkup(
    <Clarification
      question={which}
      request={request}
      channels={[...channels, { id: '920000000000000032', name: 'advertising' }]}
      current={current().rule}
      onAnswer={() => {}}
    />
  );
  const gallery = channels.filter((channel) => channel.name === 'gallery');
  for (const entry of gallery) expect(html).toContain(entry.id);
  expect(html).not.toContain('general');
  expect(html).not.toContain('#advertising');
  const selected = { ...request, channelId: gallery[1].id };
  expect(await compare(selected, current().revision)).toMatchObject({
    kind: 'question',
    field: 'invitedReplies',
  });
  const partial = { ...selected, invitedReplies: 'review' as const };
  const threshold = await compare(partial, current().revision);
  if (threshold.kind !== 'question') throw new Error('Expected a limit');
  const form = renderToStaticMarkup(
    <Clarification
      question={threshold}
      request={partial}
      channels={channels}
      current={current().rule}
      onAnswer={() => {}}
    />
  );
  expect(form).toContain(gallery[1].id);
  expect(form).toContain('Send invited replies to staff');
  expect(form).toContain('Time window (minutes)');
  const result = await compare(
    { ...partial, repeat: { count: 4, windowMinutes: 30 } },
    current().revision
  );
  if (result.kind !== 'comparison') throw new Error('Expected a draft');
  expect(result.draft.rule.advertising).toMatchObject({
    channelId: gallery[1].id,
    invitedReplies: 'review',
  });
  expect(editorRequest('rule', 'Send a check for trap-role cases.', partial)).toEqual({
    text: 'Send a check for trap-role cases.',
  });
});

it('keeps a failed comparison separate from earlier acceptance and checks the expected revision', async () => {
  const { editor, current } = setup();
  const { compare } = editor();
  await expect(
    compare({ text: 'Send clean passes to staff.' }, current().revision)
  ).rejects.toThrow('already active');
  await expect(compare({ text: restore }, 0)).rejects.toThrow('changed');
  const change = await compare({ text: restore }, current().revision);
  if (change.kind !== 'comparison') throw new Error('Expected a draft');
  const rehearsed = await editor().rehearse(change.draft);
  await expect(editor().activate(rehearsed, 0)).rejects.toThrow(/latest/);
  expect(current().rule.trap).toBe('staff');
});

it('summarizes the threshold without implying the channel exception was removed', async () => {
  const { editor, current } = setup();
  const start = editor();
  const proposal = await start.compare(
    {
      text: 'Allow advertising in #self-promo',
      invitedReplies: 'allow',
      repeat: { count: 3, windowMinutes: 30 },
    },
    current().revision
  );
  if (proposal.kind !== 'comparison') throw new Error('Expected a draft');
  await start.activate(await start.rehearse(proposal.draft), 1);
  const revised = editor();
  const stricter = await revised.compare(
    { text: 'Flag 2 pitches in 30 minutes' },
    current().revision
  );
  if (stricter.kind !== 'comparison') throw new Error('Expected a draft');
  const html = renderToStaticMarkup(
    <Comparison comparison={stricter.comparison} channels={revised.channels} />
  );
  expect(html).toContain('The permitted channel and invitation rule stay the same.');
  expect(html).toContain('1 of 4 outcomes would change');
});

it('does not claim to know the outcome of manual cases', async () => {
  const { editor, current } = setup();
  const first = editor();
  const manual = await first.compare(
    { text: 'Handle trap-role cases manually.' },
    current().revision
  );
  if (manual.kind !== 'comparison') throw new Error('Expected a comparison');
  const html = renderToStaticMarkup(
    <Comparison comparison={manual.comparison} channels={first.channels} />
  );
  expect(html).toContain('How this rule handles 5 examples');
  expect(html).toContain('Manual handling');
  expect(html).not.toContain('outcomes would change');
});

it('offers a longer window when a repeat rule already uses the smallest pitch count', async () => {
  const { editor, current } = setup();
  const first = editor();
  const proposal = await first.compare(
    {
      text: 'Allow advertising in #self-promo',
      invitedReplies: 'allow',
      repeat: { count: 2, windowMinutes: 30 },
    },
    current().revision
  );
  if (proposal.kind !== 'comparison') throw new Error('Expected a draft');
  await first.activate(await first.rehearse(proposal.draft), current().revision);
  const next = editor();
  const request = { text: 'Be stricter about repeat pitches.' };
  const question = await next.compare(request, current().revision);
  if (question.kind !== 'question') throw new Error('Expected a question');
  const html = renderToStaticMarkup(
    <Clarification
      question={question}
      request={request}
      current={current().rule}
      channels={next.channels}
      onAnswer={() => {}}
    />
  );
  expect(html).toContain('name="minutes" value="60"');
  const editorHtml = renderToStaticMarkup(<ProtocolEditor {...next} initialText={request.text} />);
  expect(editorHtml).toContain('Flag 2 pitches in 60 minutes');
  expect(editorHtml).not.toContain('Flag 2 pitches in 30 minutes');
});
