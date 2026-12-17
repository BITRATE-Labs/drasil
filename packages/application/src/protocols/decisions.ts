import { z } from 'zod';
import {
  activeRule,
  protocolId,
  protocolStateSchema,
  revisionNumber,
  type ActiveProtocol,
  type ProtocolState,
} from './model';

// The adapter binds the member, case or message and rereads its evidence before deciding.
const binding = {
  guildId: protocolId,
  revision: revisionNumber,
  identityCurrent: z.boolean(),
  evidenceCurrent: z.boolean(),
};
const trapFacts = z.strictObject({
  ...binding,
  trapRoleCase: z.boolean(),
  checkReady: z.boolean(),
  otherReport: z.boolean(),
  otherCase: z.boolean(),
  otherSignal: z.boolean(),
  delivery: z.enum(['not_sent', 'unconfirmed', 'failed', 'delivered']),
  response: z.enum(['none', 'passed', 'failed', 'expired']),
});
export type TrapRoleFacts = z.infer<typeof trapFacts>;

const message = z.strictObject({
  id: protocolId,
  channelId: protocolId,
  authorId: protocolId,
  at: z.number().int().nonnegative(),
});
const contextLimit = 20;
// The adapter resolves provider indices to existing messages. The assessment cannot select an action.
export const advertisingAssessmentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unavailable') }),
  z.strictObject({ kind: z.literal('uncertain'), messageId: protocolId }),
  z.strictObject({ kind: z.literal('unrelated'), messageId: protocolId }),
  z.strictObject({
    kind: z.literal('pitch'),
    messageId: protocolId,
    invitationId: protocolId.nullable(),
    priorPitchIds: z.array(protocolId).max(contextLimit),
  }),
]);
export type AdvertisingAssessment = z.infer<typeof advertisingAssessmentSchema>;
const advertisingFacts = z.strictObject({
  ...binding,
  repeatHistoryComplete: z.boolean(),
  message,
  context: z.array(message).max(contextLimit),
  independent: z.enum(['clear', 'fraud', 'watchlist', 'report']),
  assessment: advertisingAssessmentSchema,
});
export type AdvertisingFacts = z.infer<typeof advertisingFacts>;

type TrapOutcome = 'manual' | 'send_check' | 'wait' | 'staff' | 'restore';
type AdvertisingOutcome = 'allow' | 'staff' | 'unchanged';
export interface ProtocolDecision<
  Outcome extends TrapOutcome | AdvertisingOutcome = TrapOutcome | AdvertisingOutcome,
> {
  readonly outcome: Outcome;
  readonly reason: string;
  readonly evidenceIds: readonly string[];
}

function staff(reason: string, evidenceIds: string[] = []): ProtocolDecision<'staff'> {
  return { outcome: 'staff', reason, evidenceIds };
}

function changed(
  active: ActiveProtocol,
  facts: Pick<TrapRoleFacts, keyof typeof binding>
): ProtocolDecision<'staff'> | null {
  if (active.guildId !== facts.guildId || !facts.identityCurrent)
    return staff('The member or case changed. Check the current record.');
  if (active.revision !== facts.revision) return staff('The rule changed during review.');
  if (!facts.evidenceCurrent) return staff('The evidence changed during review.');
  return null;
}

export function decideTrap(
  active: ActiveProtocol,
  facts: TrapRoleFacts
): ProtocolDecision<TrapOutcome> {
  const stale = changed(active, facts);
  if (stale) return stale;
  if (active.rule.trap === 'manual')
    return { outcome: 'manual', reason: 'Staff handle trap-role cases manually.', evidenceIds: [] };
  if (!facts.trapRoleCase || !facts.checkReady)
    return staff('The trap role or check is unavailable.');
  if (facts.otherReport) return staff('Another report needs review.');
  if (facts.otherCase) return staff('Another case is open.');
  if (facts.otherSignal) return staff('Separate evidence needs review.');
  if (facts.delivery === 'not_sent' && facts.response === 'none')
    return {
      outcome: 'send_check',
      reason: 'The trap role is the only concern. Send the check.',
      evidenceIds: [],
    };
  if (facts.delivery !== 'delivered') return staff('Delivery failed or could not be confirmed.');
  if (facts.response === 'none')
    return { outcome: 'wait', reason: 'Check delivered. Waiting for a reply.', evidenceIds: [] };
  if (facts.response !== 'passed') return staff('The check expired or failed.');
  if (active.rule.trap === 'staff')
    return staff('Check passed. Staff decide whether to restore access.');
  return {
    outcome: 'restore',
    reason: 'Check passed with no other open case, report or concern.',
    evidenceIds: [],
  };
}

export function evaluateTrapRole(
  state: ProtocolState,
  facts: TrapRoleFacts
): ProtocolDecision<TrapOutcome> {
  const policy = protocolStateSchema.safeParse(state);
  const evidence = trapFacts.safeParse(facts);
  if (!policy.success || !evidence.success)
    return staff('The current rule or check evidence is incomplete.');
  return decideTrap(activeRule(policy.data), evidence.data);
}

function indexPitchEvidence(
  message: AdvertisingFacts['message'],
  context: AdvertisingFacts['context']
): Map<string, AdvertisingFacts['message']> | null {
  const prior = new Map([[message.id, message]]);
  for (const item of context) {
    const existing = prior.get(item.id);
    if (
      existing &&
      (existing.at !== item.at ||
        existing.authorId !== item.authorId ||
        existing.channelId !== item.channelId)
    )
      return null;
    prior.set(item.id, item);
  }
  return prior;
}

function isPriorInvitation(
  message: AdvertisingFacts['message'],
  invitation: AdvertisingFacts['message'] | undefined
): invitation is AdvertisingFacts['message'] {
  return (
    !!invitation &&
    invitation.id !== message.id &&
    invitation.channelId === message.channelId &&
    invitation.authorId !== message.authorId &&
    invitation.at < message.at
  );
}

function evaluatePitch(
  rule: NonNullable<ActiveProtocol['rule']['advertising']>,
  facts: AdvertisingFacts,
  assessment: Extract<AdvertisingAssessment, { kind: 'pitch' }>,
  prior: ReadonlyMap<string, AdvertisingFacts['message']>,
  evidenceIds: string[]
): ProtocolDecision<AdvertisingOutcome> {
  const { message } = facts;
  const windowStart = message.at - rule.repeat.windowMinutes * 60_000;
  for (const id of new Set(assessment.priorPitchIds)) {
    if (id === message.id) continue;
    const offer = prior.get(id);
    if (!offer || offer.authorId !== message.authorId || offer.at > message.at)
      return staff('A cited offer could not be verified.', evidenceIds);
    if (offer.at >= windowStart) evidenceIds.push(id);
  }
  if (assessment.invitationId) {
    const invitation = prior.get(assessment.invitationId);
    if (!isPriorInvitation(message, invitation))
      return staff('The commission request could not be verified.', evidenceIds);
    const invitationEvidence = [message.id, invitation.id];
    return rule.invitedReplies === 'allow'
      ? {
          outcome: 'allow',
          reason: 'A different member requested this offer in the same channel.',
          evidenceIds: invitationEvidence,
        }
      : staff('Staff review replies to commission requests.', invitationEvidence);
  }
  if (evidenceIds.length >= rule.repeat.count)
    return staff(
      evidenceIds.length + ' distinct pitches within ' + rule.repeat.windowMinutes + ' minutes.',
      evidenceIds
    );
  if (message.channelId !== rule.channelId)
    return staff('Unsolicited pitch outside the permitted channel.', evidenceIds);
  if (!facts.repeatHistoryComplete)
    return staff(
      'Recent message history may be missing earlier offers. Check for repeat pitches.',
      evidenceIds
    );
  return {
    outcome: 'allow',
    reason: 'Permitted channel. The repeat limit has not been reached.',
    evidenceIds,
  };
}

export function decideAdvertising(
  active: ActiveProtocol,
  facts: AdvertisingFacts
): ProtocolDecision<AdvertisingOutcome> {
  const stale = changed(active, facts);
  if (stale) return stale;
  const rule = active.rule.advertising;
  if (!rule && !active.rule.manualAdvertising)
    return {
      outcome: 'unchanged',
      reason: 'The server’s ordinary message response applies.',
      evidenceIds: [],
    };
  const { message, assessment, context, independent } = facts;
  const evidenceIds = [message.id];
  if (independent !== 'clear')
    return staff('Separate ' + independent + ' evidence needs review.', evidenceIds);
  if (assessment.kind === 'unavailable')
    return staff('The pitch assessment is unavailable.', evidenceIds);
  if (assessment.messageId !== message.id || assessment.kind === 'uncertain')
    return staff('The message or invitation is unclear.', evidenceIds);
  const prior = indexPitchEvidence(message, context);
  if (!prior) return staff('The same message has conflicting evidence.', evidenceIds);
  if (assessment.kind === 'unrelated')
    return {
      outcome: 'unchanged',
      reason: 'This message is unrelated to advertising.',
      evidenceIds,
    };
  if (!rule) return staff('Advertising goes to staff for review.', evidenceIds);

  return evaluatePitch(rule, facts, assessment, prior, evidenceIds);
}

export function evaluateAdvertising(
  state: ProtocolState,
  facts: AdvertisingFacts
): ProtocolDecision<AdvertisingOutcome> {
  const policy = protocolStateSchema.safeParse(state);
  const evidence = advertisingFacts.safeParse(facts);
  if (!policy.success || !evidence.success)
    return staff('The current rule or pitch evidence is incomplete.');
  return decideAdvertising(activeRule(policy.data), evidence.data);
}
