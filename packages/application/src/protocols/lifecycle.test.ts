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
    expect(currentProtocol(manual).rule).toMatchObject({ trap: 'staff', advertising: null });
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
