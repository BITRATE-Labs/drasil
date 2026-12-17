import { type CaseThreadClosureSweepReport } from '@drasil/application';
import { IntegrityAuditFinding, IntegrityAuditReport } from '../services/IntegrityAuditService';

const AUDIT_INTEGRITY_RESPONSE_MAX_LENGTH = 1900;

export function formatIntegrityAuditReport(report: IntegrityAuditReport): string {
  const severityCounts = countFindingsBySeverity(report.findings);
  const lines = [
    'Moderation integrity audit complete. No repair actions were applied.',
    `Scope: ${report.scope}; lookback: ${report.days} days; limit: ${report.limit}${report.userId ? `; user: <@${report.userId}>` : ''}.`,
    `Checked: ${report.candidateCounts.pendingCases} pending cases, ${report.candidateCounts.recentResolvedCases} recent resolved cases, ${report.candidateCounts.caseRoleMembers} case-role members, ${report.candidateCounts.activeRoleQuarantines} active role quarantines, ${report.candidateCounts.queueItems} queue items.`,
    `Findings: ${severityCounts.error} errors, ${severityCounts.warning} warnings, ${severityCounts.info} info.`,
  ];

  if (report.findings.length === 0) {
    lines.push('No integrity findings found for the selected scope.');
    return lines.join('\n');
  }

  lines.push('', 'Top findings:');
  for (const finding of report.findings.slice(0, 12)) {
    lines.push(formatIntegrityFinding(finding));
  }
  if (report.findings.length > 12) {
    lines.push(`...and ${report.findings.length - 12} more findings.`);
  }

  const response = lines.join('\n');
  return response.length <= AUDIT_INTEGRITY_RESPONSE_MAX_LENGTH
    ? response
    : `${response.slice(0, AUDIT_INTEGRITY_RESPONSE_MAX_LENGTH - 3)}...`;
}

function formatIntegrityFinding(finding: IntegrityAuditFinding): string {
  return `- [${finding.severity}] ${finding.code}: ${finding.subject} - ${finding.detail}`;
}

export function formatThreadClosureSweepReport(report: CaseThreadClosureSweepReport): string {
  const lines = [
    report.execute
      ? 'Resolved case thread sweep complete.'
      : 'Resolved case thread sweep dry-run complete. No repair actions were applied.',
    `Lookback: ${report.days} days; limit: ${report.limit}.`,
    `Checked: ${report.checkedCases} case(s), ${report.checkedThreads} thread(s).`,
    report.execute
      ? `Closed: ${report.closedThreads}; already closed: ${report.alreadyClosedThreads}; missing: ${report.missingThreads}; failed: ${report.failedThreads}.`
      : `Would close: ${report.wouldCloseThreads}; already closed: ${report.alreadyClosedThreads}; missing: ${report.missingThreads}; failed: ${report.failedThreads}.`,
  ];

  const notableCases = report.cases
    .filter((caseResult) =>
      caseResult.threadResults.some(
        (threadResult) => threadResult.wouldClose || threadResult.missing || threadResult.error
      )
    )
    .slice(0, 8);

  if (notableCases.length > 0) {
    lines.push('', 'Notable cases:');
    for (const caseResult of notableCases) {
      const threadSummary = caseResult.threadResults
        .map((threadResult) => {
          if (threadResult.error) {
            return `${threadResult.threadKind} failed`;
          }
          if (threadResult.missing) {
            return `${threadResult.threadKind} missing`;
          }
          if (threadResult.closed) {
            return `${threadResult.threadKind} closed`;
          }
          if (threadResult.wouldClose) {
            return `${threadResult.threadKind} would close`;
          }
          return `${threadResult.threadKind} already closed`;
        })
        .join(', ');
      lines.push(
        `- ${caseResult.verificationEventId} for <@${caseResult.userId}>: ${threadSummary}`
      );
    }
  }

  const response = lines.join('\n');
  return response.length <= AUDIT_INTEGRITY_RESPONSE_MAX_LENGTH
    ? response
    : `${response.slice(0, AUDIT_INTEGRITY_RESPONSE_MAX_LENGTH - 3)}...`;
}

function countFindingsBySeverity(
  findings: IntegrityAuditFinding[]
): Record<'error' | 'warning' | 'info', number> {
  return findings.reduce(
    (counts, finding) => ({
      ...counts,
      [finding.severity]: counts[finding.severity] + 1,
    }),
    { error: 0, warning: 0, info: 0 }
  );
}
