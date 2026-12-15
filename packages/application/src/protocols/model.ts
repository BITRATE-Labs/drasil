import { z } from 'zod';

export const PROTOCOL_HISTORY_LIMIT = 10;
export const PROTOCOL_GUIDANCE_LIMIT = 500;
export const PROTOCOL_REPEAT_LIMITS = {
  minCount: 2,
  maxCount: 20,
  minMinutes: 1,
  maxMinutes: 30 * 24 * 60,
} as const;

export const protocolId = z.string().regex(/^[1-9]\d{16,19}$/);
export const revisionNumber = z.number().int().nonnegative();
export const repeatSchema = z.strictObject({
  count: z.number().int().min(PROTOCOL_REPEAT_LIMITS.minCount).max(PROTOCOL_REPEAT_LIMITS.maxCount),
  windowMinutes: z
    .number()
    .int()
    .min(PROTOCOL_REPEAT_LIMITS.minMinutes)
    .max(PROTOCOL_REPEAT_LIMITS.maxMinutes),
});
export const invitedRepliesSchema = z.enum(['allow', 'review']);
const advertisingSchema = z.strictObject({
  channelId: protocolId,
  invitedReplies: invitedRepliesSchema,
  repeat: repeatSchema,
});
const trapMode = z.enum(['manual', 'staff', 'restore']);
const guidance = z.string().max(PROTOCOL_GUIDANCE_LIMIT);
const ruleSchema = z
  .strictObject({
    trap: trapMode,
    advertising: advertisingSchema.nullable(),
    guidance,
    // Absence preserves the original message response on never-configured servers.
    manualAdvertising: z.literal(true).optional(),
  })
  .refine((rule) => !rule.manualAdvertising || !rule.advertising);
export type ProtocolRule = z.infer<typeof ruleSchema>;

export const protocolEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('trap'), mode: trapMode }),
  z.strictObject({ kind: z.literal('advertising'), ...advertisingSchema.shape }),
  z.strictObject({ kind: z.literal('repeat'), ...repeatSchema.shape }),
  z.strictObject({ kind: z.literal('manualAdvertising') }),
  z.strictObject({ kind: z.literal('guidance'), text: guidance }),
  z.strictObject({ kind: z.literal('rollback'), revision: revisionNumber }),
]);
export type ProtocolEdit = z.infer<typeof protocolEditSchema>;

const recorded = {
  authorId: protocolId,
  edit: protocolEditSchema,
  rule: ruleSchema,
  // Version the fixed scenarios independently of storage so future edits can replay them.
  exampleSet: z.literal('v1'),
};
const revisionSchema = z.strictObject({
  ...recorded,
  revision: revisionNumber.positive(),
  rehearsedBy: protocolId,
  activatedBy: protocolId,
});
export type ProtocolRevision = z.infer<typeof revisionSchema>;

export function applyEdit(
  rule: ProtocolRule,
  edit: ProtocolEdit,
  target?: ProtocolRule
): ProtocolRule | null {
  switch (edit.kind) {
    case 'trap':
      return { ...rule, trap: edit.mode };
    case 'advertising':
      return {
        trap: rule.trap,
        advertising: {
          channelId: edit.channelId,
          invitedReplies: edit.invitedReplies,
          repeat: edit.repeat,
        },
        guidance: rule.guidance,
      };
    case 'repeat':
      return (
        rule.advertising && {
          ...rule,
          advertising: {
            ...rule.advertising,
            repeat: { count: edit.count, windowMinutes: edit.windowMinutes },
          },
        }
      );
    case 'manualAdvertising':
      return { ...rule, advertising: null, manualAdvertising: true };
    case 'guidance':
      return { ...rule, guidance: edit.text };
    case 'rollback':
      return edit.revision === 0 ? manualRule() : (target ?? null);
  }
}

// Keep the predecessor of the oldest retained revision for exact before/after replay.
export const protocolStateSchema = z
  .strictObject({
    version: z.literal(1),
    guildId: protocolId,
    base: ruleSchema.nullable(),
    history: z.array(revisionSchema).max(PROTOCOL_HISTORY_LIMIT),
  })
  .refine(({ history, base }) => {
    const first = history[0]?.revision ?? 1;
    if ((first === 1) !== (base === null) || (base && history.length !== PROTOCOL_HISTORY_LIMIT))
      return false;
    const predecessor = base ?? manualRule();
    const snapshots = new Map([[first - 1, JSON.stringify(predecessor)]]);
    return history.every(({ revision, edit, rule }, i) => {
      const result = JSON.stringify(rule);
      if (revision !== first + i || result === snapshots.get(revision - 1)) return false;
      if (edit.kind === 'rollback' && edit.revision > 0) {
        const distance = revision - edit.revision;
        if (distance < 1 || distance > PROTOCOL_HISTORY_LIMIT) return false;
        const target = snapshots.get(edit.revision);
        if (target !== undefined && target !== result) return false;
        // After the target and its base age out, surviving rollbacks must still agree.
        snapshots.set(edit.revision, result);
      } else {
        const previous = history[i - 1]?.rule ?? predecessor;
        if (JSON.stringify(applyEdit(previous, edit)) !== result) return false;
      }
      snapshots.set(revision, result);
      return true;
    });
  }, 'Invalid protocol revision history.');
export type ProtocolState = z.infer<typeof protocolStateSchema>;

const draftFields = { ...recorded, guildId: protocolId, expectedRevision: revisionNumber };
export const protocolDraftSchema = z.strictObject({ ...draftFields, stage: z.literal('draft') });
export type ProtocolDraft = z.infer<typeof protocolDraftSchema>;
export const protocolRehearsalSchema = z.strictObject({
  ...draftFields,
  stage: z.literal('rehearsed'),
  rehearsedBy: protocolId,
  outcomes: z
    .array(
      z.strictObject({
        id: z.string().max(32),
        before: z.string().max(16),
        after: z.string().max(16),
      })
    )
    .min(1)
    // A rollback can change both the five trap and five advertising scenarios.
    .max(10),
});
export type ProtocolRehearsal = z.infer<typeof protocolRehearsalSchema>;

export interface ProtocolChannel {
  readonly id: string;
  readonly name: string;
  readonly category?: string;
}
export interface ProtocolActor {
  readonly guildId: string;
  readonly userId: string;
  readonly authority: 'none' | 'staff' | 'admin';
  readonly channels: readonly ProtocolChannel[];
  readonly trapReady: boolean;
}
export interface ActiveProtocol {
  readonly guildId: string;
  readonly revision: number;
  readonly rule: ProtocolRule;
}

export function emptyProtocolState(guildId: string): ProtocolState {
  return protocolStateSchema.parse({ version: 1, guildId, base: null, history: [] });
}

export function manualRule(): ProtocolRule {
  return { trap: 'manual', advertising: null, guidance: '' };
}

export function activeRule(state: ProtocolState): ActiveProtocol {
  const last = state.history[state.history.length - 1];
  return {
    guildId: state.guildId,
    revision: last?.revision ?? 0,
    rule: last?.rule ?? manualRule(),
  };
}

export function currentProtocol(state: ProtocolState): ActiveProtocol {
  return activeRule(protocolStateSchema.parse(state));
}
