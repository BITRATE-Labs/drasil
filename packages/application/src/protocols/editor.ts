import { z } from 'zod';
import {
  currentProtocol,
  invitedRepliesSchema,
  protocolId,
  repeatSchema,
  PROTOCOL_GUIDANCE_LIMIT,
  type ProtocolChannel,
  type ProtocolEdit,
  type ProtocolRule,
  type ProtocolState,
} from './model';

export const protocolEditRequestSchema = z.strictObject({
  text: z
    .string()
    .max(PROTOCOL_GUIDANCE_LIMIT + 10)
    .trim()
    .min(1),
  pass: z.enum(['staff', 'restore']).optional(),
  channelId: protocolId.optional(),
  invitedReplies: invitedRepliesSchema.optional(),
  repeat: repeatSchema.optional(),
});
export type ProtocolEditRequest = z.infer<typeof protocolEditRequestSchema>;
export type ProtocolEditResult =
  | { kind: 'edit'; edit: ProtocolEdit }
  | {
      kind: 'question';
      field: Exclude<keyof ProtocolEditRequest, 'text'>;
      question: string;
      stricter?: boolean;
    }
  | { kind: 'unsupported'; message: string };

const unsupported: ProtocolEditResult = {
  kind: 'unsupported',
  message: 'No change proposed. Edit your sentence or choose one change from the list.',
};

function trap(mode: 'manual' | 'staff' | 'restore'): ProtocolEditResult {
  return { kind: 'edit', edit: { kind: 'trap', mode } };
}

function trapRequest(
  sentence: string,
  pass: ProtocolEditRequest['pass'],
  manual: boolean
): ProtocolEditResult | null {
  const check =
    /^(?:send|run|require) (?:a )?(?:check|captcha) (?:for trap[- ]role cases|when (?:someone|a member) (?:picks|takes|selects) the trap[- ]role)$/;
  const conflict =
    /^(?:restore access and send clean passes to staff|send clean passes to staff and restore access)$/;
  const checkMembers = /^check members who (?:pick|take|select) the trap[- ]role$/;
  if (check.test(sentence) || checkMembers.test(sentence) || conflict.test(sentence)) {
    return pass
      ? trap(pass)
      : {
          kind: 'question',
          field: 'pass',
          question: 'Who should decide whether to restore access after a clean check?',
        };
  }
  if (pass) return unsupported;
  if (
    /^(?:handle trap[- ]role cases manually|(?:pause|disable|stop) trap[- ]role checks|(?:(?:do not|don't) send|stop sending) (?:checks|a check|a captcha) for trap[- ]role cases)$/.test(
      sentence
    )
  )
    return trap('manual');
  if (
    /^(?:turn off automatic restoration|(?:do not|don't) restore access (?:automatically|after a clean check))$/.test(
      sentence
    )
  )
    return trap(manual ? 'manual' : 'staff');
  if (
    /^let (?:staff|moderators) decide after (?:someone passes|they pass)(?: the (?:check|captcha))?$/.test(
      sentence
    ) ||
    /^(?:(?:send|route) (?:clean )?passes to (?:staff|moderators)(?: for review)?|(?:keep|leave) (?:clean )?passes for staff review)$/.test(
      sentence
    )
  )
    return trap('staff');
  if (
    /^(?:if|when) (?:they pass|someone passes) the (?:check|captcha),? restore access$/.test(
      sentence
    )
  )
    return trap('restore');
  const restore =
    /^(?:restore access|give access back) (?:after a (?:clean|successful) (?:check|captcha)|when the (?:check|captcha) passes)(?:,? unless (?:there's|there is) another report)?$/;
  return restore.test(sentence) ? trap('restore') : null;
}

const repeatQuestion: ProtocolEditResult = {
  kind: 'question',
  field: 'repeat',
  question: 'How many distinct pitches in what time window should trigger review?',
};

function explicitRepeat(explicit: RegExpExecArray): ProtocolEditResult {
  const [, count, amount, unit] = explicit;
  const minutes = unit.startsWith('d') ? 1440 : unit.startsWith('h') ? 60 : 1;
  const parsed = repeatSchema.safeParse({
    count: Number(count),
    windowMinutes: Number(amount) * minutes,
  });
  if (!parsed.success)
    return {
      kind: 'unsupported',
      message: 'Choose 2 to 20 pitches and a window between one minute and 30 days.',
    };
  return { kind: 'edit', edit: { kind: 'repeat', ...parsed.data } };
}

function repeatRequest(
  sentence: string,
  answer: ProtocolEditRequest['repeat'],
  previous: ProtocolEditRequest['repeat']
): ProtocolEditResult | null {
  const explicit =
    /^(?:flag|review|report) (\d{1,2}) (?:(?:distinct|unsolicited|repeat) )?pitches (?:in|within) (\d{1,5}) (minutes?|mins?|hours?|hrs?|days?)$/.exec(
      sentence
    );
  const stricter = /^(?:be stricter about|lower the limit for) repeat pitches$/.test(sentence);
  const change = sentence === 'change the repeat limit';
  if (!explicit && !stricter && !change) return null;
  if (!previous)
    return {
      kind: 'unsupported',
      message: 'Set the advertising exception before changing its repeat limit.',
    };
  if (change)
    return answer ? { kind: 'edit', edit: { kind: 'repeat', ...answer } } : repeatQuestion;

  if (explicit) return answer ? unsupported : explicitRepeat(explicit);

  if (
    !answer ||
    answer.count > previous.count ||
    answer.windowMinutes < previous.windowMinutes ||
    (answer.count === previous.count && answer.windowMinutes === previous.windowMinutes)
  )
    return {
      kind: 'question',
      field: 'repeat',
      stricter: true,
      question: 'What lower pitch count or longer time window should trigger review?',
    };
  return { kind: 'edit', edit: { kind: 'repeat', ...answer } };
}

export const CHOOSE_ADVERTISING_CHANNEL = 'Choose an advertising channel.';

// Preserve channel names verbatim. Names containing sentence punctuation, spaces or
// other syntax can always be selected by ID without treating them as instructions.
export function protocolChannelSelection(
  text: string,
  channels: readonly ProtocolChannel[]
): { explicit: boolean; matches: ProtocolChannel[] } | null {
  const request = text
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^please,? /i, '');
  const explicit = request.toLowerCase() === CHOOSE_ADVERTISING_CHANNEL.toLowerCase();
  const token =
    /^(?:artists can advertise|allow (?:commissions|advertising|portfolio posts|artists to advertise)) in #?(.+)$/i.exec(
      request
    )?.[1];
  const name = token
    ?.replace(/[.!]$/, '')
    .replace(/[.,] stop sending those to us unless (?:they['’]re|they are) spamming people$/i, '');
  if (!explicit) {
    if (
      !name ||
      !/^[\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d_-]{1,100}$/u.test(
        name
      )
    )
      return null;
    if (token !== name && channels.some((channel) => channel.name === token)) return null;
  }
  const matches = channels.filter(
    (channel) => (explicit || channel.name === name) && protocolId.safeParse(channel.id).success
  );
  return { explicit, matches };
}

const directRequest = (
  sentence: string,
  text: string,
  pass: ProtocolEditRequest['pass'],
  rule: ProtocolRule
): ProtocolEditResult | null => {
  const existing = rule.advertising;
  const decision = trapRequest(sentence, pass, rule.trap === 'manual');
  if (decision) return decision;
  if (existing) {
    const replies = /^allow invited replies$/.test(sentence)
      ? 'allow'
      : /^(?:send invited replies to staff|review invited replies)$/.test(sentence)
        ? 'review'
        : null;
    if (replies)
      return {
        kind: 'edit',
        edit: { kind: 'advertising', ...existing, invitedReplies: replies },
      };
  }
  if (/^guidance:\s*\S/i.test(text)) {
    const guidance = text.slice('guidance:'.length).trim();
    return guidance.length <= PROTOCOL_GUIDANCE_LIMIT
      ? { kind: 'edit', edit: { kind: 'guidance', text: guidance } }
      : unsupported;
  }
  if (
    /^(?:handle advertising manually|(?:stop applying|disable) the advertising exception)$/.test(
      sentence
    )
  )
    return { kind: 'edit', edit: { kind: 'manualAdvertising' } };

  return null;
};

function advertisingEdit(
  input: ProtocolEditRequest,
  selected: ProtocolChannel,
  existing: ProtocolRule['advertising']
): ProtocolEditResult {
  const { invitedReplies, repeat } = input;
  const invited = invitedReplies ?? existing?.invitedReplies;
  if (!invited)
    return {
      kind: 'question',
      field: 'invitedReplies',
      question:
        'Should staff review replies to commission requests in any channel, including the selected one?',
    };
  const threshold = repeat ?? existing?.repeat;
  if (!threshold) return repeatQuestion;
  return {
    kind: 'edit',
    edit: {
      kind: 'advertising',
      channelId: selected.id,
      invitedReplies: invited,
      repeat: threshold,
    },
  };
}

function advertisingRequest(
  input: ProtocolEditRequest,
  channels: readonly ProtocolChannel[],
  existing: ProtocolRule['advertising']
): ProtocolEditResult {
  const { text, channelId, invitedReplies, repeat } = input;
  const selection = protocolChannelSelection(text, channels);
  if (!selection || (existing && (invitedReplies || repeat))) return unsupported;
  const { explicit, matches } = selection;
  if (!matches.length)
    return {
      kind: 'unsupported',
      message: channels.length
        ? 'No visible channel matches. Choose an advertising channel from the list.'
        : 'No channel is visible for an advertising exception.',
    };
  const selected = channelId
    ? matches.find((channel) => channel.id === channelId)
    : !explicit && matches.length === 1
      ? matches[0]
      : undefined;
  if (channelId && !selected) return unsupported;
  if (!selected)
    return {
      kind: 'question',
      field: 'channelId',
      question: explicit
        ? 'Which channel should allow portfolio posts?'
        : 'Which channel with that name should allow portfolio posts?',
    };

  return advertisingEdit(input, selected, existing);
}

// Match complete requests only. Guidance is data for contextual assessment and never an action.
export function resolveProtocolEdit(
  state: ProtocolState,
  request: ProtocolEditRequest,
  channels: readonly ProtocolChannel[]
): ProtocolEditResult {
  const input = protocolEditRequestSchema.safeParse(request);
  if (!input.success) return unsupported;
  const { text, pass, channelId, invitedReplies, repeat } = input.data;
  const sentence = text
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^please,? /, '')
    .replace(/[.!]$/, '')
    .trim();
  const rule = currentProtocol(state).rule;
  const existing = rule.advertising;
  if (!channelId && !invitedReplies && !repeat) {
    const direct = directRequest(sentence, text, pass, rule);
    if (direct) return direct;
  }
  if (pass) return unsupported;
  if (!channelId && !invitedReplies) {
    const threshold = repeatRequest(sentence, repeat, existing?.repeat);
    if (threshold) return threshold;
  }
  return advertisingRequest(input.data, channels, existing);
}
