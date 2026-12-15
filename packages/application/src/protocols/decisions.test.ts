import {
  activateProtocol,
  compareProtocol,
  currentProtocol,
  draftProtocol,
  emptyProtocolState,
  evaluateAdvertising,
  evaluateTrapRole,
  rehearseProtocol,
  type AdvertisingFacts,
  type ProtocolEdit,
  type ProtocolState,
  type TrapRoleFacts,
} from '../index';

const guildId = '910000000000000001';
const userId = '910000000000000002';
const channelId = '910000000000000003';
const elsewhere = '910000000000000004';
const actor = {
  guildId,
  userId,
  authority: 'admin' as const,
  channels: [{ id: channelId, name: 'self-promo' }],
  trapReady: true,
};

function publish(state: ProtocolState, edit: ProtocolEdit): ProtocolState {
  const draft = draftProtocol(state, edit, actor);
  const rehearsal = rehearseProtocol(state, draft, actor);
  return activateProtocol(state, rehearsal, actor, currentProtocol(state).revision);
}

const binding = { guildId, revision: 1, identityCurrent: true, evidenceCurrent: true };
const pass: TrapRoleFacts = {
  ...binding,
  trapRoleCase: true,
  checkReady: true,
  otherReport: false,
  otherCase: false,
  otherSignal: false,
  delivery: 'delivered',
  response: 'passed',
};

function restore(): ProtocolState {
  return publish(emptyProtocolState(guildId), { kind: 'trap', mode: 'restore' });
}

describe('trap-role checks', () => {
  it('changes only the clean pass and explains each outcome on the same five examples', () => {
    const state = publish(emptyProtocolState(guildId), { kind: 'trap', mode: 'staff' });
    const draft = draftProtocol(state, { kind: 'trap', mode: 'restore' }, actor);
    const { examples, changes } = compareProtocol(state, draft);
    expect(changes).toEqual([
      expect.objectContaining({ field: 'trap', before: 'staff', after: 'restore' }),
    ]);
    expect(examples.map(({ id, before, after }) => [id, before.outcome, after.outcome])).toEqual([
      ['clean-pass', 'staff', 'restore'],
      ['concurrent-report', 'staff', 'staff'],
      ['no-reply', 'wait', 'wait'],
      ['failed-delivery', 'staff', 'staff'],
      ['changed-case', 'staff', 'staff'],
    ]);
    for (const { before, after } of examples) {
      expect(before.reason).toBeTruthy();
      expect(after.reason).toBeTruthy();
    }
  });
  it('leaves an unconfigured server alone, offers a check only before delivery, and restores a qualified pass', () => {
    expect(evaluateTrapRole(emptyProtocolState(guildId), { ...pass, revision: 0 }).outcome).toBe(
      'manual'
    );
    const state = restore();
    expect(
      evaluateTrapRole(state, { ...pass, delivery: 'not_sent', response: 'none' }).outcome
    ).toBe('send_check');
    expect(evaluateTrapRole(state, pass).outcome).toBe('restore');
    const manual = publish(state, { kind: 'trap', mode: 'manual' });
    expect(evaluateTrapRole(manual, { ...pass, revision: 2 }).outcome).toBe('manual');
    expect(evaluateTrapRole(manual, pass).outcome).toBe('staff');
  });
  it.each([
    { otherReport: true },
    { otherCase: true },
    { otherSignal: true },
    { checkReady: false },
    { trapRoleCase: false },
    { identityCurrent: false },
    { evidenceCurrent: false },
    { revision: 0 },
    { guildId: userId },
    { delivery: 'failed' },
    { delivery: 'not_sent' },
    { delivery: 'unconfirmed' },
    { response: 'failed' },
    { response: 'expired' },
    { otherReport: undefined },
  ] as const)('holds a pass for staff when %p', (facts) => {
    expect(evaluateTrapRole(restore(), { ...pass, ...facts } as TrapRoleFacts).outcome).toBe(
      'staff'
    );
  });
});

const message = { id: '910000000000000011', authorId: userId, channelId, at: 3_600_000 };
const prior = { ...message, id: '910000000000000012', channelId: elsewhere, at: 1_800_000 };
const invitation = { ...prior, id: '910000000000000013', authorId: '910000000000000005' };
const pitch = {
  kind: 'pitch' as const,
  messageId: message.id,
  invitationId: null,
  priorPitchIds: [prior.id],
};
const ad: AdvertisingFacts = {
  ...binding,
  repeatHistoryComplete: true,
  message,
  context: [prior],
  independent: 'clear',
  assessment: pitch,
};
function advertising(): ProtocolState {
  return publish(emptyProtocolState(guildId), {
    kind: 'advertising',
    channelId,
    invitedReplies: 'allow',
    repeat: { count: 3, windowMinutes: 30 },
  });
}

describe('advertising', () => {
  it('keeps verified prior pitches in the review when the repeat history is incomplete', () => {
    expect(
      evaluateAdvertising(advertising(), { ...ad, repeatHistoryComplete: false })
    ).toMatchObject({
      outcome: 'staff',
      reason: expect.stringMatching(/history/i),
      evidenceIds: [message.id, prior.id],
    });
  });
  it.each([{ authorId: invitation.authorId }, { channelId: elsewhere }, { at: message.at + 1 }])(
    'holds conflicting current message facts for staff regardless of classification %p',
    (change) => {
      const state = advertising();
      const context = [prior, { ...message, ...change }];
      expect(evaluateAdvertising(state, { ...ad, context }).outcome).toBe('staff');
      const assessment = { kind: 'unrelated' as const, messageId: message.id };
      expect(evaluateAdvertising(state, { ...ad, context, assessment }).outcome).toBe('staff');
      expect(
        evaluateAdvertising(state, { ...ad, context: [prior, message], assessment }).outcome
      ).toBe('unchanged');
    }
  );

  it('keeps earlier pitch evidence when an invitation cannot be verified', () => {
    expect(
      evaluateAdvertising(advertising(), {
        ...ad,
        assessment: { ...pitch, invitationId: invitation.id },
      })
    ).toMatchObject({ outcome: 'staff', evidenceIds: [message.id, prior.id] });
  });

  it('keeps a verified invitation for explicit review', () => {
    const state = advertising();
    const review = publish(state, {
      kind: 'advertising',
      channelId,
      invitedReplies: 'review',
      repeat: { count: 2, windowMinutes: 30 },
    });
    const invited = {
      ...ad,
      revision: 2,
      message: { ...message, channelId: elsewhere },
      context: [invitation],
      assessment: { ...pitch, invitationId: invitation.id, priorPitchIds: [] },
    };
    expect(evaluateAdvertising(review, invited)).toMatchObject({
      outcome: 'staff',
      evidenceIds: [message.id, invitation.id],
    });
  });

  it('counts distinct same-author pitches across channels, including the boundary and excluding older messages', () => {
    const original = advertising();
    expect(evaluateAdvertising(original, ad).outcome).toBe('allow');
    const updated = publish(original, { kind: 'repeat', count: 2, windowMinutes: 30 });
    const facts = { ...ad, revision: 2 };
    expect(evaluateAdvertising(updated, facts)).toMatchObject({
      outcome: 'staff',
      evidenceIds: [message.id, prior.id],
    });
    expect(
      evaluateAdvertising(updated, { ...facts, context: [{ ...prior, at: prior.at - 1 }] }).outcome
    ).toBe('allow');
    expect(
      evaluateAdvertising(original, {
        ...ad,
        context: [prior, prior],
        assessment: { ...pitch, priorPitchIds: [prior.id, prior.id, message.id] },
      }).outcome
    ).toBe('allow');
    expect(currentProtocol(updated).rule.advertising).toEqual({
      channelId,
      invitedReplies: 'allow',
      repeat: { count: 2, windowMinutes: 30 },
    });
  });
  it('respects channel scope and explicit invitations elsewhere without overriding independent evidence', () => {
    const state = advertising();
    const outside = { ...ad, message: { ...message, channelId: elsewhere } };
    expect(evaluateAdvertising(state, outside).outcome).toBe('staff');
    const invited = {
      ...outside,
      context: [invitation],
      assessment: { ...pitch, invitationId: invitation.id, priorPitchIds: [] },
    };
    expect(evaluateAdvertising(state, invited)).toMatchObject({
      outcome: 'allow',
      evidenceIds: [message.id, invitation.id],
    });
    for (const independent of ['fraud', 'report', 'watchlist'] as const) {
      expect(evaluateAdvertising(state, { ...ad, independent }).outcome).toBe('staff');
      expect(evaluateAdvertising(state, { ...invited, independent }).outcome).toBe('staff');
    }
    expect(
      evaluateAdvertising(state, {
        ...ad,
        assessment: { kind: 'unrelated', messageId: message.id },
      }).outcome
    ).toBe('unchanged');
    expect(evaluateAdvertising(emptyProtocolState(guildId), { ...ad, revision: 0 }).outcome).toBe(
      'unchanged'
    );
  });
  it.each([
    { assessment: { kind: 'unavailable' } },
    { assessment: { kind: 'uncertain', messageId: message.id } },
    { assessment: { ...pitch, messageId: prior.id } },
    { assessment: { ...pitch, action: 'ban' } },
    { assessment: { ...pitch, invitationId: prior.id } },
    { assessment: { ...pitch, priorPitchIds: [invitation.id] } },
    { context: [{ ...prior, authorId: invitation.authorId }] },
    { context: [{ ...prior, at: message.at + 1 }] },
    { context: [] },
    { identityCurrent: false },
    { evidenceCurrent: false },
    { revision: 0 },
    { guildId: userId },
  ])('routes missing, conflicting or ambiguous evidence to staff for %p', (extra) => {
    expect(
      evaluateAdvertising(advertising(), { ...ad, ...extra } as AdvertisingFacts).outcome
    ).toBe('staff');
  });
});
