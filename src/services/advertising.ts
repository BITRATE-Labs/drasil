import {
  currentProtocol,
  evaluateAdvertising,
  type AdvertisingAssessment,
  type AdvertisingFacts,
  type ProtocolState,
} from '@drasil/application';
import type { Message } from 'discord.js';
import { z } from 'zod';
import {
  MESSAGE_CONTEXT_PREVIEW_MAX_LENGTH,
  MESSAGE_CONTEXT_USER_LIMIT,
  type IMessageContextRepository,
} from '../repositories/MessageContextRepository';
import type { MessageContext } from '../repositories/types';
import type { GPTProfileAnalysis, UserProfileData } from './GPTService';
import type { JevProfileAnalysis } from './JevService';

export interface AdvertisingSource {
  message: Message;
  history?: MessageContext[];
  channel: Message[];
  repository: IMessageContextRepository;
}

export interface AdvertisingPrompt {
  guidance: string;
  messages: { index: number; author: 'sender' | 'other'; text: string }[];
}

export const advertisingObservationSchema = z.strictObject({
  kind: z.enum(['pitch', 'uncertain', 'unrelated']),
  current_index: z.number().int(),
  prior_pitch_indices: z.array(z.number().int()).max(MESSAGE_CONTEXT_USER_LIMIT),
  invitation_index: z.number().int().nullable(),
});
export type AdvertisingObservation =
  z.infer<typeof advertisingObservationSchema> | { kind: 'unavailable' };

export interface AdvertisingTrace {
  revision: number | null;
  outcome: 'staff' | 'allow';
  evidenceIds: readonly string[];
  reason: string;
}

type Reference = AdvertisingFacts['message'];
interface Evidence {
  ref: Reference;
  text: string;
  truncated: boolean;
}

interface AdvertisingScan {
  source: AdvertisingSource;
  guildId: string;
  revision: number | null;
  prompt?: AdvertisingPrompt;
  evidence: Evidence[];
  complete: boolean;
}

function discordEvidence(message: Message): Evidence {
  const text = message.content.trim();
  return {
    ref: {
      id: message.id,
      authorId: message.author.id,
      channelId: message.channelId,
      at: message.createdTimestamp,
    },
    text,
    truncated: text.length > MESSAGE_CONTEXT_PREVIEW_MAX_LENGTH,
  };
}

function storedEvidence(row: MessageContext): Evidence {
  return {
    ref: {
      id: row.message_id,
      authorId: row.user_id,
      channelId: row.channel_id ?? '',
      at: row.created_at.getTime(),
    },
    text: row.content_preview,
    truncated:
      typeof row.content_features.length === 'number' &&
      row.content_features.length > row.content_preview.length,
  };
}

function sameEvidence(left: Evidence, right: Evidence): boolean {
  return (
    left.ref.id === right.ref.id &&
    left.ref.authorId === right.ref.authorId &&
    left.ref.channelId === right.ref.channelId &&
    left.ref.at === right.ref.at &&
    left.text === right.text &&
    left.truncated === right.truncated
  );
}

export function redactIdentifiers(text: string): string {
  return text.replace(/\d{17,20}/g, '[id removed]');
}

// Jev needs its usual chronological strings, without private identifiers or unqualified history.
export function advertisingProfile(
  profile: UserProfileData,
  scan: AdvertisingScan
): UserProfileData {
  const rows = scan.prompt?.messages;
  const messages = rows
    ? [
        ...rows
          .slice(1)
          .filter((row) => row.author === 'sender')
          .map((row) => row.text),
        rows[0].text,
      ]
    : profile.recentMessages;
  const channel = rows
    ? rows.filter((row) => row.author === 'other').map((row) => 'other_user: ' + row.text)
    : profile.channelContext;
  return {
    ...profile,
    username: redactIdentifiers(profile.username),
    nickname: profile.nickname ? redactIdentifiers(profile.nickname) : undefined,
    recentMessages: messages.map(redactIdentifiers),
    channelContext: channel?.map(redactIdentifiers),
  };
}

export async function prepareAdvertising(
  source: AdvertisingSource,
  guildId: string,
  userId: string,
  content: string
): Promise<AdvertisingScan | undefined> {
  const current = discordEvidence(source.message);
  const evidence = [current];
  let policy;
  try {
    policy = currentProtocol(await source.repository.loadPublishedProtocol(guildId));
  } catch {
    // Unknown is not the same as an unconfigured guild. Do not enforce on promotion alone.
    console.warn('The published advertising rule could not be loaded.');
    return { source, guildId, evidence, revision: null, complete: false };
  }
  if (!policy.rule.advertising) return;
  if (!current.text)
    return { source, guildId, evidence, revision: policy.revision, complete: false };
  let complete =
    source.history !== undefined &&
    source.message.guildId === guildId &&
    current.ref.authorId === userId &&
    current.text === content.trim() &&
    !current.truncated;
  function add(item: Evidence): void {
    if (item.ref.id === current.ref.id || !item.text.trim() || item.ref.at >= current.ref.at)
      return;
    const previous = evidence.find(({ ref }) => ref.id === item.ref.id);
    if (previous) {
      if (!sameEvidence(previous, item)) complete = false;
      return;
    }
    evidence.push(item);
  }
  for (const row of source.history?.slice(-MESSAGE_CONTEXT_USER_LIMIT) ?? []) {
    if (
      row.server_id === guildId &&
      row.user_id === userId &&
      row.channel_id &&
      row.expires_at.getTime() > Date.now()
    )
      add(storedEvidence(row));
  }
  for (const message of source.channel) {
    if (
      message.guildId === guildId &&
      message.channelId === current.ref.channelId &&
      message.author.id !== userId &&
      !message.author.bot
    )
      add(discordEvidence(message));
  }
  return {
    source,
    guildId,
    revision: policy.revision,
    evidence,
    complete,
    prompt: {
      guidance: policy.rule.guidance,
      messages: evidence.map(({ ref, text }, index) => ({
        index,
        author: ref.authorId === userId ? 'sender' : 'other',
        text: text.slice(0, MESSAGE_CONTEXT_PREVIEW_MAX_LENGTH),
      })),
    },
  };
}

function resolveObservation(
  scan: AdvertisingScan,
  observation: AdvertisingObservation
): AdvertisingAssessment {
  const [current] = scan.evidence;
  const messageId = current.ref.id;
  const uncertain = { kind: 'uncertain', messageId } as const;
  if (observation.kind === 'unavailable') return { kind: 'unavailable' };
  if (observation.kind !== 'pitch' || observation.current_index !== 0) return uncertain;
  const { invitation_index: invitation, prior_pitch_indices: pitches } = observation;
  const indices = invitation === null ? pitches : [...pitches, invitation];
  if (
    new Set(indices).size !== indices.length ||
    indices.some((index) => index <= 0 || index >= scan.evidence.length)
  )
    return uncertain;
  const invitationId = invitation === null ? null : scan.evidence[invitation].ref.id;
  if (
    invitationId &&
    scan.source.message.reference?.messageId &&
    scan.source.message.reference.messageId !== invitationId
  )
    return uncertain;
  return {
    kind: 'pitch',
    messageId,
    invitationId,
    priorPitchIds: pitches.map((index) => scan.evidence[index].ref.id),
  };
}

function evidenceCurrent(
  scan: AdvertisingScan,
  context: Evidence[],
  history: MessageContext[]
): boolean {
  const { source, guildId } = scan;
  const [current] = scan.evidence;
  const userId = current.ref.authorId;
  return (
    scan.complete &&
    !context.some((item) => item.truncated) &&
    source.message.guildId === guildId &&
    sameEvidence(current, discordEvidence(source.message)) &&
    context.every((item) => {
      if (item.ref.authorId === userId)
        return history.some(
          (row) =>
            row.server_id === guildId &&
            row.expires_at.getTime() > Date.now() &&
            sameEvidence(item, storedEvidence(row))
        );
      const message = source.message.channel.messages.cache.get(item.ref.id);
      return (
        message?.guildId === guildId &&
        !message.author.bot &&
        sameEvidence(item, discordEvidence(message))
      );
    })
  );
}

export async function decidePitch(
  scan: AdvertisingScan,
  observation: AdvertisingObservation,
  independent: 'clear' | 'fraud' | 'other'
): Promise<AdvertisingTrace> {
  const { source, guildId, revision } = scan;
  const message = scan.evidence[0].ref;
  const assessment = resolveObservation(scan, observation);
  const context =
    assessment.kind === 'pitch'
      ? scan.evidence.filter(
          ({ ref }) =>
            ref.id === assessment.invitationId || assessment.priorPitchIds.includes(ref.id)
        )
      : [];
  if (revision === null)
    return {
      revision,
      outcome: 'staff',
      evidenceIds: [message.id],
      reason: 'The published advertising rule is unavailable.',
    };
  let state: ProtocolState;
  let verified: boolean;
  try {
    const history = context.some(({ ref }) => ref.authorId === message.authorId)
      ? await source.repository.findRecentByServerAndUser(guildId, message.authorId)
      : [];
    state = await source.repository.loadPublishedProtocol(guildId);
    verified = evidenceCurrent(scan, context, history);
  } catch {
    return {
      revision,
      outcome: 'staff',
      evidenceIds: [message.id],
      reason: 'The current rule or pitch evidence is unavailable.',
    };
  }
  const decision = evaluateAdvertising(state, {
    guildId,
    revision,
    message,
    assessment,
    context: context.map((item) => item.ref),
    independent: independent === 'fraud' ? 'fraud' : 'clear',
    identityCurrent: source.message.member?.id === message.authorId,
    evidenceCurrent: verified,
  });
  return {
    revision,
    outcome: independent === 'clear' && decision.outcome === 'allow' ? 'allow' : 'staff',
    reason:
      independent === 'other' ? 'Separate suspicious activity needs review.' : decision.reason,
    evidenceIds: decision.evidenceIds.length ? decision.evidenceIds : [message.id],
  };
}

// Broad calls to action and contact requests can be part of an ordinary portfolio pitch.
const fraudSignals = new Set([
  'scam_link',
  'impersonation',
  'claim_flow',
  'scam_offer',
  'phishing_or_credential_request',
  'fraudulent_offer',
]);
const independentSignals = new Set([...fraudSignals, 'mass_mention', 'harassment']);

export function separatePromotion(
  scan: AdvertisingScan | undefined,
  gpt: GPTProfileAnalysis,
  jev?: JevProfileAnalysis
): {
  observation?: AdvertisingObservation;
  fraud?: boolean;
  gptFlagged: boolean;
  jevFlagged: boolean;
} {
  const gptSuspicious = gpt.result === 'SUSPICIOUS';
  const jevSuspicious = jev?.result === 'SUSPICIOUS';
  const pitch =
    scan &&
    ((jevSuspicious && jev.reasonCodes.includes('unsolicited_promotion')) ||
      (gpt.advertising && gpt.advertising.kind !== 'unrelated'));
  if (!pitch) return { gptFlagged: gptSuspicious, jevFlagged: jevSuspicious };

  const gptFlagged = gptSuspicious && gpt.reasonCodes.some((code) => independentSignals.has(code));
  const jevFlagged = jevSuspicious && jev.reasonCodes.some((code) => independentSignals.has(code));
  const fraud =
    (gptFlagged && gpt.reasonCodes.some((code) => fraudSignals.has(code))) ||
    (jevFlagged && jev.reasonCodes.some((code) => fraudSignals.has(code)));
  const ambiguous =
    (gptSuspicious && !gptFlagged) ||
    (jevSuspicious &&
      !jevFlagged &&
      !(jev.reasonCodes.length === 1 && jev.reasonCodes[0] === 'unsolicited_promotion'));
  let observation: AdvertisingObservation =
    gpt.isFallback || !gpt.advertising ? { kind: 'unavailable' } : gpt.advertising;
  if (ambiguous)
    observation = {
      kind: 'uncertain',
      current_index: 0,
      prior_pitch_indices: [],
      invitation_index: null,
    };
  return { observation, fraud, gptFlagged, jevFlagged };
}
