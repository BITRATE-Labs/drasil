import { fixtureCaseDetails } from './caseFixtures';
import { fixtureReportDetail } from './reportFixtures';
import { fixtureModerationInboxItems } from './inboxFixtures';

export function workspaceDetailSamples(detectionReason: string) {
  const policy = {
    allowedActions: [],
    canQueueCaseActions: false,
    canOpenReportCases: false,
    canManageCleanup: false,
    kickReasonRequired: false,
    banReasonRequired: false,
  };
  const item = fixtureModerationInboxItems()[0];
  const report = fixtureReportDetail('report-1');
  const reply = { kind: 'unavailable', sourceUrl: null };
  const branches = [
    {
      kind: 'case',
      data: {
        detail: structuredClone(fixtureCaseDetails[0]),
        report: null,
        membership: null,
        requests: [],
        cleanup: null,
        policy,
        loadedAt: '2026-10-25T00:00:00.000Z',
      },
    },
    { kind: 'submitted_report', report: structuredClone(report), requests: [] },
    {
      kind: 'observed_alert',
      detection: {
        id: 'det',
        detectionType: 'suspicious_content',
        confidence: 0.8,
        detectedAt: '2026-10-21T14:40:00.000Z',
        reasons: [detectionReason],
        latestCaseId: null,
        accounting: {
          excluded: false,
          scope: null,
          reason: null,
          excludedBy: null,
          excludedAt: null,
        },
        observedAction: null,
        observedActionAt: null,
        observedActionBy: null,
        sourceChannelId: null,
        sourceMessageId: null,
        sourceMessageUrl: null,
      },
      requests: [],
    },
    {
      kind: 'report_attention',
      intake: { ...structuredClone(report), status: 'collecting_evidence' },
      reply,
    },
    { kind: 'support_attention', subtype: 'quarantine_breach', caseData: null, reply },
    {
      kind: 'pending_screening',
      screening: { pendingSince: null, thresholdDays: null, lastCheckedAt: null },
    },
  ];
  return { item, policy, branches };
}
