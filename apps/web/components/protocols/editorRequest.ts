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
export function editorRequest(
  mode: EditorMode,
  text: string,
  previous?: ProtocolEditRequest
): ProtocolEditRequest {
  if (mode === 'guidance') return { text: 'Guidance: ' + text.trim() };
  return previous?.text === text ? previous : { text };
}
