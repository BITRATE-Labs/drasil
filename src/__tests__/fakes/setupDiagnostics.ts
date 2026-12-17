import type {
  SetupDiagnosticIssue,
  SetupDiagnosticReport,
} from '../../services/SetupDiagnosticsService';

export function setupDiagnostics(
  issues: readonly SetupDiagnosticIssue[] = []
): SetupDiagnosticReport {
  return {
    guildId: 'guild-1',
    checkedAt: new Date('2026-01-01T00:00:00.000Z'),
    issues,
    errorCount: issues.filter((issue) => issue.severity === 'error').length,
    warningCount: issues.filter((issue) => issue.severity === 'warning').length,
  };
}
