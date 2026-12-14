import { z } from 'zod';
import {
  currentProtocol,
  invitedRepliesSchema,
  protocolId,
  repeatSchema,
  PROTOCOL_GUIDANCE_LIMIT,
  type ProtocolChannel,
  type ProtocolEdit,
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
  | { kind: 'question'; field: Exclude<keyof ProtocolEditRequest, 'text'>; question: string }
  | { kind: 'unsupported'; message: string };

const unsupported: ProtocolEditResult = {
  kind: 'unsupported',
  message:
    'Try one change, such as “Send clean passes to staff” or “Flag 2 pitches in 30 minutes”. Use Guidance for assessment instructions.',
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
  if (check.test(sentence) || conflict.test(sentence)) {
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
    /^(?:handle trap[- ]role cases manually|(?:pause|disable|stop) trap[- ]role checks|(?:do not|don't) send (?:checks|a check|a captcha) for trap[- ]role cases)$/.test(
      sentence
    )
  )
    return trap('manual');
  if (/^(?:do not|don't) restore access (?:automatically|after a clean check)$/.test(sentence))
    return trap(manual ? 'manual' : 'staff');
  if (
    /^(?:(?:send|route) (?:clean )?passes to (?:staff|moderators)(?: for review)?|(?:keep|leave) (?:clean )?passes for staff review)$/.test(
      sentence
    )
  )
    return trap('staff');
  const restore =
    /^(?:restore access|give access back) (?:after a (?:clean|successful) (?:check|captcha)|when the (?:check|captcha) passes)(?:,? unless (?:there's|there is) another report)?$/;
  return restore.test(sentence) ? trap('restore') : null;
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
  if (!explicit && !stricter) return null;
  if (!previous)
    return {
      kind: 'unsupported',
      message: 'Set the advertising exception before changing its repeat limit.',
    };
  if (explicit) {
    if (answer) return unsupported;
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
  if (
    !answer ||
    answer.count > previous.count ||
    answer.windowMinutes < previous.windowMinutes ||
    (answer.count === previous.count && answer.windowMinutes === previous.windowMinutes)
  )
    return {
      kind: 'question',
      field: 'repeat',
      question: 'What lower pitch count or longer time window should trigger review?',
    };
  return { kind: 'edit', edit: { kind: 'repeat', ...answer } };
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
    const decision = trapRequest(sentence, pass, rule.trap === 'manual');
    if (decision) return decision;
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
  }
  if (pass) return unsupported;
  if (!channelId && !invitedReplies) {
    const threshold = repeatRequest(sentence, repeat, existing?.repeat);
    if (threshold) return threshold;
  }
  const match =
    /^(?:artists can advertise|allow (?:commissions|advertising|portfolio posts|artists to advertise)) in #?([a-z0-9_-]{1,100})(?:[.,] stop sending those to us unless (?:they're|they are) spamming people)?$/.exec(
      sentence
    );
  if (!match) return unsupported;
  const matches = channels.filter(
    (channel) => channel.name.toLowerCase() === match[1] && protocolId.safeParse(channel.id).success
  );
  if (!matches.length)
    return {
      kind: 'unsupported',
      message: 'That channel name does not match a channel in this server.',
    };
  const selected = channelId
    ? matches.find((channel) => channel.id === channelId)
    : matches.length === 1
      ? matches[0]
      : undefined;
  if (!selected)
    return {
      kind: 'question',
      field: 'channelId',
      question: 'Which channel with that name should allow portfolio posts?',
    };
  const invited = invitedReplies ?? existing?.invitedReplies;
  if (!invited)
    return {
      kind: 'question',
      field: 'invitedReplies',
      question: 'Should staff review an artist answering a commission request in another channel?',
    };
  const threshold = repeat ?? existing?.repeat;
  if (!threshold)
    return {
      kind: 'question',
      field: 'repeat',
      question: 'How many distinct pitches in what time window should trigger review?',
    };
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
