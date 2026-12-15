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
    { id: '920000000000000005', name: 'gallery', category: 'Artwork' },
    { id: '920000000000000006', name: 'gallery', category: 'Photography' },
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
  readonly kind: 'trap' | 'report' | 'pitch' | 'reportedPass';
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
function passedCheck(state: ProtocolState, otherReport = false) {
  return evaluateTrapRole(state, {
    guildId: actor.guildId,
    revision: currentProtocol(state).revision,
    identityCurrent: true,
    evidenceCurrent: true,
    trapRoleCase: true,
    checkReady: true,
    otherReport,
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
      summary: 'Passed verification, still restricted',
      source: 'River’s reply · 2 minutes ago',
      evidence:
        'I picked the wrong role while setting up my profile. I finished the check. Can I get back in?',
      context:
        'Drasil restricted River for picking a role meant to catch bots. There are no other reports, warnings or open cases.',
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
      summary: 'Waiting for a reply',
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
      action: 'Edit rule',
      prompt:
        rule.trap === 'staff'
          ? 'Even after passing, members wait for a moderator to let them back in.'
          : rule.trap === 'restore'
            ? 'Drasil restores access after a successful check unless something else needs review.'
            : 'Moderators handle new cases without an automatic check.',
    };
  if (item?.kind === 'reportedPass')
    return {
      action: 'Edit rule',
      prompt: 'A report always goes to a moderator, even when the member passes verification.',
    };
  if (item?.kind === 'pitch')
    return {
      action: 'Edit rule',
      prompt: rule.advertising
        ? 'When should repeated pitches go to staff?'
        : 'Allow portfolios in one channel and send repeated pitches to staff for review.',
      initialText: rule.advertising
        ? 'Be stricter about repeat pitches.'
        : 'Allow advertising in #self-promo.',
    };
  return {
    action: 'Review rules',
    initialText: '',
    prompt: item
      ? 'Drasil leaves payment reports for moderators, even when advertising is allowed.'
      : 'See how a rule changes the next case.',
  };
}

// Show the consequences of the exact change before it can affect a new example.
export function previewAutomaticAccess(state: ProtocolState) {
  const draft = draftProtocol(state, { kind: 'trap', mode: 'restore' }, actor);
  return {
    comparison: compareProtocol(state, draft),
    rehearsal: rehearseProtocol(state, draft, actor),
  };
}

export function nextAccessChecks(state: ProtocolState) {
  return [
    {
      id: '920000000000000015',
      name: 'Juniper Cove',
      summary: 'No other concerns',
      decision: passedCheck(state),
    },
    {
      id: '920000000000000016',
      name: 'Ash Reed',
      summary: 'Open report',
      decision: passedCheck(state, true),
    },
  ] as const;
}

export function tryAutomaticAccess(practice: Practice, rehearsal: ProtocolRehearsal): Practice {
  const state = activateProtocol(practice.state, rehearsal, actor, rehearsal.expectedRevision);
  const [, reported] = nextAccessChecks(state);
  // Only the member who still needs a decision enters the queue. Earlier cases stay intact.
  if (reported.decision.outcome !== 'staff') return { ...practice, state };
  const review: PracticeCase = {
    id: reported.id,
    name: reported.name,
    kind: 'reportedPass',
    summary: 'Passed verification with an open report',
    context:
      'Ash passed the same check as Juniper. Drasil kept the restriction because another member reported an unsolicited invite.',
    source: 'Member report · Direct message',
    evidence:
      'Ash sent me an invite to another server right after I joined. I’ve never spoken to them.',
    reasonRequired: false,
    alternative: 'followUp',
    dueAt: now,
    activity: 'evidence',
    activityAt: now,
  };
  return { ...practice, state, cases: [...practice.cases, review] };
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
  if (rule.trap !== prior.rule.trap) {
    const [member] = nextAccessChecks(state);
    return {
      ...member,
      summary:
        rule.trap === 'manual' ? 'Trap role selected' : 'Check passed with no other concerns',
    };
  }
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
      repeatHistoryComplete: true,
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
