import {
  activateProtocol,
  compareProtocol,
  currentProtocol,
  draftProtocol,
  emptyProtocolState,
  evaluateAdvertising,
  evaluateTrapRole,
  MODERATION_REASON_MAX_LENGTH,
  rehearseProtocol,
  resolveProtocolEdit,
  selectCaseReviews,
  type CaseReviewFacts,
  type ProtocolActor,
  type ProtocolDraft,
  type ProtocolRehearsal,
  type ProtocolState,
  type ProtocolRule,
  type ProtocolDecision,
} from '@drasil/application/protocols';
import type { ProtocolEditorProps } from '../protocols/editorRequest';

const actor: ProtocolActor = {
  guildId: '920000000000000001',
  userId: '920000000000000002',
  authority: 'admin',
  trapReady: true,
  channels: [
    { id: '920000000000000003', name: 'self-promo' },
    { id: '920000000000000004', name: 'general' },
    { id: '920000000000000005', name: 'gallery' },
    { id: '920000000000000006', name: 'gallery' },
  ],
};

export function practiceEditor(
  state: ProtocolState,
  save: (next: ProtocolState) => void
): ProtocolEditorProps<ProtocolDraft, ProtocolRehearsal> {
  const current = currentProtocol(state);
  return {
    current,
    history: state.history,
    channels: actor.channels,
    scope: 'practice',
    canActivate: true,
    async compare(request, expectedRevision) {
      if (expectedRevision !== current.revision)
        throw new Error('The rule changed. Compare again.');
      const resolved =
        'kind' in request
          ? { kind: 'edit' as const, edit: request }
          : resolveProtocolEdit(state, request, actor.channels);
      if (resolved.kind !== 'edit') return resolved;
      const draft = draftProtocol(state, resolved.edit, actor);
      return { kind: 'comparison', comparison: compareProtocol(state, draft), draft };
    },
    async rehearse(draft) {
      return rehearseProtocol(state, draft, actor);
    },
    async activate(rehearsal, expectedRevision) {
      save(activateProtocol(state, rehearsal, actor, expectedRevision));
    },
  };
}

export interface PracticeCase extends CaseReviewFacts {
  readonly kind: 'trap' | 'report' | 'pitch';
  readonly name: string;
  readonly summary: string;
  readonly evidence: string;
  readonly source: string;
  readonly context: string;
  readonly reasonRequired: boolean;
  readonly alternative: 'restore' | 'followUp';
}
export type PracticeAction = 'ban' | 'kick' | PracticeCase['alternative'];
interface Decision {
  readonly item: PracticeCase;
  readonly action: PracticeAction;
  readonly reason: string;
}
export interface Practice {
  readonly state: ProtocolState;
  readonly cases: readonly PracticeCase[];
  readonly decisions: readonly Decision[];
}

const minute = 60_000;
const now = Date.UTC(2026, 0, 12, 16);
function cleanPass(state: ProtocolState) {
  return evaluateTrapRole(state, {
    guildId: actor.guildId,
    revision: currentProtocol(state).revision,
    identityCurrent: true,
    evidenceCurrent: true,
    trapRoleCase: true,
    checkReady: true,
    otherReport: false,
    otherCase: false,
    otherSignal: false,
    delivery: 'delivered',
    response: 'passed',
  });
}

export function createPractice(): Practice {
  const base = emptyProtocolState(actor.guildId);
  const draft = draftProtocol(base, { kind: 'trap', mode: 'staff' }, actor);
  const state = activateProtocol(base, rehearseProtocol(base, draft, actor), actor, 0);
  // Existing cases keep the original decision even if staff change the rule later.
  const pass = cleanPass(state);
  const cases: PracticeCase[] = [
    {
      id: '920000000000000013',
      kind: 'pitch',
      name: 'Orbit Finch',
      summary: 'Repeated sales pitches',
      source: 'Three messages · #general and #gallery',
      evidence: 'I have two openings for portraits. Message me to book.',
      context:
        'Three unsolicited offers in 18 minutes. A moderator asked them to stop after the first.',
      reasonRequired: true,
      alternative: 'followUp',
      dueAt: now - 12 * minute,
    },
    {
      id: '920000000000000012',
      kind: 'report',
      name: 'Moss Kite',
      summary: 'Payment link reported',
      source: 'Member report · #general',
      evidence: 'They sent me a new payment link by DM and asked for a second deposit.',
      context: 'Another member supplied the same request. Both receipts name a different seller.',
      reasonRequired: false,
      alternative: 'followUp',
      dueAt: now,
      activity: 'evidence',
      activityAt: now - 6 * minute,
    },
    {
      id: '920000000000000011',
      kind: 'trap',
      name: 'River Fern',
      summary: 'Check passed after a trap role',
      source: 'Member reply · 2 minutes ago',
      evidence:
        'I picked the wrong role while setting up my profile. I finished the check. Can I get back in?',
      context: pass.reason + ' No other open cases, reports or warnings.',
      reasonRequired: false,
      alternative: 'restore',
      dueAt: now,
      activity: 'reply',
      activityAt: now - 2 * minute,
    },
    {
      id: '920000000000000014',
      kind: 'trap',
      name: 'Ember Vale',
      summary: 'Waiting for a check',
      source: 'Access check',
      evidence: 'Delivered 4 minutes ago.',
      context: 'No reply yet.',
      reasonRequired: false,
      alternative: 'followUp',
      dueAt: now + 26 * minute,
    },
  ];
  return { state, cases, decisions: [] };
}

export function practiceReviews(practice: Practice) {
  return selectCaseReviews(practice.cases, now);
}

export function decideCase(
  practice: Practice,
  id: string,
  action: PracticeAction,
  reason = ''
): Practice {
  const item = practiceReviews(practice).actionable.find((entry) => entry.item.id === id)?.item;
  if (!item || (action !== 'kick' && action !== 'ban' && action !== item.alternative))
    return practice;
  if (
    (action === 'ban' || action === 'kick') &&
    ((item.reasonRequired && !reason.trim()) || reason.length > MODERATION_REASON_MAX_LENGTH)
  )
    return practice;
  const cases = practice.cases.filter((entry) => entry.id !== id);
  if (action === 'followUp')
    cases.push({ ...item, activity: undefined, reviewAfter: now + 30 * minute });
  return {
    ...practice,
    cases,
    decisions: [...practice.decisions, { item, action, reason: reason.trim() }],
  };
}

interface RuleEntry {
  readonly prompt: string;
  readonly action: string;
  readonly initialText?: string;
}
export function ruleEntry(item: PracticeCase | undefined, rule: ProtocolRule): RuleEntry {
  if (item?.kind === 'trap')
    return {
      action: 'Change this rule',
      prompt:
        rule.trap === 'staff'
          ? 'Should a clean check restore access automatically?'
          : rule.trap === 'restore'
            ? 'Clean passes now restore access in practice.'
            : 'Staff handle trap roles manually.',
    };
  if (item?.kind === 'pitch')
    return {
      action: 'Change this rule',
      prompt: rule.advertising
        ? 'When should repeated pitches go to staff?'
        : 'Should staff allow portfolios but still review repeat pitches?',
      initialText: rule.advertising
        ? 'Be stricter about repeat pitches.'
        : 'Allow advertising in #self-promo.',
    };
  return {
    action: 'Review rules',
    initialText: '',
    prompt: item
      ? 'An advertising exception can’t dismiss a payment report.'
      : 'Test a rule on new practice cases.',
  };
}

interface FreshCase {
  readonly name: string;
  readonly summary: string;
  readonly decision: ProtocolDecision;
}

// This member joined after the change. Run the active rule on a new set of facts.
export function futureCase(state: ProtocolState): FreshCase | null {
  const prior = state.history.at(-2);
  if (!prior) return null;
  const { rule, revision, guildId } = currentProtocol(state);
  if (rule.trap !== prior.rule.trap)
    return {
      name: 'Juniper Cove',
      summary:
        rule.trap === 'manual' ? 'Trap role selected' : 'Check passed with no other concerns',
      decision: cleanPass(state),
    };
  const ad = rule.advertising;
  const channel = actor.channels.find((entry) => entry.id === ad?.channelId) ?? actor.channels[0];
  const message = {
    id: '920000000000000022',
    authorId: '920000000000000023',
    channelId: channel.id,
    at: now,
  };
  const earlier = prior.rule.advertising?.repeat;
  const count =
    ad &&
    earlier &&
    (earlier.count !== ad.repeat.count || earlier.windowMinutes !== ad.repeat.windowMinutes)
      ? ad.repeat.count
      : 1;
  const other = actor.channels.find((entry) => entry.id !== channel.id)!;
  const context = Array.from({ length: count - 1 }, (_, i) => ({
    ...message,
    id: String(920000000000001000n + BigInt(i)),
    channelId: other.id,
    at: now - 1000 * (i + 1),
  }));
  return {
    name: 'Indigo Pine',
    summary:
      count === 1
        ? 'One portfolio post in #' + channel.name
        : count + ' unsolicited offers across channels in one minute',
    decision: evaluateAdvertising(state, {
      guildId,
      revision,
      identityCurrent: true,
      evidenceCurrent: true,
      message,
      context,
      independent: 'clear',
      assessment: {
        kind: 'pitch',
        messageId: message.id,
        invitationId: null,
        priorPitchIds: context.map((item) => item.id),
      },
    }),
  };
}
