import {
  VERIFICATION_ACTION_FAILURES_METADATA_KEY,
  readCaseMetadata,
  getVerificationActionFailures,
  type VerificationActionFailure,
  type VerificationActionFailureKind,
} from '@drasil/application';

export {
  VERIFICATION_ACTION_FAILURES_METADATA_KEY,
  getVerificationActionFailures,
  type VerificationActionFailure,
  type VerificationActionFailureKind,
};

export function getVerificationActionFailureCode(
  action: VerificationActionFailureKind,
  error?: unknown
): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (action === 'thread') {
    switch (code) {
      case 'membership_screening_pending':
      case 'parent_channel_access_denied':
      case 'parent_channel_access_pending':
      case 'parent_channel_access_unverified':
        return code;
    }
  }
  if (action === 'persistence') return 'persistence_failed';
  if (action === 'notification') return 'notification_delivery_failed';
  if (code === 50013 || code === '50013' || code === 'missing_permissions')
    return 'missing_permissions';
  if (code === 50001 || code === '50001' || code === 'missing_access') return 'missing_access';
  return action === 'case_role' || action === 'restrict' || action === 'role_quarantine'
    ? 'role_assignment_failed'
    : 'thread_creation_failed';
}

export function appendVerificationActionFailure(
  metadata: unknown,
  failure: VerificationActionFailure,
  maxFailures = 5
): Record<string, unknown> {
  const failures = [...getVerificationActionFailures(metadata), failure].slice(-maxFailures);

  return {
    ...readCaseMetadata(metadata),
    [VERIFICATION_ACTION_FAILURES_METADATA_KEY]: failures,
  };
}

export function clearVerificationActionFailures(
  metadata: unknown,
  actions: readonly VerificationActionFailureKind[]
): Record<string, unknown> {
  const record = { ...readCaseMetadata(metadata) };
  const actionsToClear = new Set(actions);
  const failures = getVerificationActionFailures(metadata).filter(
    (failure) => !actionsToClear.has(failure.action)
  );

  if (failures.length === 0) {
    delete record[VERIFICATION_ACTION_FAILURES_METADATA_KEY];
    return record;
  }

  return {
    ...record,
    [VERIFICATION_ACTION_FAILURES_METADATA_KEY]: failures,
  };
}
