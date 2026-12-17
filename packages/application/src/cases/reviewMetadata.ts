export const SUPPORT_THREAD_REMINDER_METADATA_KEY = 'support_thread_reminder';

export interface SupportThreadReminderState {
  readonly lastReminderAt?: string;
  readonly reminderCount: number;
  readonly userRespondedAt?: string;
}

export function readCaseMetadata(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function readReminderCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

export function getSupportThreadReminderState(metadata: unknown): SupportThreadReminderState {
  const root = readCaseMetadata(metadata);
  const reminder = readCaseMetadata(root[SUPPORT_THREAD_REMINDER_METADATA_KEY]);

  return {
    lastReminderAt: readString(reminder.lastReminderAt),
    reminderCount: readReminderCount(reminder.reminderCount),
    userRespondedAt: readString(reminder.userRespondedAt),
  };
}

export const VERIFICATION_ACTION_FAILURES_METADATA_KEY = 'action_failures';

export type VerificationActionFailureKind =
  | 'persistence'
  | 'notification'
  | 'case_role'
  | 'restrict'
  | 'thread'
  | 'private_evidence_thread'
  | 'role_quarantine';

export interface VerificationActionFailure {
  action: VerificationActionFailureKind;
  message: string;
  at: string;
}

function isVerificationActionFailureKind(value: unknown): value is VerificationActionFailureKind {
  return (
    value === 'persistence' ||
    value === 'notification' ||
    value === 'case_role' ||
    value === 'restrict' ||
    value === 'thread' ||
    value === 'private_evidence_thread' ||
    value === 'role_quarantine'
  );
}

function isVerificationActionFailure(value: unknown): value is VerificationActionFailure {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (
    isVerificationActionFailureKind(candidate.action) &&
    typeof candidate.message === 'string' &&
    typeof candidate.at === 'string'
  );
}

export function getVerificationActionFailures(metadata: unknown): VerificationActionFailure[] {
  const record = readCaseMetadata(metadata);
  const failures = record[VERIFICATION_ACTION_FAILURES_METADATA_KEY];

  if (!Array.isArray(failures)) {
    return [];
  }

  return failures.filter(isVerificationActionFailure);
}
