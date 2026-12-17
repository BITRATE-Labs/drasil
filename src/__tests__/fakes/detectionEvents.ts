import { DetectionType } from '../../repositories/types';

export function initialSuspiciousDetection(guildId: string, userId: string) {
  return {
    server_id: guildId,
    user_id: userId,
    detection_type: DetectionType.SUSPICIOUS_CONTENT,
    confidence: 0.8,
    reasons: ['Initial detection'],
    detected_at: new Date(),
  };
}

export function enableDetectionTestMode(runId: string) {
  const mode = process.env.DRASIL_DETECTION_TEST_MODE;
  const previousRunId = process.env.DRASIL_DETECTION_TEST_RUN_ID;
  process.env.DRASIL_DETECTION_TEST_MODE = 'true';
  process.env.DRASIL_DETECTION_TEST_RUN_ID = runId;
  return () => {
    if (mode !== undefined) process.env.DRASIL_DETECTION_TEST_MODE = mode;
    else delete process.env.DRASIL_DETECTION_TEST_MODE;
    if (previousRunId !== undefined) process.env.DRASIL_DETECTION_TEST_RUN_ID = previousRunId;
    else delete process.env.DRASIL_DETECTION_TEST_RUN_ID;
  };
}

export function testModeExclusion(testRunId: string) {
  return {
    test_mode: true,
    test_run_id: testRunId,
    excluded_from_accounting: true,
    accounting_exclusion_scope: 'server',
    accounting_excluded_by: 'system:test-mode',
    accounting_exclusion_reason: 'Detection test mode',
  };
}
