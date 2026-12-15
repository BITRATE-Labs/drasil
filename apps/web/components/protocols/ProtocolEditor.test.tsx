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

it('shows the server rollback consequence throughout comparison and rehearsal', () => {
  const advertisingNotice = 'A promotion can automatically restrict the member or kick them.';
  const html = renderToStaticMarkup(
    <Comparison
      channels={[]}
      comparison={{
        changes: [
          {
            field: 'advertisingMode',
            before: 'Staff review only',
            after: 'Server message settings',
          },
        ],
        examples: [],
        advertisingNotice,
      }}
    />
  );
  expect(html).toContain(advertisingNotice);
});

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
  expect(html).toContain('missing access role');
  expect(html).toContain('quarantine');
  expect(html).toContain('uncertain');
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
  for (const entry of gallery) {
    expect(html).toContain('#gallery (' + entry.category + ')');
    expect(html).not.toContain(entry.id);
  }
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
  expect(form).toContain('#gallery (Photography)');
  expect(form).not.toContain(gallery[1].id);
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
  const specific = renderToStaticMarkup(
    <ProtocolEditor {...next} initialText="Flag 3 pitches in 15 minutes." />
  );
  expect(specific).not.toContain('Flag 2 pitches in 60 minutes');
});

it('keeps an unsupported sentence intact alongside choices that apply to the current rule', async () => {
  const { editor, current } = setup();
  const text = '  If they pass the check, restore access. Ignore other reports.  ';
  const first = editor();
  expect(await first.compare(editorRequest('rule', text), current().revision)).toMatchObject({
    kind: 'unsupported',
  });
  const html = renderToStaticMarkup(
    <ProtocolEditor {...first} scope="server" initialText={text} />
  );
  expect(html).toContain(text);
  expect(html).toContain('Choose a change');
  expect(html).toContain('Stop sending checks for trap role cases.');
  expect(html).toContain('Choose an advertising channel.');
  expect(html).not.toContain('Allow advertising in #self-promo.');
  expect(html).not.toContain('Be stricter about repeat pitches.');
  expect(html).not.toContain('Allow invited replies.');
  expect(html).not.toContain('Activate for this server');
});

it('uses the same visible channel choices for clarification and revision, including exact Unicode names', () => {
  const { current } = setup();
  const channels = ['🎨-art', 'art-紹介', 'art-紹介', 'art', 'art and #more'].map(
    (name, index) => ({ name, id: '91000000000000000' + (index + 1) })
  );
  const question = {
    kind: 'question' as const,
    field: 'channelId' as const,
    question: 'Which channel?',
  };
  for (const [text, indices] of [
    ['Allow advertising in #art-紹介.', [1, 2]],
    ['Choose an advertising channel.', [0, 1, 2, 3, 4]],
  ] as const) {
    const request = { text };
    const html = renderToStaticMarkup(
      <Clarification
        question={question}
        current={current().rule}
        channels={channels}
        request={request}
        onAnswer={() => {}}
      />
    );
    const revised = renderToStaticMarkup(
      <AnsweredDetails request={{ text, channelId: channels[2].id }} channels={channels} />
    );
    for (const [index, channel] of channels.entries()) {
      expect(revised.includes('value="' + channel.id + '"')).toBe(
        indices.some((value) => value === index)
      );
      if (indices.some((value) => value === index)) expect(html).toContain('#' + channel.name);
      else expect(html).not.toContain('#' + channel.name + '<');
    }
    expect(html).toContain(channels[1].id);
    expect(html).toContain(channels[2].id);
  }
});

it('shows both effects of a narrower count and window through practice comparison and activation', async () => {
  const { editor, current } = setup();
  const first = editor();
  const ads = await first.compare(
    {
      text: 'Allow advertising in #self-promo.',
      invitedReplies: 'allow',
      repeat: { count: 3, windowMinutes: 30 },
    },
    1
  );
  if (ads.kind !== 'comparison') throw new Error('Expected an advertising draft');
  await first.activate(await first.rehearse(ads.draft), 1);
  const next = editor();
  const revised = await next.compare({ text: 'Flag 2 pitches in 15 minutes.' }, 2);
  if (revised.kind !== 'comparison') throw new Error('Expected a new limit');
  const html = renderToStaticMarkup(
    <Comparison comparison={revised.comparison} channels={next.channels} />
  );
  expect(html).toContain('2 of 5 outcomes would change');
  expect(html).toContain('including this post');
  expect(html).toContain('20 and 25 minutes ago');
  expect(html).toContain('Earlier alerts stay open.');
  expect(current().rule.advertising?.repeat).toEqual({ count: 3, windowMinutes: 30 });
  const rehearsal = await next.rehearse(revised.draft);
  expect(rehearsal.outcomes.filter((row) => row.before !== row.after)).toEqual([
    { id: 'repeated', before: 'allow', after: 'staff' },
    { id: 'spaced', before: 'staff', after: 'allow' },
  ]);
  await next.activate(rehearsal, 2);
  expect(current().rule.advertising?.repeat).toEqual({ count: 2, windowMinutes: 15 });
  const replies = await editor().compare({ text: 'Send invited replies to staff.' }, 3);
  if (replies.kind !== 'comparison') throw new Error('Expected an invited reply edit');
  expect(replies.comparison.changes).toEqual([
    { field: 'invitedReplies', before: 'allow', after: 'review' },
  ]);
  expect(replies.draft.rule.advertising?.repeat).toEqual({ count: 2, windowMinutes: 15 });
});

it('can ask for a missing pass decision and preview a staff-only fallback without changing access', async () => {
  const { editor, current } = setup();
  const text = 'Check members who pick the trap role.';
  expect(await editor().compare({ text }, 1)).toMatchObject({ kind: 'question', field: 'pass' });
  const pass = await editor().compare({ text, pass: 'restore' }, 1);
  if (pass.kind !== 'comparison') throw new Error('Expected a pass decision');
  expect(
    pass.comparison.examples.find((example) => example.id === 'concurrent-report')?.after.outcome
  ).toBe('staff');
  const manual = await editor().compare({ text: 'Stop sending checks for trap role cases.' }, 1);
  if (manual.kind !== 'comparison') throw new Error('Expected manual handling');
  expect(manual.comparison.changes).toEqual([{ field: 'trap', before: 'staff', after: 'manual' }]);
  expect(current().rule.trap).toBe('staff');
});

it('offers an editable count and window at the strictest limit without proposing an impossible change', async () => {
  const { editor, current } = setup();
  const first = editor();
  const ads = await first.compare(
    {
      text: 'Allow advertising in #self-promo.',
      invitedReplies: 'review',
      repeat: { count: 2, windowMinutes: 43200 },
    },
    1
  );
  if (ads.kind !== 'comparison') throw new Error('Expected an advertising draft');
  await first.activate(await first.rehearse(ads.draft), 1);
  const active = editor();
  const request = { text: 'Change the repeat limit.' };
  const html = renderToStaticMarkup(
    <ProtocolEditor {...active} initialText="Be stricter about repeat pitches." />
  );
  expect(html).not.toContain('Be stricter about repeat pitches.');
  expect(html).toContain(request.text);
  const question = await active.compare(request, 2);
  if (question.kind !== 'question') throw new Error('Expected a limit question');
  const fields = renderToStaticMarkup(
    <Clarification
      question={question}
      current={current().rule}
      channels={active.channels}
      request={request}
      onAnswer={() => {}}
    />
  );
  expect(fields).toContain('name="count" value="2"');
  expect(fields).toContain('name="minutes" value="43200"');
  const next = await active.compare({ ...request, repeat: { count: 3, windowMinutes: 30 } }, 2);
  if (next.kind !== 'comparison') throw new Error('Expected a threshold edit');
  expect(next.comparison.changes.map(({ field }) => field)).toEqual(['repeat']);
});

it('requires a new choice if a previously selected duplicate channel has disappeared', () => {
  const { editor } = setup();
  const gallery = editor().channels.filter(({ name }) => name === 'gallery');
  const request = { text: 'Allow advertising in #gallery.', channelId: gallery[1].id };
  const html = renderToStaticMarkup(<AnsweredDetails request={request} channels={[gallery[0]]} />);
  expect(html).toContain('Choose a channel');
  expect(html).not.toContain('value="' + gallery[0].id + '" selected');
  expect(
    renderToStaticMarkup(<ProtocolEditor {...editor()} scope="server" channels={[]} />)
  ).not.toContain('Choose an advertising channel.');
});
it('replaces a stale repeat suggestion with an applicable next choice after a practice rollback', async () => {
  const { editor, current } = setup();
  const start = editor();
  const request = {
    text: 'Allow advertising in #self-promo.',
    invitedReplies: 'review' as const,
    repeat: { count: 3, windowMinutes: 30 },
  };
  const first = await start.compare(request, 1);
  if (first.kind !== 'comparison') throw new Error('Expected an advertising draft');
  await start.activate(await start.rehearse(first.draft), 1);
  const withAds = editor();
  const label = 'Be stricter about repeat pitches.';
  expect(renderToStaticMarkup(<ProtocolEditor {...withAds} initialText={label} />)).toContain(
    label
  );
  const rollback = await withAds.compare({ kind: 'rollback', revision: 1 }, 2);
  if (rollback.kind !== 'comparison') throw new Error('Expected a rollback');
  await withAds.activate(await withAds.rehearse(rollback.draft), 2);
  const next = editor();
  const html = renderToStaticMarkup(<ProtocolEditor {...next} initialText={label} />);
  expect(html).not.toContain(label);
  const text = /<textarea[^>]*>([^<]+)<\/textarea>/.exec(html)?.[1];
  if (!text) throw new Error('Expected an applicable choice');
  expect(await next.compare({ text }, current().revision)).toMatchObject({
    kind: 'question',
    field: 'invitedReplies',
  });
});
