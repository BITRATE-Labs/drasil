'use server';

import { protocolEditRequestSchema, type ProtocolComparison } from '@drasil/application/protocols';
import type { ProtocolScope } from '@drasil/application/postgres';
import { z } from 'zod';
import type {
  ComparisonResult,
  EditorRequest,
  ProtocolEditorProps,
} from '../components/protocols/editorRequest';
import {
  failure,
  runProtocolAction,
  type ProtocolResult,
  type ProtocolViewer,
} from './protocolAccess';

export type { ProtocolScope, ProtocolResult };

export interface ProtocolEditorData
  extends
    Pick<ProtocolEditorProps<string, string>, 'current' | 'history' | 'channels'>,
    ProtocolViewer {
  readonly guildName: string;
  readonly guildIcon?: string | null;
  readonly username: string;
  readonly avatarUrl?: string | null;
  readonly canUseWorkspace: boolean;
  readonly prerequisites: string[];
  readonly suggestions: { id: string; authorId: string; fromCase: boolean }[];
}

export interface ReviewedSuggestion {
  readonly authorId: string;
  readonly scope: ProtocolScope;
  readonly draft: string;
  readonly comparison: ProtocolComparison;
}

const handle = z.uuid();
const revision = z.number().int().nonnegative();
const requestSchema = z.union([
  protocolEditRequestSchema,
  z.strictObject({ kind: z.literal('rollback'), revision }),
]);

export async function loadProtocolEditor(
  scope: ProtocolScope
): Promise<ProtocolResult<ProtocolEditorData>> {
  return runProtocolAction(
    scope,
    async (
      review,
      {
        actor,
        prerequisites,
        guildName,
        guildIcon,
        username,
        avatarUrl,
        canUseWorkspace,
        channelDigest,
      }
    ) => ({
      actorId: actor.userId,
      channelDigest,
      guildName,
      guildIcon,
      username,
      avatarUrl,
      canUseWorkspace,
      current: review.current,
      history: review.history(),
      channels: actor.channels,
      canActivate: review.admin,
      prerequisites,
      suggestions: await review.suggestions(),
    })
  );
}

export async function compareProtocolEdit(
  scope: ProtocolScope,
  request: EditorRequest,
  expectedRevision: number,
  expectedViewer?: ProtocolViewer
): Promise<ProtocolResult<ComparisonResult<string>>> {
  const input = requestSchema.safeParse(request);
  if (!input.success || !revision.safeParse(expectedRevision).success) return failure('invalid');
  return runProtocolAction(
    scope,
    (review) => review.compare(input.data, expectedRevision),
    undefined,
    expectedViewer
  );
}

export async function rehearseProtocolEdit(
  scope: ProtocolScope,
  draft: string
): Promise<ProtocolResult<string>> {
  if (!handle.safeParse(draft).success) return failure('invalid');
  return runProtocolAction(scope, (review) => review.rehearse(draft));
}

export async function reviewProtocolSuggestion(
  scope: ProtocolScope,
  id: string,
  expectedRevision: number,
  expectedViewer?: ProtocolViewer
): Promise<ProtocolResult<ReviewedSuggestion>> {
  if (!handle.safeParse(id).success || !revision.safeParse(expectedRevision).success)
    return failure('invalid');
  return runProtocolAction(
    scope,
    (review) => review.review(id, expectedRevision),
    id,
    expectedViewer
  );
}

export async function activateProtocolEdit(
  scope: ProtocolScope,
  rehearsal: string,
  expectedRevision: number
): Promise<ProtocolResult<void>> {
  if (!handle.safeParse(rehearsal).success || !revision.safeParse(expectedRevision).success)
    return failure('invalid');
  return runProtocolAction(scope, (review) => review.activate(rehearsal, expectedRevision));
}
