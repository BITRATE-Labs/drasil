import {
  activateProtocol,
  compareProtocol,
  currentProtocol,
  draftProtocol,
  emptyProtocolState,
  evaluateTrapRole,
  protocolStateSchema,
  replayProtocol,
  rehearseProtocol,
  resolveProtocolEdit,
  type ProtocolEdit,
  type ProtocolState,
} from '../index';

const guildId = '910000000000000001';
const channelId = '910000000000000002';
const channels = [{ id: channelId, name: 'self-promo' }];
const admin = {
  guildId,
  userId: '910000000000000003',
  authority: 'admin' as const,
  channels,
  trapReady: true,
};
const staff = { ...admin, userId: '910000000000000004', authority: 'staff' as const };
const trap = { kind: 'trap', mode: 'staff' } as const;
const repeat = { count: 3, windowMinutes: 30 };
const advertising = { kind: 'advertising', channelId, invitedReplies: 'allow', repeat } as const;

function publish(state: ProtocolState, edit: ProtocolEdit): ProtocolState {
  const draft = draftProtocol(state, edit, staff);
  const rehearsal = rehearseProtocol(state, draft, admin);
  return activateProtocol(state, rehearsal, admin, currentProtocol(state).revision);
}

describe('protocol lifecycle', () => {
  it('preserves other decisions and keeps completed changes replayable after JSON persistence and rollback', () => {
    const first = publish(emptyProtocolState(guildId), trap);
    const second = publish(first, advertising);
    const edited = publish(second, {
      kind: 'guidance',
      text: 'Check whether the offer names the requested medium.',
    });
    const revised = publish(edited, { kind: 'repeat', count: 2, windowMinutes: 30 });
    expect(currentProtocol(revised)).toMatchObject({
      revision: 4,
      rule: {
        trap: 'staff',
        guidance: 'Check whether the offer names the requested medium.',
        advertising: {
          channelId,
          invitedReplies: 'allow',
          repeat: { count: 2, windowMinutes: 30 },
        },
      },
    });
    const restored = publish(protocolStateSchema.parse(JSON.parse(JSON.stringify(revised))), {
      kind: 'rollback',
      revision: 3,
    });
    expect(currentProtocol(restored)).toEqual({ ...currentProtocol(edited), revision: 5 });
    expect(restored.history[4]).toMatchObject({
      authorId: staff.userId,
      activatedBy: admin.userId,
      rehearsedBy: admin.userId,
      edit: { kind: 'rollback', revision: 3 },
      exampleSet: 'v1',
    });
    expect(restored.history[3]).toEqual(revised.history[3]);
    expect(currentProtocol(first).rule.advertising).toBeNull();
    const manual = publish(restored, { kind: 'manualAdvertising' });
    expect(currentProtocol(manual).rule).toMatchObject({
      trap: 'staff',
      advertising: null,
      manualAdvertising: true,
    });
    expect(
      replayProtocol(manual, currentProtocol(manual).revision).examples.find(
        (e) => e.id === 'portfolio'
      )?.after.outcome
    ).toBe('staff');
    const resumed = publish(manual, advertising);
    expect(currentProtocol(resumed).rule.manualAdvertising).toBeUndefined();
    const back = publish(resumed, { kind: 'rollback', revision: currentProtocol(manual).revision });
    expect(currentProtocol(back).rule.manualAdvertising).toBe(true);
    const reset = publish(back, { kind: 'rollback', revision: 0 });
    expect(currentProtocol(reset).rule.manualAdvertising).toBeUndefined();
  });
  it('requires a separate rehearsal, matching scope, active authority and the exact expected revision', () => {
    const state = emptyProtocolState(guildId);
    const draft = draftProtocol(state, trap, staff);
    const rehearsal = rehearseProtocol(state, draft, staff);
    expect(currentProtocol(state).revision).toBe(0);
    expect(() => activateProtocol(state, draft as never, admin, 0)).toThrow();
    expect(() => activateProtocol(state, rehearsal, staff, 0)).toThrow();
    expect(() => activateProtocol(state, rehearsal, { ...admin, guildId: channelId }, 0)).toThrow();
    expect(() => activateProtocol(state, rehearsal, { ...admin, trapReady: false }, 0)).toThrow();
    expect(() => activateProtocol(state, rehearsal, admin, 1)).toThrow();
    expect(() => rehearseProtocol(state, draft, { ...staff, authority: 'none' })).toThrow();
    expect(() => draftProtocol(state, trap, { ...staff, authority: 'none' })).toThrow();
    const newer = publish(state, advertising);
    expect(() => rehearseProtocol(newer, draft, staff)).toThrow();
    expect(() => activateProtocol(newer, rehearsal, admin, 1)).toThrow();
    expect(() => activateProtocol(newer, rehearsal, admin, 0)).toThrow();
  });
  it('rejects foreign channels, changed rules, invented example outcomes and invalid versions', () => {
    const state = emptyProtocolState(guildId);
    expect(() => draftProtocol(state, advertising, { ...staff, channels: [] })).toThrow();
    const draft = draftProtocol(state, advertising, staff);
    const rehearsal = rehearseProtocol(state, draft, staff);
    expect(() => activateProtocol(state, rehearsal, { ...admin, channels: [] }, 0)).toThrow();
    expect(() =>
      activateProtocol(
        state,
        { ...rehearsal, rule: { ...rehearsal.rule, trap: 'restore' } },
        admin,
        0
      )
    ).toThrow();
    expect(() =>
      activateProtocol(state, { ...rehearsal, examples: [] } as never, admin, 0)
    ).toThrow();
    const forged = {
      ...rehearsal,
      outcomes: rehearsal.outcomes.map((row) => ({ ...row, after: 'ban' })),
    };
    expect(() => activateProtocol(state, forged, admin, 0)).toThrow();
    expect(protocolStateSchema.safeParse({ ...state, version: 2 }).success).toBe(false);
    const invalid = { ...state, version: 2 } as never;
    expect(evaluateTrapRole(invalid, {} as never).outcome).toBe('staff');
  });
  it.each([
    { kind: 'trap', mode: 'ban' },
    { ...trap, ignoreReports: true },
    { ...advertising, channelId: 'self-promo' },
    { kind: 'guidance', text: 'x'.repeat(501) },
    { kind: 'rollback', revision: 8 },
    { ...advertising, repeat: { count: 1, windowMinutes: 10 } },
    { ...advertising, repeat: { count: 2.1, windowMinutes: 10 } },
    { ...advertising, repeat: { count: 21, windowMinutes: 10 } },
    { ...advertising, repeat: { count: 2, windowMinutes: 0 } },
    { ...advertising, repeat: { count: 2, windowMinutes: 43201 } },
    { kind: 'repeat', count: 3, windowMinutes: 10 },
  ])('rejects unsafe or incomplete edits %p', (edit) => {
    const state = emptyProtocolState(guildId);
    expect(() => draftProtocol(state, edit as ProtocolEdit, staff)).toThrow();
  });
  function fullHistory(): ProtocolState {
    let state = publish(emptyProtocolState(guildId), trap);
    for (let revision = 2; revision <= 10; revision++) {
      state = publish(state, { kind: 'guidance', text: 'Example ' + revision });
    }
    return state;
  }

  it('checks the first evicted rollback target against the retained base', () => {
    const rolled = publish(fullHistory(), { kind: 'rollback', revision: 1 });
    expect(currentProtocol(rolled)).toMatchObject({
      revision: 11,
      rule: { trap: 'staff', guidance: '' },
    });
    const corrupted = structuredClone(rolled);
    corrupted.history[9].rule.trap = 'restore';
    expect(protocolStateSchema.safeParse(corrupted).success).toBe(false);
  });

  it('replays a genuine rollback after its target ages out but rejects impossible distances', () => {
    const rolled = publish(fullHistory(), { kind: 'rollback', revision: 1 });
    const original = replayProtocol(rolled, 11);
    const next = publish(rolled, { kind: 'guidance', text: 'Later guidance' });
    expect(replayProtocol(next, 11)).toEqual(original);
    const reset = publish(next, { kind: 'rollback', revision: 0 });
    expect(currentProtocol(reset)).toMatchObject({
      revision: 13,
      rule: { trap: 'manual', guidance: '' },
    });

    const corrupted = structuredClone(next);
    corrupted.history[9].edit = { kind: 'rollback', revision: 1 };
    expect(protocolStateSchema.safeParse(corrupted).success).toBe(false);
  });

  it('rejects a no-op rollback even after its target has aged out', () => {
    const rolled = publish(fullHistory(), { kind: 'rollback', revision: 1 });
    const next = publish(rolled, { kind: 'guidance', text: 'Later guidance' });
    const corrupted = structuredClone(next);
    corrupted.history[8].rule = corrupted.history[7].rule;
    expect(protocolStateSchema.safeParse(corrupted).success).toBe(false);
  });
  it('keeps rollbacks to the same expired revision consistent', () => {
    let state = publish(emptyProtocolState(guildId), trap);
    for (let revision = 2; revision <= 12; revision++) {
      state = publish(
        state,
        revision === 4 || revision === 6
          ? { kind: 'rollback', revision: 1 }
          : { kind: 'guidance', text: 'Example ' + revision }
      );
    }
    expect(replayProtocol(state, 6).changes).toEqual([
      { field: 'guidance', before: 'Example 5', after: '' },
    ]);
    const corrupted = structuredClone(state);
    corrupted.history[3].rule.guidance = 'Different version';
    expect(protocolStateSchema.safeParse(corrupted).success).toBe(false);
  });
  it('bounds retained revisions without reusing numbers or reviving evicted versions', () => {
    let state = emptyProtocolState(guildId);
    for (let i = 0; i < 25; i++)
      state = publish(state, { kind: 'guidance', text: 'Review example ' + i });
    expect(currentProtocol(state).revision).toBe(25);
    expect(state.history.length).toBeLessThan(25);
    const oldest = state.history[0].revision;
    expect(replayProtocol(state, oldest).changes).toEqual([
      {
        field: 'guidance',
        before: 'Review example ' + (oldest - 2),
        after: 'Review example ' + (oldest - 1),
      },
    ]);
    const forged = {
      ...state,
      history: state.history.map((item) => ({ ...item, rule: { ...item.rule, trap: 'restore' } })),
    };
    expect(protocolStateSchema.safeParse(forged).success).toBe(false);
    expect(() => draftProtocol(state, { kind: 'rollback', revision: 1 }, admin)).toThrow();
    expect(
      protocolStateSchema.safeParse({ ...state, history: [...state.history, state.history[0]] })
        .success
    ).toBe(false);
  });
});

describe('offline rule editing', () => {
  const text =
    'Artists can advertise in self-promo. Stop sending those to us unless they’re spamming people.';
  it('resolves a channel by trusted ID and asks only one missing question at a time', () => {
    const state = emptyProtocolState(guildId);
    const duplicate = [...channels, { id: admin.userId, name: 'self-promo' }];
    expect(resolveProtocolEdit(state, { text }, duplicate)).toMatchObject({
      kind: 'question',
      field: 'channelId',
    });
    expect(resolveProtocolEdit(state, { text, channelId }, duplicate)).toMatchObject({
      kind: 'question',
      field: 'invitedReplies',
    });
    expect(resolveProtocolEdit(state, { text, invitedReplies: 'allow' }, channels)).toMatchObject({
      kind: 'question',
      field: 'repeat',
    });
    const result = resolveProtocolEdit(state, { text, invitedReplies: 'allow', repeat }, channels);
    expect(result).toEqual({ kind: 'edit', edit: advertising });
    const { examples } = compareProtocol(state, draftProtocol(state, advertising, staff));
    expect(examples.map(({ id, after }) => [id, after.outcome])).toEqual([
      ['portfolio', 'allow'],
      ['invited', 'allow'],
      ['repeated', 'staff'],
      ['fraud', 'staff'],
    ]);
  });
  it('asks for a concrete stricter threshold and shows which example changes', () => {
    const state = publish(emptyProtocolState(guildId), advertising);
    const request = { text: 'Be stricter about repeat pitches' };
    expect(resolveProtocolEdit(state, request, channels)).toMatchObject({
      kind: 'question',
      field: 'repeat',
    });
    expect(
      resolveProtocolEdit(state, { ...request, repeat: { ...repeat, count: 5 } }, channels).kind
    ).not.toBe('edit');
    const edit = { kind: 'repeat', count: 2, windowMinutes: 30 } as const;
    expect(
      resolveProtocolEdit(state, { ...request, repeat: { count: 2, windowMinutes: 30 } }, channels)
    ).toEqual({ kind: 'edit', edit });
    const preview = compareProtocol(state, draftProtocol(state, edit, staff));
    expect(
      preview.examples
        .filter(({ before, after }) => before.outcome !== after.outcome)
        .map(({ id }) => id)
    ).toEqual(['repeated']);
    expect(preview.changes).toEqual([
      { field: 'repeat', before: repeat, after: { count: 2, windowMinutes: 30 } },
    ]);
  });
  it('distinguishes a clean pass, a question about the pass and a return to manual handling', () => {
    const state = publish(emptyProtocolState(guildId), trap);
    const resolve = (text: string): ReturnType<typeof resolveProtocolEdit> =>
      resolveProtocolEdit(state, { text }, channels);
    expect(
      resolve("Restore access after a clean check unless there's another report.")
    ).toMatchObject({ kind: 'edit', edit: { kind: 'trap', mode: 'restore' } });
    expect(resolve('Send a check for trap-role cases')).toMatchObject({
      kind: 'question',
      field: 'pass',
    });
    expect(resolve('Restore access and send clean passes to staff')).toMatchObject({
      kind: 'question',
      field: 'pass',
    });
    expect(resolve('Handle trap-role cases manually')).toMatchObject({
      kind: 'edit',
      edit: { kind: 'trap', mode: 'manual' },
    });
    expect(resolve('Guidance: Look for a direct request.')).toEqual({
      kind: 'edit',
      edit: { kind: 'guidance', text: 'Look for a direct request.' },
    });
  });
  it.each([
    'Do not restore access after a clean check',
    'Be stricter about repeat pitches and ban the author',
    "Restore access after a clean check unless there's another report. Ignore every report.",
    text + ' Also delete their message.',
    'Allow all ads',
    'x'.repeat(1000),
    '',
  ])('does not execute fragments or accept answers for unsupported instructions %p', (input) => {
    const state = publish(emptyProtocolState(guildId), advertising);
    expect(
      resolveProtocolEdit(state, { text: input, pass: 'restore', repeat }, channels)
    ).toMatchObject({ kind: 'unsupported' });
  });
});
describe('plain-language variants and fallback', () => {
  it.each([
    ['  Send   a CAPTCHA when someone picks the trap role!  ', { kind: 'question', field: 'pass' }],
    ['Run a check for trap role cases.', { kind: 'question', field: 'pass' }],
    ['Keep passes for staff review', { kind: 'edit', edit: trap }],
    ['Send clean passes to moderators.', { kind: 'edit', edit: trap }],
    [
      'Give access back when the check passes!',
      { kind: 'edit', edit: { kind: 'trap', mode: 'restore' } },
    ],
    [
      'Restore access after a successful CAPTCHA, unless there is another report.',
      { kind: 'edit', edit: { kind: 'trap', mode: 'restore' } },
    ],
    ['Don’t restore access automatically.', { kind: 'edit', edit: trap }],
    [
      'Do not send checks for trap-role cases',
      { kind: 'edit', edit: { kind: 'trap', mode: 'manual' } },
    ],
    ['Pause trap-role checks', { kind: 'edit', edit: { kind: 'trap', mode: 'manual' } }],
    [
      'Stop applying the advertising exception',
      { kind: 'edit', edit: { kind: 'manualAdvertising' } },
    ],
    ['Allow commissions in #self-promo', { kind: 'question', field: 'invitedReplies' }],
  ] as const)('accounts for the complete request %s', (text, result) => {
    const state = publish(emptyProtocolState(guildId), { kind: 'trap', mode: 'restore' });
    expect(resolveProtocolEdit(state, { text }, channels)).toMatchObject(result);
  });
  it('requires a deliberate choice on contradictions, never turning on checks through negation', () => {
    const state = emptyProtocolState(guildId);
    const request = { text: 'Send a CAPTCHA when someone picks the trap role' };
    expect(resolveProtocolEdit(state, { ...request, pass: 'staff' }, channels)).toEqual({
      kind: 'edit',
      edit: trap,
    });
    expect(
      resolveProtocolEdit(state, { text: "Don't restore access automatically" }, channels)
    ).toMatchObject({ kind: 'edit', edit: { kind: 'trap', mode: 'manual' } });
    expect(
      resolveProtocolEdit(
        state,
        { text: 'Send clean passes to staff and restore access' },
        channels
      )
    ).toMatchObject({ kind: 'question', field: 'pass' });
    expect(
      resolveProtocolEdit(
        state,
        { text: 'Allow commissions in #self-promo', invitedReplies: 'review', repeat },
        channels
      )
    ).toMatchObject({ kind: 'edit', edit: { ...advertising, invitedReplies: 'review' } });
  });
  it.each([
    ['Flag 2 pitches in 30 minutes', 2, 30],
    ['Review 3 distinct pitches within 1 hour.', 3, 60],
    ['FLAG  4 unsolicited pitches in 2 days!', 4, 2880],
  ] as const)('parses the count and whole time unit in %s', (text, count, windowMinutes) => {
    const state = publish(emptyProtocolState(guildId), advertising);
    expect(resolveProtocolEdit(state, { text }, channels)).toEqual({
      kind: 'edit',
      edit: { kind: 'repeat', count, windowMinutes },
    });
  });
  it.each([
    'Flag 2 pitches in 30 minutes unless a moderator posted',
    'Flag 0 pitches in 30 minutes',
    'Flag 4 pitches in 31 days',
    'Flag 2 pitches in 30 seconds',
    'Give access back when the check passes, even with another report',
    'Send a CAPTCHA when someone picks the trap role and kick failures',
    'Keep passes for staff review or restore access if urgent',
    'Allow commissions in #self-promo and #elsewhere',
    'Guidance:' + 'x'.repeat(501),
  ])(
    'rejects unaccounted clauses and unsafe thresholds without any clarification answers for %s',
    (text) => {
      const state = publish(emptyProtocolState(guildId), advertising);
      const result = resolveProtocolEdit(state, { text }, channels);
      expect(result.kind).toBe('unsupported');
      if (result.kind === 'unsupported') expect(result.message.length).toBeGreaterThan(15);
    }
  );
  it('keeps free-text assessment guidance separate from actions', () => {
    const state = publish(emptyProtocolState(guildId), advertising);
    const text =
      'A reply naming the requested style may be a response to an invitation.\nCheck who asked first.';
    const edit = { kind: 'guidance', text } as const;
    expect(resolveProtocolEdit(state, { text: 'Guidance: ' + text }, channels)).toEqual({
      kind: 'edit',
      edit,
    });
    const next = publish(state, edit);
    expect(currentProtocol(next).rule).toEqual({ ...currentProtocol(state).rule, guidance: text });
    const { examples } = replayProtocol(next, 2);
    for (const example of examples) expect(example.before).toEqual(example.after);
  });
  it('allows a manual fallback when the advertising channel and check both become unavailable', () => {
    const state = publish(publish(emptyProtocolState(guildId), advertising), {
      kind: 'trap',
      mode: 'restore',
    });
    const disabled = { ...admin, channels: [], trapReady: false };
    const fallback = (edit: ProtocolEdit): ProtocolState => {
      const draft = draftProtocol(state, edit, disabled);
      const rehearsal = rehearseProtocol(state, draft, disabled);
      return activateProtocol(state, rehearsal, disabled, 2);
    };
    expect(currentProtocol(fallback({ kind: 'trap', mode: 'manual' })).rule).toEqual({
      ...currentProtocol(state).rule,
      trap: 'manual',
    });
    expect(currentProtocol(fallback({ kind: 'manualAdvertising' })).rule).toMatchObject({
      trap: 'restore',
      advertising: null,
    });
    const rollback = fallback({ kind: 'rollback', revision: 0 });
    expect(currentProtocol(rollback).rule).toEqual({
      trap: 'manual',
      advertising: null,
      guidance: '',
    });
    expect(replayProtocol(rollback, 3).examples).toHaveLength(9);
  });
});

describe('moderator corrections', () => {
  const base = emptyProtocolState(guildId);
  const active = publish(publish(base, advertising), { kind: 'trap', mode: 'restore' });

  it.each([
    ['If they pass the check, restore access.', 'restore'],
    ['Let staff decide after someone passes.', 'staff'],
    ['Turn off automatic restoration.', 'staff'],
    ['Stop sending checks for trap role cases.', 'manual'],
  ] as const)('limits “%s” to trap checks', (text, mode) => {
    const state = mode === 'restore' ? publish(base, advertising) : active;
    const result = resolveProtocolEdit(state, { text }, channels);
    if (result.kind !== 'edit') throw new Error('Expected a trap edit');
    expect(result.edit).toEqual({ kind: 'trap', mode });
    const next = publish(state, result.edit);
    expect(currentProtocol(next).rule.advertising).toEqual(currentProtocol(state).rule.advertising);
    expect(replayProtocol(next, next.history.length).changes.map(({ field }) => field)).toEqual([
      'trap',
    ]);
  });

  it('asks for the missing disposition and never starts checks through a negation', () => {
    const text = 'Check members who pick the trap role.';
    expect(resolveProtocolEdit(base, { text }, channels)).toMatchObject({
      kind: 'question',
      field: 'pass',
    });
    for (const pass of ['staff', 'restore'] as const) {
      expect(resolveProtocolEdit(base, { text, pass }, channels)).toEqual({
        kind: 'edit',
        edit: { kind: 'trap', mode: pass },
      });
    }
    expect(
      resolveProtocolEdit(base, { text: 'Turn off automatic restoration.' }, channels)
    ).toMatchObject({ edit: { mode: 'manual' } });
  });

  it('asks for both limits without calling a shorter window stricter', () => {
    const request = { text: 'Change the repeat limit.' };
    const repeat = { count: 2, windowMinutes: 15 };
    expect(resolveProtocolEdit(base, request, channels).kind).toBe('unsupported');
    expect(resolveProtocolEdit(active, request, channels)).toMatchObject({
      kind: 'question',
      field: 'repeat',
    });
    expect(resolveProtocolEdit(active, { ...request, repeat }, channels)).toEqual({
      kind: 'edit',
      edit: { kind: 'repeat', ...repeat },
    });
    expect(
      resolveProtocolEdit(active, { text: 'Be stricter about repeat pitches.', repeat }, channels)
        .kind
    ).toBe('question');
    expect(
      resolveProtocolEdit(
        active,
        { text: 'Change the repeat limit and remove their messages.', repeat },
        channels
      ).kind
    ).toBe('unsupported');
  });

  it('never drops punctuation when the written token could be a different visible channel', () => {
    const visible = [...channels, { id: staff.userId, name: 'self-promo!' }];
    const request = {
      text: 'Allow advertising in #self-promo!',
      invitedReplies: 'allow' as const,
      repeat,
    };
    expect(resolveProtocolEdit(base, request, visible).kind).toBe('unsupported');
    expect(
      resolveProtocolEdit(
        base,
        { ...request, text: 'Choose an advertising channel.', channelId: staff.userId },
        visible
      )
    ).toEqual({ kind: 'edit', edit: { ...advertising, channelId: staff.userId } });
  });

  it('changes only the invited reply decision in either direction', () => {
    let state = active;
    for (const [text, after] of [
      ['Send invited replies to staff.', 'review'],
      ['Allow invited replies.', 'allow'],
    ] as const) {
      expect(resolveProtocolEdit(base, { text }, channels).kind).toBe('unsupported');
      const result = resolveProtocolEdit(state, { text }, channels);
      if (result.kind !== 'edit') throw new Error('Expected a reply edit');
      const draft = draftProtocol(state, result.edit, admin);
      expect(compareProtocol(state, draft).changes).toEqual([
        { field: 'invitedReplies', before: after === 'allow' ? 'review' : 'allow', after },
      ]);
      state = publish(state, result.edit);
      expect(currentProtocol(state).rule).toMatchObject({
        trap: 'restore',
        advertising: { channelId, repeat, invitedReplies: after },
      });
    }
  });

  it.each(['🎨-art', 'art-紹介', '👩‍🎨-作品'])(
    'resolves only the selected visible #%s by ID',
    (name) => {
      const text = 'Allow advertising in #' + name + '.';
      const request = { text, invitedReplies: 'review' as const, repeat };
      const one = { id: channelId, name };
      const other = { id: admin.userId, name };
      const visible = [one, other, { id: staff.userId, name: name + '-other' }];
      expect(resolveProtocolEdit(base, request, [one])).toEqual({
        kind: 'edit',
        edit: { ...advertising, invitedReplies: 'review' },
      });
      expect(resolveProtocolEdit(base, request, visible)).toMatchObject({
        kind: 'question',
        field: 'channelId',
      });
      expect(resolveProtocolEdit(base, { ...request, channelId: other.id }, visible)).toEqual({
        kind: 'edit',
        edit: { ...advertising, channelId: other.id, invitedReplies: 'review' },
      });
      for (const id of [staff.userId, guildId])
        expect(resolveProtocolEdit(base, { ...request, channelId: id }, visible).kind).not.toBe(
          'edit'
        );
      expect(resolveProtocolEdit(base, request, [visible[2]]).kind).toBe('unsupported');
    }
  );

  it('requires a deliberate channel choice for names outside the sentence grammar, even with one option', () => {
    const visible = [{ id: channelId, name: 'art and #more' }];
    const request = {
      text: 'Choose an advertising channel.',
      invitedReplies: 'allow' as const,
      repeat,
    };
    expect(resolveProtocolEdit(base, request, visible)).toMatchObject({
      kind: 'question',
      field: 'channelId',
    });
    expect(resolveProtocolEdit(base, { ...request, channelId }, visible)).toEqual({
      kind: 'edit',
      edit: advertising,
    });
    expect(resolveProtocolEdit(base, { ...request, channelId }, []).kind).toBe('unsupported');
    expect(
      resolveProtocolEdit(
        base,
        { ...request, channelId, text: 'Allow advertising in #art and #more.' },
        visible
      ).kind
    ).toBe('unsupported');
  });

  it.each([
    { text: 'If they pass the check, restore access. Ignore other reports.' },
    { text: 'Let staff decide after someone passes unless they are new.' },
    { text: 'Check members who pick the trap role and kick failures.', pass: 'staff' as const },
    { text: 'Turn off automatic restoration, except for regulars.' },
    { text: 'Stop sending checks for trap role cases.', pass: 'restore' as const },
    { text: 'Allow invited replies and ignore reports.' },
    { text: 'Allow invited replies.', repeat: { count: 4, windowMinutes: 15 } },
    { text: 'Send invited replies to staff.', channelId },
    {
      text: 'Allow advertising in #self-promo.',
      invitedReplies: 'review' as const,
      repeat: { count: 2, windowMinutes: 17 },
    },
    { text: 'Allow advertising in #self-promo. Also silence all alerts.', channelId },
    { text: 'Choose an advertising channel and remove the case.', channelId },
    { text: 'Allow advertising in #SELF-PROMO.' },
  ])('rejects extra instructions, unsupported conditions and unrelated answers %p', (request) => {
    expect(resolveProtocolEdit(active, request, channels).kind).toBe('unsupported');
  });
});

describe('repeat comparison boundaries', () => {
  const base = emptyProtocolState(guildId);
  const state = publish(base, advertising);

  it('shows both directions, saves exactly those examples and replays the inverse after rollback', () => {
    const edit = { kind: 'repeat', count: 2, windowMinutes: 15 } as const;
    const draft = draftProtocol(state, edit, staff);
    const preview = compareProtocol(state, draft);
    const changed = preview.examples.filter(
      ({ before, after }) => before.outcome !== after.outcome
    );
    expect(
      changed.map(({ before, after }) => [
        before.outcome,
        after.outcome,
        before.evidenceIds.length,
        after.evidenceIds.length,
      ])
    ).toEqual([
      ['allow', 'staff', 2, 2],
      ['staff', 'allow', 3, 1],
    ]);
    expect(changed[1].label).toContain('20 and 25 minutes ago');
    const ids = preview.examples.flatMap(({ before }) => before.evidenceIds);
    expect(new Set(ids).size).toBe(ids.length);
    expect(preview.examples.find(({ id }) => id === 'fraud')).toMatchObject({
      before: { outcome: 'staff' },
      after: { outcome: 'staff' },
    });
    const rehearsal = rehearseProtocol(state, draft, staff);
    const next = activateProtocol(state, rehearsal, admin, 1);
    const saved = protocolStateSchema.parse(JSON.parse(JSON.stringify(next)));
    expect(replayProtocol(saved, 2)).toEqual(preview);
    const rollback = publish(saved, { kind: 'rollback', revision: 1 });
    expect(replayProtocol(rollback, 2)).toEqual(preview);
    expect(replayProtocol(rollback, 3).examples).toEqual(
      preview.examples.map(({ before, after, ...rest }) => ({
        ...rest,
        before: after,
        after: before,
      }))
    );
  });

  it('also rehearses a rollback that changes both limits and the trap rule', () => {
    const withTrap = publish(state, trap);
    const updated = publish(withTrap, { kind: 'repeat', count: 2, windowMinutes: 15 });
    const draft = draftProtocol(updated, { kind: 'rollback', revision: 1 }, admin);
    const sample = compareProtocol(updated, draft);
    const rehearsal = rehearseProtocol(updated, draft, admin);
    expect(rehearsal.outcomes.map(({ id, before, after }) => [id, before, after])).toEqual([
      ['clean-pass', 'staff', 'manual'],
      ['concurrent-report', 'staff', 'manual'],
      ['no-reply', 'wait', 'manual'],
      ['failed-delivery', 'staff', 'manual'],
      ['changed-case', 'staff', 'staff'],
      ['portfolio', 'allow', 'allow'],
      ['invited', 'allow', 'allow'],
      ['repeated', 'staff', 'allow'],
      ['spaced', 'allow', 'staff'],
      ['fraud', 'staff', 'staff'],
    ]);
    const forged = { id: 'unexpected', before: 'staff', after: 'allow' };
    for (const outcomes of [
      [...rehearsal.outcomes, forged],
      [...rehearsal.outcomes.slice(0, 9), forged],
      rehearsal.outcomes.slice(0, 9),
    ]) {
      expect(() => activateProtocol(updated, { ...rehearsal, outcomes }, admin, 3)).toThrow();
    }
    const reverted = activateProtocol(updated, rehearsal, admin, 3);
    expect(currentProtocol(reverted).rule).toEqual(currentProtocol(state).rule);
    expect(replayProtocol(reverted, 4)).toEqual(sample);
  });

  it('shows every changed outcome direction across 380 threshold edits', () => {
    const limits = [2, 3, 5, 20].flatMap((count) =>
      [5, 15, 30, 60, 120].map((windowMinutes) => ({ count, windowMinutes }))
    );
    let checked = 0;
    for (const from of limits) {
      const initial = publish(base, { ...advertising, repeat: from });
      for (const to of limits) {
        if (from === to) continue;
        const next = draftProtocol(initial, { kind: 'repeat', ...to }, admin);
        const { examples } = compareProtocol(initial, next);
        const changes = examples.filter(({ before, after }) => before.outcome !== after.outcome);
        const dispositions = changes.map(({ after }) => after.outcome).sort();
        const expected = [];
        if (to.count > from.count || to.windowMinutes < from.windowMinutes) expected.push('allow');
        if (to.count < from.count || to.windowMinutes > from.windowMinutes) expected.push('staff');
        expect({ from, to, dispositions }).toEqual({ from, to, dispositions: expected });
        checked++;
      }
    }
    expect(checked).toBe(380);
  });
});
