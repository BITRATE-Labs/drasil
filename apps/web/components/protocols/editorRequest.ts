import type { ReactNode } from 'react';
import { PROTOCOL_REPEAT_LIMITS, type ProtocolRule } from '@drasil/application/protocols';
import type {
  ActiveProtocol,
  ProtocolChannel,
  ProtocolComparison,
  ProtocolEdit,
  ProtocolEditRequest,
  ProtocolEditResult,
  ProtocolRevision,
} from '@drasil/application/protocols';

export type EditorRequest = ProtocolEditRequest | Extract<ProtocolEdit, { kind: 'rollback' }>;
export type ComparisonResult<Draft> =
  | Exclude<ProtocolEditResult, { kind: 'edit' }>
  | {
      kind: 'comparison';
      comparison: ProtocolComparison;
      draft: Draft;
    };

export class ComparisonExpired extends Error {}

export interface SuggestionReview<Draft> {
  readonly entries: readonly { id: string; authorId: string; fromCase: boolean }[];
  readonly review: (
    id: string,
    expectedRevision: number
  ) => Promise<{
    readonly authorId: string;
    readonly caseHref?: string;
    readonly comparison: ProtocolComparison;
    readonly draft: Draft;
  }>;
}

// Authenticated hosts can use opaque draft and rehearsal IDs. Authority and rehearsal
// evidence stay with the host, never in user-editable fields.
export interface ProtocolEditorProps<Draft, Rehearsal> {
  readonly current: ActiveProtocol;
  readonly history: readonly Pick<ProtocolRevision, 'revision' | 'rule'>[];
  readonly channels: readonly ProtocolChannel[];
  readonly scope: 'practice' | 'server';
  readonly canActivate: boolean;
  readonly initialText?: string;
  readonly acceptedExample?: ReactNode;
  readonly suggestions?: SuggestionReview<Draft>;
  readonly prerequisites?: readonly string[];
  readonly disabled?: boolean;
  readonly compare: (
    request: EditorRequest,
    expectedRevision: number
  ) => Promise<ComparisonResult<Draft>>;
  readonly rehearse: (draft: Draft) => Promise<Rehearsal>;
  readonly activate: (rehearsal: Rehearsal, expectedRevision: number) => Promise<void>;
}

export function suggestedLimit(rule: ProtocolRule): ProtocolEditRequest['repeat'] {
  const repeat = rule.advertising?.repeat;
  if (!repeat) return { count: 3, windowMinutes: 30 };
  const { minCount, maxMinutes } = PROTOCOL_REPEAT_LIMITS;
  if (repeat.count > minCount) return { ...repeat, count: repeat.count - 1 };
  if (repeat.windowMinutes < maxMinutes)
    return { ...repeat, windowMinutes: Math.min(repeat.windowMinutes * 2, maxMinutes) };
  return undefined;
}

export type EditorMode = 'rule' | 'guidance';

// Preserve editable input (including an empty number field) until actual submission.
export interface EditorAnswers extends Omit<ProtocolEditRequest, 'repeat'> {
  repeat?: { count: number | string; windowMinutes: number | string };
}

export function editedAnswers(
  previous: EditorAnswers,
  fields: FormData,
  question?: Extract<ProtocolEditResult, { kind: 'question' }>['field']
): EditorAnswers {
  const request = { ...previous };
  // Only reopen details that the rule actually asked this moderator to supply.
  const pass = fields.get('pass');
  if (request.pass && (pass === 'staff' || pass === 'restore')) request.pass = pass;
  const invited = fields.get('invitedReplies');
  if (request.invitedReplies && (invited === 'allow' || invited === 'review'))
    request.invitedReplies = invited;
  const channelId = fields.get('channelId');
  if ((request.channelId || question === 'channelId') && typeof channelId === 'string' && channelId)
    request.channelId = channelId;
  if ((request.repeat || question === 'repeat') && fields.has('count') && fields.has('minutes'))
    request.repeat = {
      count: String(fields.get('count')),
      windowMinutes: String(fields.get('minutes')),
    };
  return request;
}

export function editorRequest(
  mode: EditorMode,
  text: string,
  previous?: EditorAnswers,
  fields?: FormData
): ProtocolEditRequest {
  if (mode === 'guidance') return { text: 'Guidance: ' + text.trim() };
  if (previous?.text !== text) return { text };
  const { repeat, ...request } = fields ? editedAnswers(previous, fields) : previous;
  if (!repeat) return request;
  return {
    ...request,
    repeat: { count: Number(repeat.count), windowMinutes: Number(repeat.windowMinutes) },
  };
}
