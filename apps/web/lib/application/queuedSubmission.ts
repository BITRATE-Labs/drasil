import {
  encodeQueuedAction,
  type ActionContext,
  type QueuedCommand,
  type QueuedSetupCommand,
} from '@drasil/application';
import {
  insertModerationActionRequestWithReceipt,
  insertSerializedSetupRequestWithReceipt,
  type ModerationActionRequestReceipt,
} from '../moderationActionRequestQueue';
import { getPostgresPool } from '../setupDataAdapter';

export interface SubmitQueuedActionInput {
  readonly context: ActionContext;
  readonly command: QueuedCommand;
  readonly expectedCaseRevision?: number;
}

export async function submitQueuedAction(
  input: SubmitQueuedActionInput
): Promise<ModerationActionRequestReceipt> {
  const encoded = encodeQueuedAction(input.context, input.command);
  const revision = input.expectedCaseRevision;
  if (
    encoded.actionType === 'kick_case_user' ||
    encoded.actionType === 'ban_case_user' ||
    encoded.actionType === 'ban_case_user_by_id'
  ) {
    if (revision === undefined || !Number.isSafeInteger(revision) || revision < 0)
      throw new Error('Review the current case before submitting.');
    return insertModerationActionRequestWithReceipt(getPostgresPool(), {
      ...encoded,
      idempotencyKey: `${encoded.idempotencyKey}:revision:${revision}`,
      metadata: { ...encoded.metadata, expected_case_revision: revision },
    });
  }
  return insertModerationActionRequestWithReceipt(getPostgresPool(), encoded);
}

export async function submitSerializedSetupAction(input: {
  readonly context: ActionContext;
  readonly command: Extract<QueuedSetupCommand, { kind: 'complete_setup_verification' }>;
}): Promise<ModerationActionRequestReceipt> {
  const encoded = encodeQueuedAction(input.context, input.command);
  return insertSerializedSetupRequestWithReceipt(getPostgresPool(), encoded);
}
