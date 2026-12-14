import { compareRules, type ProtocolComparison } from './examples';
import {
  PROTOCOL_HISTORY_LIMIT,
  activeRule,
  applyEdit,
  manualRule,
  protocolDraftSchema,
  protocolEditSchema,
  protocolId,
  protocolRehearsalSchema,
  protocolStateSchema,
  type ProtocolActor,
  type ProtocolDraft,
  type ProtocolEdit,
  type ProtocolRehearsal,
  type ProtocolRule,
  type ProtocolState,
} from './model';

function authorize(state: ProtocolState, actor: ProtocolActor, publish = false): void {
  if (
    actor.guildId !== state.guildId ||
    !protocolId.safeParse(actor.userId).success ||
    (actor.authority !== 'admin' && (publish || actor.authority !== 'staff'))
  )
    throw new Error('You cannot change this server’s rule.');
}

function propose(state: ProtocolState, edit: ProtocolEdit): ProtocolRule {
  const current = activeRule(state);
  const target =
    edit.kind === 'rollback'
      ? state.history.find((item) => item.revision === edit.revision)
      : undefined;
  const rule = applyEdit(current.rule, edit, target?.rule);
  if (!rule)
    throw new Error(
      edit.kind === 'rollback'
        ? 'That version is no longer available.'
        : 'Choose a permitted channel and invitation rule first.'
    );
  if (JSON.stringify(rule) === JSON.stringify(current.rule))
    throw new Error('This rule is already active.');
  return rule;
}

function checkChannel(rule: ProtocolRule, actor: ProtocolActor, edit: ProtocolEdit): void {
  // An unrelated deleted channel must not prevent a moderator from stopping trap checks.
  if (edit.kind === 'trap' && edit.mode === 'manual') return;
  if (
    rule.advertising &&
    !actor.channels.some((channel) => channel.id === rule.advertising?.channelId)
  )
    throw new Error('Choose a current channel in this server.');
}

export function draftProtocol(
  state: ProtocolState,
  edit: ProtocolEdit,
  actor: ProtocolActor
): ProtocolDraft {
  const stored = protocolStateSchema.parse(state);
  authorize(stored, actor);
  const parsed = protocolEditSchema.parse(edit);
  const rule = propose(stored, parsed);
  checkChannel(rule, actor, parsed);
  return {
    stage: 'draft',
    guildId: stored.guildId,
    authorId: actor.userId,
    expectedRevision: activeRule(stored).revision,
    exampleSet: 'v1',
    edit: parsed,
    rule,
  };
}

function verify(
  state: ProtocolState,
  proposal: ProtocolDraft | ProtocolRehearsal
): ProtocolComparison {
  const current = activeRule(state);
  if (proposal.guildId !== current.guildId || proposal.expectedRevision !== current.revision)
    throw new Error('The current rule changed. Compare this draft again.');
  const next = propose(state, proposal.edit);
  if (JSON.stringify(next) !== JSON.stringify(proposal.rule))
    throw new Error('The proposed rule changed.');
  return compareRules(current.rule, next);
}

export function compareProtocol(
  state: ProtocolState,
  draft: ProtocolDraft | ProtocolRehearsal
): ProtocolComparison {
  return verify(
    protocolStateSchema.parse(state),
    draft.stage === 'draft'
      ? protocolDraftSchema.parse(draft)
      : protocolRehearsalSchema.parse(draft)
  );
}

function outcomes(comparison: ProtocolComparison): ProtocolRehearsal['outcomes'] {
  return comparison.examples.map(({ id, before, after }) => ({
    id,
    before: before.outcome,
    after: after.outcome,
  }));
}

export function rehearseProtocol(
  state: ProtocolState,
  draft: ProtocolDraft,
  actor: ProtocolActor
): ProtocolRehearsal {
  const stored = protocolStateSchema.parse(state);
  authorize(stored, actor);
  const proposed = protocolDraftSchema.parse(draft);
  const comparison = verify(stored, proposed);
  checkChannel(proposed.rule, actor, proposed.edit);
  return {
    ...proposed,
    stage: 'rehearsed',
    rehearsedBy: actor.userId,
    outcomes: outcomes(comparison),
  };
}

// The server must load the saved rehearsal and actor facts itself and commit with a revision check.
export function activateProtocol(
  state: ProtocolState,
  rehearsal: ProtocolRehearsal,
  actor: ProtocolActor,
  expectedRevision: number
): ProtocolState {
  const stored = protocolStateSchema.parse(state);
  authorize(stored, actor, true);
  const reviewed = protocolRehearsalSchema.parse(rehearsal);
  const comparison = verify(stored, reviewed);
  if (
    expectedRevision !== reviewed.expectedRevision ||
    JSON.stringify(reviewed.outcomes) !== JSON.stringify(outcomes(comparison))
  )
    throw new Error('Review the latest examples before activating this rule.');
  checkChannel(reviewed.rule, actor, reviewed.edit);
  if (
    reviewed.edit.kind !== 'manualAdvertising' &&
    reviewed.rule.trap !== 'manual' &&
    actor.trapReady !== true
  )
    throw new Error('Enable the trap role and check before activating this rule.');
  const { authorId, edit, rule, rehearsedBy, exampleSet } = reviewed;
  const history = [
    ...stored.history,
    {
      revision: expectedRevision + 1,
      authorId,
      edit,
      rule,
      rehearsedBy,
      exampleSet,
      activatedBy: actor.userId,
    },
  ];
  const base = history.length > PROTOCOL_HISTORY_LIMIT ? history.shift()?.rule : stored.base;
  return protocolStateSchema.parse({ ...stored, base, history });
}

export function replayProtocol(state: ProtocolState, revision: number): ProtocolComparison {
  const { history, base } = protocolStateSchema.parse(state);
  const index = history.findIndex((item) => item.revision === revision);
  if (index < 0) throw new Error('That version is no longer available.');
  return compareRules(history[index - 1]?.rule ?? base ?? manualRule(), history[index].rule);
}
