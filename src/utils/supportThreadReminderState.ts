import {
  SUPPORT_THREAD_REMINDER_METADATA_KEY,
  readCaseMetadata,
  getSupportThreadReminderState,
  type SupportThreadReminderState,
} from '@drasil/application';

export {
  SUPPORT_THREAD_REMINDER_METADATA_KEY,
  getSupportThreadReminderState,
  type SupportThreadReminderState,
};

function compactState(state: Partial<SupportThreadReminderState>): Record<string, unknown> {
  const compacted: Record<string, unknown> = {};
  if (state.lastReminderAt !== undefined) {
    compacted.lastReminderAt = state.lastReminderAt;
  }
  if (state.reminderCount !== undefined) {
    compacted.reminderCount = state.reminderCount;
  }
  if (state.userRespondedAt !== undefined) {
    compacted.userRespondedAt = state.userRespondedAt;
  }

  return compacted;
}

export function withSupportThreadReminderState(
  metadata: unknown,
  nextState: Partial<SupportThreadReminderState>
): Record<string, unknown> {
  return {
    ...readCaseMetadata(metadata),
    [SUPPORT_THREAD_REMINDER_METADATA_KEY]: compactState(nextState),
  };
}

export function markSupportThreadReminderSent(
  metadata: unknown,
  now: Date
): Record<string, unknown> {
  const state = getSupportThreadReminderState(metadata);
  return withSupportThreadReminderState(metadata, {
    ...state,
    lastReminderAt: now.toISOString(),
    reminderCount: state.reminderCount + 1,
  });
}

export function markSupportThreadReminderUserResponded(
  metadata: unknown,
  respondedAt: Date
): Record<string, unknown> {
  const state = getSupportThreadReminderState(metadata);
  return withSupportThreadReminderState(metadata, {
    ...state,
    userRespondedAt: respondedAt.toISOString(),
  });
}
