import {
  decideAdvertising,
  decideTrap,
  type AdvertisingFacts,
  type ProtocolDecision,
  type TrapRoleFacts,
} from './decisions';
import { type ActiveProtocol, type ProtocolRule } from './model';

export interface ProtocolChange {
  readonly field: 'trap' | 'channelId' | 'invitedReplies' | 'repeat' | 'guidance';
  readonly before: string | NonNullable<ProtocolRule['advertising']>['repeat'] | null;
  readonly after: ProtocolChange['before'];
}
export interface ProtocolExample {
  readonly id: string;
  readonly label: string;
  readonly before: ProtocolDecision;
  readonly after: ProtocolDecision;
}
export interface ProtocolComparison {
  readonly changes: ProtocolChange[];
  readonly examples: ProtocolExample[];
}

// v1 uses only fictional members, channels, messages and fixed times. Keep fixtures replayable.
const binding = {
  guildId: '910000000000000001',
  revision: 1,
  identityCurrent: true,
  evidenceCurrent: true,
};
const exampleChannel = '910000000000000002';
const outside = '910000000000000003';

function synthetic(rule: ProtocolRule, channelId: string | null): ActiveProtocol {
  const advertising = rule.advertising;
  return {
    guildId: binding.guildId,
    revision: binding.revision,
    rule: {
      ...rule,
      advertising: advertising && {
        ...advertising,
        channelId: advertising.channelId === channelId ? exampleChannel : outside,
      },
    },
  };
}

function trapExamples(before: ActiveProtocol, after: ActiveProtocol): ProtocolExample[] {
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
  const cases: [string, string, TrapRoleFacts][] = [
    ['clean-pass', 'Check passed, no other concerns', pass],
    ['concurrent-report', 'Check passed, another report open', { ...pass, otherReport: true }],
    ['no-reply', 'Check delivered, no reply yet', { ...pass, response: 'none' }],
    [
      'failed-delivery',
      'Check could not be delivered',
      { ...pass, delivery: 'failed', response: 'none' },
    ],
    ['changed-case', 'Case changed during review', { ...pass, identityCurrent: false }],
  ];
  return cases.map(([id, label, facts]) => ({
    id,
    label,
    before: decideTrap(before, facts),
    after: decideTrap(after, facts),
  }));
}

function advertisingExamples(before: ActiveProtocol, after: ActiveProtocol): ProtocolExample[] {
  const message = {
    id: '910000000000000004',
    authorId: '910000000000000005',
    channelId: exampleChannel,
    at: 31 * 86_400_000,
  };
  const invitation = {
    id: '910000000000000006',
    authorId: '910000000000000007',
    channelId: outside,
    at: message.at - 30_000,
  };
  const pitch = {
    kind: 'pitch' as const,
    messageId: message.id,
    invitationId: null,
    priorPitchIds: [],
  };
  const ad: AdvertisingFacts = {
    ...binding,
    message,
    context: [],
    independent: 'clear',
    assessment: pitch,
  };
  // Exercise the boundary that changes when the count or time window is revised.
  const limits = [before.rule.advertising?.repeat, after.rule.advertising?.repeat].filter(
    (limit) => limit != null
  );
  const count = limits.length ? Math.min(...limits.map((limit) => limit.count)) : 3;
  const minutes = limits.length ? Math.max(...limits.map((limit) => limit.windowMinutes)) : 30;
  const offers = Array.from({ length: count - 1 }, (_, i) => ({
    ...message,
    id: String(910000000000000010n + BigInt(i)),
    channelId: outside,
    at: message.at - minutes * 60_000 + i,
  }));
  const cases: [string, string, AdvertisingFacts][] = [
    ['portfolio', 'One portfolio post in the selected channel', ad],
    [
      'invited',
      'Reply to a commission request elsewhere',
      {
        ...ad,
        message: { ...message, channelId: outside },
        context: [invitation],
        assessment: { ...pitch, invitationId: invitation.id },
      },
    ],
    [
      'repeated',
      count + ' unsolicited pitches across channels in ' + minutes + ' minutes',
      {
        ...ad,
        context: offers,
        assessment: { ...pitch, priorPitchIds: offers.map((offer) => offer.id) },
      },
    ],
    ['fraud', 'Payment scam reported in the selected channel', { ...ad, independent: 'fraud' }],
  ];
  return cases.map(([id, label, facts]) => ({
    id,
    label,
    before: decideAdvertising(before, facts),
    after: decideAdvertising(after, facts),
  }));
}

export function compareRules(previous: ProtocolRule, next: ProtocolRule): ProtocolComparison {
  const changes: ProtocolChange[] = [];
  for (const field of ['trap', 'channelId', 'invitedReplies', 'repeat', 'guidance'] as const) {
    const before =
      field === 'trap' || field === 'guidance'
        ? previous[field]
        : (previous.advertising?.[field] ?? null);
    const after =
      field === 'trap' || field === 'guidance' ? next[field] : (next.advertising?.[field] ?? null);
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ field, before, after });
  }
  const channel = next.advertising?.channelId ?? previous.advertising?.channelId ?? null;
  const before = synthetic(previous, channel);
  const after = synthetic(next, channel);
  const examples: ProtocolExample[] = [];
  if (previous.trap !== next.trap) examples.push(...trapExamples(before, after));
  if (changes.some(({ field }) => field !== 'trap'))
    examples.push(...advertisingExamples(before, after));
  return { changes, examples };
}
