import type { ModerationInboxItemKind, ReportDetail } from '@drasil/contracts';
import { everydayReports } from '@/components/inbox/foundation/ReportInbox.fixtures';
import type { StudyAction } from './workflowStudyState';

export interface InboxEntry {
  readonly id: string;
  readonly kind: ModerationInboxItemKind;
  readonly subtype?: 'quarantine_breach';
  readonly name: string;
  readonly userId: string;
  readonly label: string;
  readonly concern: string;
  readonly at: string;
}
export const entries: readonly InboxEntry[] = [
  {
    id: 'breach-1',
    kind: 'support_attention',
    subtype: 'quarantine_breach',
    name: 'cedar',
    userId: 'user-700',
    label: 'Containment breach',
    concern: 'Message outside the recovery thread',
    at: '2026-10-23T15:14:00Z',
  },
  {
    id: 'case-1',
    kind: 'case',
    name: 'fieldnote',
    userId: 'user-100',
    label: 'Case',
    concern: 'Repeated reward links',
    at: '2026-10-23T15:10:00Z',
  },
  {
    id: 'report-1',
    kind: 'submitted_report',
    name: 'riverstone',
    userId: 'user-300',
    label: 'Report',
    concern: 'Unsolicited links in a public channel',
    at: '2026-10-23T15:08:00Z',
  },
  {
    id: 'alert-1',
    kind: 'observed_alert',
    name: 'northline',
    userId: 'user-500',
    label: 'Alert',
    concern: 'Repeated links · Content check',
    at: '2026-10-23T15:02:00Z',
  },
  {
    id: 'report-reply-1',
    kind: 'report_attention',
    name: 'juniper',
    userId: 'reporter-100',
    label: 'Report reply',
    concern: 'Additional screenshot attached',
    at: '2026-10-23T14:56:00Z',
  },
  {
    id: 'support-1',
    kind: 'support_attention',
    name: 'alder',
    userId: 'user-parked',
    label: 'Recovery reply',
    concern: 'Account recovery follow-up',
    at: '2026-10-23T14:48:00Z',
  },
  {
    id: 'screening-1',
    kind: 'pending_screening',
    name: 'orbit',
    userId: 'user-600',
    label: 'Screening',
    concern: 'Discord membership screening pending',
    at: '2026-10-21T14:40:00Z',
  },
];

export const studyReport: ReportDetail = {
  ...everydayReports[0],
  createdAt: '2026-10-23T15:08:00Z',
  updatedAt: '2026-10-23T15:08:00Z',
  allowedActions: [
    'dismiss_no_action',
    'mark_actioned',
    'mark_false_positive',
    'open_case',
    'ban_user',
  ],
  evidence: everydayReports[0].evidence.map((item) => ({
    ...item,
    createdAt: '2026-10-23T15:06:00Z',
  })),
};

export const kindActions: Record<ModerationInboxItemKind, readonly StudyAction[]> = {
  case: [
    {
      id: 'verify',
      label: 'Verify member',
      tone: 'positive',
      effect:
        'Remove the case role, restore eligible quarantined roles and resolve this member’s open cases in Community as verified.',
    },
    {
      id: 'close',
      label: 'Close case',
      effect:
        'Remove the case role, restore eligible quarantined roles and close this member’s open cases in Community without a verification decision.',
    },
    {
      id: 'kick',
      label: 'Kick member',
      tone: 'warning',
      reason: 'required',
      effect:
        'Remove this member from Community and resolve their open cases here. They can rejoin with a valid invite.',
    },
    {
      id: 'ban',
      label: 'Ban member',
      tone: 'danger',
      reason: 'required',
      effect:
        'Ban this member from Community and resolve their open cases here. No message deletion is requested.',
    },
  ],
  submitted_report: [
    {
      id: 'dismiss',
      label: 'Dismiss report',
      effect:
        'Set this report to Dismissed and remove it from the pending queue. This does not verify or remove the reported member.',
    },
    {
      id: 'handled',
      label: 'Mark handled',
      effect:
        'Set this report to Handled and remove it from the pending queue. This does not perform a moderation action.',
    },
    {
      id: 'false-positive',
      label: 'Mark false positive',
      effect: 'Set this report to False positive and remove it from the pending queue.',
    },
    {
      id: 'open',
      label: 'Open case',
      tone: 'warning',
      effect:
        'Create or reuse an open case, apply the case role and open the member’s case thread.',
    },
    {
      id: 'report-ban',
      label: 'Ban member',
      tone: 'danger',
      reason: 'required',
      effect: 'Ban the confirmed report target from Community. No message deletion is requested.',
    },
  ],
  observed_alert: [
    {
      id: 'dismiss-alert',
      label: 'Dismiss alert',
      effect:
        'Mark this detection handled without opening a case. A linked report may also be closed.',
    },
    {
      id: 'false-alert',
      label: 'Mark false positive',
      effect: 'Mark this detection as a false positive. A linked report may also be closed.',
    },
    {
      id: 'open-alert',
      label: 'Open case',
      tone: 'warning',
      effect:
        'Create or reuse a case for this member, apply the case role and open the case thread.',
    },
    {
      id: 'ban-alert',
      label: 'Ban member',
      tone: 'danger',
      reason: 'required',
      effect: 'Ban this member from Community. No message deletion is requested.',
    },
  ],
  report_attention: [
    {
      id: 'review-reply',
      label: 'Mark reviewed',
      effect:
        'Remove this reply from the attention queue. The report stays in its current intake stage.',
    },
  ],
  support_attention: [
    {
      id: 'review-support',
      label: 'Mark reviewed',
      effect:
        'Remove this reply from the attention queue. The case and account quarantine remain open.',
    },
  ],
  pending_screening: [],
};
