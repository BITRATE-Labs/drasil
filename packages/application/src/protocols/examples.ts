import {
  decideAdvertising,
  decideTrap,
  type AdvertisingFacts,
  type ProtocolDecision,
  type TrapRoleFacts,
} from './decisions';
import { type ActiveProtocol, type ProtocolRule } from './model';

export interface ProtocolChange {
  readonly field:
    'trap' | 'channelId' | 'invitedReplies' | 'repeat' | 'guidance' | 'advertisingMode';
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
  readonly requiresTrapSetup?: boolean;
  readonly advertisingNotice?: string;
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

type AdvertisingExample = [string, string, AdvertisingFacts];

function pitch(id: string, channelId = exampleChannel): AdvertisingFacts {
  return {
    ...binding,
    repeatHistoryComplete: true,
    message: { id, authorId: '910000000000000005', channelId, at: 31 * 86_400_000 },
    context: [],
    independent: 'clear',
    assessment: { kind: 'pitch', messageId: id, invitationId: null, priorPitchIds: [] },
  };
}

function repeatExample(
  id: 'repeated' | 'spaced',
  count: number,
  minutes: number,
  outsideMinutes = 0
): AdvertisingExample {
  // Each scenario has its own range of IDs, including its latest message.
  const base = id === 'repeated' ? 910000000000000100n : 910000000000000200n;
  const facts = pitch(String(base));
  // For a shorter window, place every prior pitch strictly between the two limits.
  // Otherwise put the oldest exactly on the inclusive boundary.
  const ages = Array.from({ length: count - 1 }, (_, i) =>
    outsideMinutes
      ? outsideMinutes + ((i + 1) * (minutes - outsideMinutes)) / count
      : ((i + 1) * minutes) / (count - 1)
  );
  const context = ages.map((age, i) => ({
    ...facts.message,
    id: String(base + BigInt(i + 1)),
    channelId: outside,
    at: facts.message.at - Math.round(age * 60_000),
  }));
  const timing = !outsideMinutes
    ? 'First pitch ' + minutes + (minutes === 1 ? ' minute ago.' : ' minutes ago.')
    : ages.length === 2 && ages.every(Number.isInteger)
      ? 'Earlier pitches ' + ages.join(' and ') + ' minutes ago.'
      : 'All earlier pitches between ' + outsideMinutes + ' and ' + minutes + ' minutes ago.';
  return [
    id,
    count + ' unsolicited pitches including this post. ' + timing,
    {
      ...facts,
      context,
      assessment: {
        kind: 'pitch',
        messageId: facts.message.id,
        invitationId: null,
        priorPitchIds: context.map((item) => item.id),
      },
    },
  ];
}

function advertisingExamples(before: ActiveProtocol, after: ActiveProtocol): ProtocolExample[] {
  const reply = pitch('910000000000000008', outside);
  const invitation = {
    id: '910000000000000006',
    authorId: '910000000000000007',
    channelId: outside,
    at: reply.message.at - 30_000,
  };
  const cases: AdvertisingExample[] = [
    ['portfolio', 'One portfolio post in the selected channel', pitch('910000000000000004')],
    [
      'invited',
      'Reply to a commission request elsewhere',
      {
        ...reply,
        context: [invitation],
        assessment: {
          kind: 'pitch',
          messageId: reply.message.id,
          invitationId: invitation.id,
          priorPitchIds: [],
        },
      },
    ],
  ];
  const limits = [before.rule.advertising?.repeat, after.rule.advertising?.repeat]
    .filter((limit) => limit != null)
    .sort((a, b) => a.count - b.count);
  const [lower = { count: 3, windowMinutes: 30 }, higher = lower] = limits;
  const equalCount = lower.count === higher.count;
  const minutes = equalCount ? Math.max(lower.windowMinutes, higher.windowMinutes) : 1;
  cases.push(repeatExample('repeated', lower.count, minutes));
  if (!equalCount && lower.windowMinutes < higher.windowMinutes)
    cases.push(repeatExample('spaced', higher.count, higher.windowMinutes, lower.windowMinutes));
  cases.push([
    'fraud',
    'Payment scam reported in the selected channel',
    { ...pitch('910000000000000009'), independent: 'fraud' },
  ]);
  return cases.map(([id, label, facts]) => ({
    id,
    label,
    before: decideAdvertising(before, facts),
    after: decideAdvertising(after, facts),
  }));
}

function ruleValue(
  rule: ProtocolRule,
  field: Exclude<ProtocolChange['field'], 'advertisingMode'>
): ProtocolChange['before'] {
  return field === 'trap' || field === 'guidance'
    ? rule[field]
    : (rule.advertising?.[field] ?? null);
}

export function compareRules(previous: ProtocolRule, next: ProtocolRule): ProtocolComparison {
  const changes: ProtocolChange[] = [];
  if (previous.manualAdvertising !== next.manualAdvertising) {
    const mode = (rule: ProtocolRule): string =>
      rule.manualAdvertising
        ? 'Staff review only'
        : rule.advertising
          ? 'Channel and invitation rules'
          : 'Server message settings';
    changes.push({ field: 'advertisingMode', before: mode(previous), after: mode(next) });
  }
  for (const field of ['trap', 'channelId', 'invitedReplies', 'repeat', 'guidance'] as const) {
    const before = ruleValue(previous, field);
    const after = ruleValue(next, field);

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
