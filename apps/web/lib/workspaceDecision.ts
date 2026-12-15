import { timingSafeEqual } from 'node:crypto';
import { signPayload } from './crypto';
import { getSessionSecret } from './session';

interface WorkspaceDecision {
  readonly guildId: string;
  readonly actorId: string;
  readonly action: 'ban_user' | 'kick_user' | 'ban_by_id';
  readonly kind: 'case' | 'observed_alert' | 'submitted_report';
  readonly recordId: string;
  readonly targetUserId: string;
  readonly caseRevision?: number;
}

const reviewAgain = 'Review the current member and action again before submitting.';

// The same snapshot survives an unchanged poll. A different actor, action or episode
// must reopen the dialog. This signature does not replace the named confirmation button.
export function workspaceDecisionProof(decision: WorkspaceDecision): string {
  const { guildId, actorId, action, kind, recordId, targetUserId, caseRevision } = decision;
  if (
    kind === 'case' &&
    (caseRevision === undefined || !Number.isSafeInteger(caseRevision) || caseRevision < 0)
  )
    throw new Error(reviewAgain);
  return signPayload(
    JSON.stringify([
      'drasil:workspace-decision:v1',
      guildId,
      actorId,
      action,
      kind,
      recordId,
      targetUserId,
      caseRevision ?? null,
    ]),
    getSessionSecret()
  );
}

export function assertWorkspaceDecision(form: FormData, expected: WorkspaceDecision): void {
  const proof = form.get('decisionProof');
  const signature = Buffer.from(workspaceDecisionProof(expected));
  if (
    typeof proof !== 'string' ||
    Buffer.byteLength(proof) !== signature.length ||
    !timingSafeEqual(Buffer.from(proof), signature)
  )
    throw new Error(reviewAgain);
}
