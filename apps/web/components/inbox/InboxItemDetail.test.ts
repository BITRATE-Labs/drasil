import { fixtureReportDetails, fixtureReportQueueItems } from '@/lib/reportFixtures';
import { reportQueueItemToInboxItem } from '@/lib/moderationInboxDataAdapter';
import { fixtureCaseDetails } from '@/lib/caseFixtures';
import { fixtureModerationInboxItems } from '@/lib/inboxFixtures';
import { fixtureMemberProfile } from '@/lib/memberProfileFixtures';
import { workspaceItemDetailSchema } from '@/lib/moderationWorkspaceTypes';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { InboxItemDetail, matchingInboxRequests } from './InboxItemDetail';
import type { WorkspaceActions } from '@/lib/workspaceActionTypes';
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }));

it('distinguishes embedded and standalone case navigation and links to future rules for that case', () => {
  const item = fixtureModerationInboxItems().find((item) => item.kind === 'case')!;
  const detail = fixtureCaseDetails.find((detail) => detail.id === item.sourceId)!;
  const policy = {
    allowedActions: [],
    canQueueCaseActions: false,
    canOpenReportCases: false,
    canManageCleanup: false,
    kickReasonRequired: false,
    banReasonRequired: false,
  };
  const model = workspaceItemDetailSchema.parse({
    kind: 'case',
    item,
    policy,
    data: {
      detail: { ...detail, allowedActions: [] },
      policy,
      report: null,
      membership: null,
      cleanup: null,
      loadedAt: '2026-10-25T12:00:00Z',
      requests: [],
    },
  });
  const submit = vi.fn();
  function render(embedded: boolean) {
    return renderToStaticMarkup(
      createElement(InboxItemDetail, {
        detail: model,
        embedded,
        loadedAt: '2026-10-25T12:00:00Z',
        returnHref: '/inbox',
        trackedRequestId: null,
        onTrackedRequest() {},
        actions: {
          caseAction: submit,
          observedAction: submit,
          reportAction: submit,
          attentionAction: submit,
        },
      })
    );
  }
  const embedded = render(true);
  expect(embedded).not.toContain('Back to inbox');
  expect(render(false)).toContain('Back to inbox');
  expect(embedded).toContain('/admin/guild/' + detail.guildId + '/rules?caseId=' + detail.id);
  expect(embedded).toContain('Rules for future cases');
  const header = embedded.split('</header>')[0];
  expect(header).toContain('Member ID');
  expect(header).toContain('aria-label="Copy member ID"');
  expect(header).toContain(detail.userId);
  expect(embedded).toContain('<summary>Record details</summary>');
  expect(embedded).not.toContain('<dt>Member ID</dt>');
  expect(submit).not.toHaveBeenCalled();
});

it('uses a matching queue name for observed decisions when the detail contains only a user ID', () => {
  const queueItem = fixtureModerationInboxItems().find((item) => item.kind === 'observed_alert')!;
  const { userId } = queueItem.subject;
  const detail = workspaceItemDetailSchema.parse({
    kind: 'observed_alert',
    item: { ...queueItem, subject: { ...queueItem.subject, displayLabel: userId } },
    policy: {
      allowedActions: ['kick_user', 'ban_user'],
      canQueueCaseActions: true,
      canOpenReportCases: false,
      canManageCleanup: false,
      kickReasonRequired: true,
      banReasonRequired: false,
    },
    detection: fixtureMemberProfile('guild-1', 'user-500')!.detections[0],
    requests: [],
  });
  const submit = vi.fn();
  function render(item: typeof queueItem) {
    return renderToStaticMarkup(
      createElement(InboxItemDetail, {
        detail,
        queueItem: item,
        guildName: 'Example server',
        loadedAt: '2026-10-25T12:00:00Z',
        returnHref: '/inbox',
        trackedRequestId: null,
        onTrackedRequest() {},
        actions: {
          caseAction: submit,
          observedAction: submit,
          reportAction: submit,
          attentionAction: submit,
        },
      })
    );
  }
  const html = render(queueItem);
  expect(html).toContain('<h1><bdi>Observed User</bdi></h1>');
  expect(html.match(/<strong><bdi>Observed User<\/bdi><\/strong>/g)).toHaveLength(2);
  const account = /<details([^>]*)><summary>Account details<\/summary>([^]*?)<\/details>/.exec(
    html
  );
  expect(account?.[1]).not.toContain('open');
  expect(account?.[2]).toContain('Member ID');
  expect(account?.[2]).toMatch(/<code[^>]*>user-500<\/code>/);
  expect(account?.[2]).toContain('aria-label="Copy member ID"');
  expect(html).toContain('Alert ID <code>det-observed-1</code>');
  expect(html).toMatch(/Kick member<\/h2>[^]*?Reason \(required\)/);
  expect(html).toMatch(/Ban member<\/h2>[^]*?Reason \(optional\)/);
  const unconfirmed = render({ ...queueItem, guildId: 'another-server' });
  expect(unconfirmed).not.toContain('Observed User');
  expect(unconfirmed).toContain('<h1><bdi>user-500</bdi></h1>');
  expect(unconfirmed.split('</header>')[0]).not.toContain('Member ID');
  expect(render({ ...queueItem, sourceId: 'another-record' })).not.toContain('Observed User');
  expect(
    render({ ...queueItem, subject: { ...queueItem.subject, userId: 'another-member' } })
  ).not.toContain('Observed User');
});

it('retains a completed maintenance receipt after reload even when the action is no longer eligible', () => {
  const item = fixtureModerationInboxItems().find((item) => item.kind === 'case')!;
  const detail = fixtureCaseDetails.find((detail) => detail.id === item.sourceId)!;
  const policy = {
    allowedActions: [],
    canQueueCaseActions: true,
    canOpenReportCases: true,
    canManageCleanup: false,
    kickReasonRequired: false,
    banReasonRequired: false,
  };
  const model = workspaceItemDetailSchema.parse({
    kind: 'case',
    item: { ...item, allowedActions: [] },
    policy,
    data: {
      detail: { ...detail, allowedActions: [] },
      policy,
      report: null,
      membership: null,
      cleanup: null,
      loadedAt: '2026-10-25T12:00:00Z',
      requests: [
        {
          id: 'historical-maintenance',
          guildId: item.guildId,
          actionType: 'refresh_case_notification',
          requestedAction: 'refresh_notification',
          actorSurface: 'web',
          actorUserId: 'moderator-1',
          status: 'completed',
          targetUserId: detail.userId,
          verificationEventId: detail.id,
          requestedAt: '2026-10-24T12:00:00Z',
          updatedAt: '2026-10-24T12:01:00Z',
          completedAt: '2026-10-24T12:01:00Z',
          failedAt: null,
          lastError: null,
          resultSummary: 'Notification refreshed.',
          detectionEventId: null,
          reportIntakeId: null,
          messageDeletionJobId: null,
        },
      ],
    },
  });
  const submit = vi.fn();
  const html = renderToStaticMarkup(
    createElement(InboxItemDetail, {
      detail: model,
      loadedAt: '2026-10-25T12:00:00Z',
      returnHref: '/inbox',
      trackedRequestId: null,
      onTrackedRequest() {},
      actions: {
        caseAction: submit,
        observedAction: submit,
        reportAction: submit,
        attentionAction: submit,
      },
    })
  );
  expect(html).toContain('Request historical-maintenance');
  expect(html).toContain('Alert updated');
  expect(html).toContain('Discord alert updated for this case.');
  expect(html.replace(/<svg\b[^]*?<\/svg>/g, '')).toMatch(/disabled=""[^>]*>Update Discord alert/);
  expect(submit).not.toHaveBeenCalled();
});

it('keeps dedicated cleanup requests in the selected case polling scope', () => {
  const item = fixtureModerationInboxItems().find((item) => item.kind === 'case')!;
  const detail = fixtureCaseDetails.find((detail) => detail.id === item.sourceId)!;
  const request = {
    id: 'cleanup-request',
    actionType: 'preview_case_message_deletion',
    actorSurface: 'web',
    verificationEventId: detail.id,
    targetUserId: detail.userId,
    requestedAction: null,
    detectionEventId: null,
    reportIntakeId: null,
    messageDeletionJobId: null,
    completedAt: null,
    failedAt: null,
    lastError: null,
    resultSummary: null,
    requestedAt: '2026-10-25T12:00:00Z',
    updatedAt: '2026-10-25T12:00:00Z',
    status: 'queued',
  };
  const policy = {
    allowedActions: [],
    canQueueCaseActions: true,
    canOpenReportCases: true,
    canManageCleanup: true,
    kickReasonRequired: true,
    banReasonRequired: true,
  };
  const model = workspaceItemDetailSchema.parse({
    kind: 'case',
    item,
    policy,
    data: {
      detail,
      policy,
      report: null,
      membership: null,
      detectionHistory: [],
      requests: [request, { ...request, id: 'other', verificationEventId: 'other' }],
      cleanup: null,
      loadedAt: '2026-10-25T12:00:00Z',
    },
  });
  expect(matchingInboxRequests(model).map((request) => request.id)).toEqual(['cleanup-request']);
});

function renderReviewCase(
  kind: 'standard' | 'compromised_account',
  options?: {
    readonly protocolSource: 'trap' | 'report';
    readonly restricted: boolean;
    readonly status: 'passed' | 'pending';
    readonly effect: 'evidence_only' | 'verify_trap_only';
  }
) {
  const item = fixtureModerationInboxItems().find((item) => item.kind === 'case')!;
  const source = fixtureCaseDetails.find((detail) => detail.id === item.sourceId)!;
  const allowedActions = ['verify_user', 'close_no_action'];
  const policy = {
    allowedActions,
    canQueueCaseActions: true,
    canOpenReportCases: true,
    canManageCleanup: false,
    kickReasonRequired: false,
    banReasonRequired: false,
  };
  const model = workspaceItemDetailSchema.parse({
    kind: 'case',
    item: { ...item, allowedActions },
    policy,
    data: {
      protocolSource: options?.protocolSource,
      detail: {
        ...source,
        caseKind: kind,
        allowedActions,
        ...(options
          ? {
              presenceState: 'in_server',
              status: 'pending',
              captchaChallenge: {
                id: '91000000-0000-4000-8000-000000000007',
                status: options.status,
                requestSource: 'automatic_trap_role',
                passEffect: options.effect,
                generation: 1,
                submissionCount: 1,
                expiresAt: source.updatedAt,
                requestedAt: source.createdAt,
                deliveredAt: source.createdAt,
                deliveryErrorCode: null,
                passedAt: options.status === 'passed' ? source.updatedAt : null,
                bypassedAt: null,
                bypassedBy: null,
                bypassReason: null,
              },
            }
          : {}),
      },
      policy,
      requests: [],
      report: null,
      membership: options
        ? {
            joinDate: source.createdAt,
            lastMessageAt: null,
            messageCount: 0,
            verificationStatus: null,
            caseRoleActive: options.restricted,
            screeningPending: false,
          }
        : null,
      cleanup: null,
      loadedAt: '2026-10-25T12:00:00Z',
    },
  });
  const submit = vi.fn();
  const actions: WorkspaceActions = {
    caseAction: submit,
    reportAction: submit,
    observedAction: submit,
    attentionAction: submit,
  };
  const html = renderToStaticMarkup(
    createElement(InboxItemDetail, {
      detail: model,
      actions,
      loadedAt: '2026-10-25T12:00:00Z',
      returnHref: '/inbox',
      trackedRequestId: null,
      onTrackedRequest() {},
    })
  );
  return html;
}

it.each([
  ['trap', 'passed', 'evidence_only', true, 'Restore access'],
  ['trap', 'passed', 'evidence_only', false, 'Verify member'],
  ['trap', 'pending', 'evidence_only', true, 'Verify member'],
  ['trap', 'passed', 'verify_trap_only', true, 'Verify member'],
  ['report', 'passed', 'evidence_only', true, 'Verify member'],
] as const)(
  'shows %s %s, %s, restriction %s, before the correct case decision',
  (protocolSource, status, effect, restricted, label) => {
    const html = renderReviewCase('standard', { protocolSource, status, effect, restricted });
    const header = html.split('</header>')[0];
    expect(header.includes('Security check passed')).toBe(status === 'passed');
    if (protocolSource === 'report') expect(header).toContain('Review the report');
    expect(html).toContain('>' + label + '</button>');
    expect(html).not.toContain('type="checkbox" name="confirmAction"');
    if (label === 'Verify member') expect(html).not.toContain('>Restore access</button>');
  }
);

it.each(['ordinary', 'compromised_account'] as const)(
  'describes member-wide resolution and applicable role effects for %s cases',
  (kind) => {
    const html = renderReviewCase(kind === 'ordinary' ? 'standard' : kind);
    expect(html).toContain('all open cases for this member on this server');
    expect(html).toContain('try to restore eligible roles');
    if (kind === 'ordinary') {
      expect(html).toContain('lift case restrictions');
      expect(html).toContain('Account recovery restrictions stay in place');
    } else expect(html).toContain('Confirm account recovery');
  }
);

it.each([
  ['matching', {}],
  ['guild', { guildId: 'other-guild' }],
  ['record', { reportIntakeId: 'other-report' }],
  ['member', { targetUserId: 'other-member' }],
  ['action', { requestedAction: 'kick_user' }],
] as const)('restores only a matching report receipt on a fresh mount: %s', (scope, override) => {
  const report = { ...fixtureReportDetails[0], allowedActions: [] };
  const request = {
    id: 'claimed-ban',
    guildId: report.guildId,
    actionType: 'ban_observed_detection',
    requestedAction: 'ban_user',
    actorSurface: 'web',
    actorUserId: 'moderator-1',
    targetUserId: report.targetUserId,
    reportIntakeId: report.id,
    detectionEventId: report.latestDetectionId,
    verificationEventId: null,
    messageDeletionJobId: null,
    status: 'failed',
    resultSummary: null,
    requestedAt: '2026-10-24T12:00:00Z',
    updatedAt: '2026-10-24T12:01:00Z',
    completedAt: null,
    failedAt: '2026-10-24T12:01:00Z',
    lastError: null,
    observedBanResult: { status: 'ban_outcome_unknown', operationId: 'claimed-ban' },
    ...override,
  };
  const detail = workspaceItemDetailSchema.parse({
    kind: 'submitted_report',
    report,
    item: reportQueueItemToInboxItem({ ...fixtureReportQueueItems[0], allowedActions: [] }),
    requests: [request],
    policy: {
      allowedActions: [],
      canQueueCaseActions: true,
      canOpenReportCases: true,
      canManageCleanup: false,
      kickReasonRequired: false,
      banReasonRequired: false,
    },
  });
  const submit = vi.fn();
  const html = renderToStaticMarkup(
    createElement(InboxItemDetail, {
      detail,
      loadedAt: '2026-10-25T12:00:00Z',
      returnHref: '/inbox',
      trackedRequestId: null,
      onTrackedRequest() {},
      actions: {
        caseAction: submit,
        reportAction: submit,
        observedAction: submit,
        attentionAction: submit,
      },
    })
  );
  if (scope === 'matching') {
    expect(html).toContain('Request claimed-ban');
    expect(html).toContain('/review-report-ban operation:claimed-ban');
    expect(html).toMatch(/disabled=""[^>]*>Ban member/);
  } else expect(html).not.toContain('Request claimed-ban');
});

function renderIdentityReview(closed: boolean) {
  const report = fixtureReportDetails[0];
  const item = {
    ...reportQueueItemToInboxItem(fixtureReportQueueItems[0]),
    kind: 'report_attention',
    subject: {
      userId: null,
      displayLabel: 'Target not confirmed',
      secondaryLabel: null,
      avatarUrl: null,
    },
    statusLabel: closed ? 'Resolved by staff' : 'Needs admin review',
    allowedActions: [],
  };
  const model = workspaceItemDetailSchema.parse({
    kind: 'report_attention',
    item,
    policy: {
      allowedActions: [],
      canQueueCaseActions: false,
      canOpenReportCases: false,
      canManageCleanup: false,
      kickReasonRequired: true,
      banReasonRequired: true,
    },
    intake: {
      ...report,
      targetUserId: null,
      status: closed ? 'closed_by_reporter' : 'needs_admin_confirmation',
      statusLabel: item.statusLabel,
      allowedActions: [],
      identityReview: {
        phase: closed ? 'resolved' : 'acknowledged',
        delivery: 'unknown',
        receipt: 'sent',
        deliveredAt: null,
        acknowledgedAt: '2026-11-03T00:00:00.000Z',
        acknowledgedBy: 'staff',
        resolvedAt: closed ? '2026-11-04T00:00:00.000Z' : null,
        resolvedBy: closed ? 'staff' : null,
        reason: 'no_match',
        evidenceRevision: 2,
        candidateCount: null,
        candidates: [],
        coverageKind: null,
      },
    },
    reply: { kind: 'unavailable', sourceUrl: null },
  });
  const submit = vi.fn();
  const html = renderToStaticMarkup(
    createElement(InboxItemDetail, {
      detail: model,
      loadedAt: '2026-11-03T00:00:00Z',
      returnHref: '/inbox',
      trackedRequestId: null,
      onTrackedRequest() {},
      actions: {
        caseAction: submit,
        reportAction: submit,
        observedAction: submit,
        attentionAction: submit,
      },
    })
  );
  return html;
}

it('shows who closed the report even when its identity review is resolved', () => {
  const html = renderIdentityReview(true);
  expect(html).toContain('Review resolved');
  expect(html).toContain('Resolved by staff');
  expect(html).not.toContain('Identity check');
});

it('shows acknowledged review without claiming notification or exposing enforcement', () => {
  const html = renderIdentityReview(false);
  expect(html).toContain('Needs admin review');
  expect(html).toContain('Acknowledged, review remains open');
  expect(html).toContain('Notification delivery unknown');
  expect(html).not.toMatch(/Ban member|Open case|Create case|Report submitted/);
});

import { ReportIdentityReview } from './ReportIdentityReview';
import { projectReportIdentityReview } from '@drasil/contracts';
it('renders a completed identity handoff as review resolved without claiming staff report closure', () => {
  const review = projectReportIdentityReview({
    status: 'submitted',
    metadata: {
      analysis: {
        schemaVersion: 1,
        sources: {},
        requestReservations: [],
        outcome: null,
        coverage: null,
        handoff: {
          state: 'resolved',
          reason: 'no_match',
          receipt: 'sent',
          attempts: 1,
          nextDueAt: null,
          resolvedBy: 'staff',
          resolvedAt: '2026-11-03T00:00:00.000Z',
        },
      },
    },
  });
  const html = renderToStaticMarkup(
    createElement(ReportIdentityReview, { review, guildId: 'guild-1' })
  );
  expect(html).toContain('<h2>Review resolved</h2>');
  expect(html).not.toContain('Resolved by staff');
});

it.each([
  {
    state: 'failed response',
    allowed: ['acknowledge', 'dismiss_no_action'],
    policy: ['acknowledge', 'dismiss_no_action'],
    queueId: 'response-queue',
    canQueue: true,
  },
  {
    state: 'mixed response',
    allowed: ['acknowledge', 'dismiss_no_action'],
    policy: ['acknowledge', 'dismiss_no_action'],
    queueId: 'response-queue',
    canQueue: true,
  },
  {
    state: 'required',
    allowed: ['acknowledge'],
    policy: ['acknowledge'],
    queueId: 'response-queue',
    canQueue: false,
  },
  {
    state: 'acknowledged',
    allowed: ['view_history'],
    policy: ['view_history', 'kick_user', 'ban_user', 'open_case'],
    queueId: 'response-queue',
    canQueue: true,
  },
  {
    state: 'resolved',
    allowed: ['view_history'],
    policy: ['view_history', 'kick_user', 'ban_user', 'open_case'],
    queueId: 'response-queue',
    canQueue: true,
  },
  {
    state: 'queue unavailable',
    allowed: ['view_history'],
    policy: ['view_history', 'kick_user'],
    queueId: null,
    canQueue: true,
  },
  {
    state: 'authorization filtered',
    allowed: ['kick_user', 'ban_user'],
    policy: ['view_history'],
    queueId: 'response-queue',
    canQueue: true,
  },
])(
  'keeps observed response controls within current item and policy actions ($state)',
  ({ state, allowed, policy, queueId, canQueue }) => {
    const original = fixtureModerationInboxItems().find((item) => item.kind === 'observed_alert')!;
    const item = {
      ...original,
      queueItemId: queueId,
      allowedActions: allowed,
      statusLabel: state,
      title: 'Automatic response needs review',
      summary:
        state === 'failed response'
          ? 'Automatic kick failed. The member may still have access.'
          : 'Member kicked. Notification delivery failed.',
    };
    const model = workspaceItemDetailSchema.parse({
      kind: 'observed_alert',
      ...(['resolved', 'acknowledged'].includes(state)
        ? { reviewClosure: { actorId: '123456789012345678', closedAt: '2026-11-12T00:00:00.000Z' } }
        : {}),
      automaticResponse: {
        action: 'kick',
        outcome: state === 'failed response' ? 'failed' : 'kicked',
        attention: 'required',
        caseId: null,
        updatedAt: '2026-11-11T00:00:00.000Z',
        failures: [{ step: 'notification', code: 'notification_delivery_failed' }],
      },
      item,
      policy: {
        allowedActions: policy,
        canQueueCaseActions: canQueue,
        canOpenReportCases: false,
        canManageCleanup: false,
        kickReasonRequired: true,
        banReasonRequired: true,
      },
      detection: {
        id: item.sourceId,
        detectionType: 'suspicious_content',
        confidence: 0.8,
        reasons: [],
        detectedAt: item.createdAt,
        sourceMessageUrl: null,
        observedAction: null,
        observedActionAt: null,
        latestCaseId: null,
        observedActionBy: null,
        sourceChannelId: null,
        sourceMessageId: null,
        accounting: {
          excluded: false,
          scope: null,
          reason: null,
          excludedBy: null,
          excludedAt: null,
        },
      },
      requests:
        state === 'mixed response'
          ? [
              {
                id: 'observed-close',
                guildId: item.guildId,
                actionType: 'dismiss_observed_detection',
                requestedAction: 'dismiss_no_action',
                actorSurface: 'web',
                status: 'queued',
                targetUserId: item.subject.userId,
                detectionEventId: item.sourceId,
                verificationEventId: null,
                reportIntakeId: null,
                messageDeletionJobId: null,
                requestedAt: '2026-11-11T00:00:00.000Z',
                updatedAt: '2026-11-11T00:00:00.000Z',
                completedAt: null,
                failedAt: null,
                lastError: null,
                resultSummary: null,
              },
            ]
          : [],
    });
    const submit = vi.fn();
    const html = renderToStaticMarkup(
      createElement(InboxItemDetail, {
        detail: model,
        loadedAt: '2026-11-11T00:00:00Z',
        returnHref: '/inbox',
        trackedRequestId: null,
        onTrackedRequest() {},
        actions: {
          caseAction: submit,
          observedAction: submit,
          reportAction: submit,
          attentionAction: submit,
        },
      })
    );
    if (state === 'failed response')
      expect(html).toContain('Check Member history for an existing case before creating another.');
    else expect(html).toContain('Member kicked. Notification delivery failed.');
    if (state === 'resolved' || state === 'acknowledged') {
      expect(html).toContain('Last review closed by');
      expect(html).toContain('123456789012345678');
      expect(html).toContain('2026-11-12T00:00:00.000Z');
    }
    if (state === 'mixed response') {
      expect(html).toContain('Close alert');
      expect(matchingInboxRequests(model).map((request) => request.id)).toEqual(['observed-close']);
    }
    if (state === 'required' || state === 'mixed response' || state === 'failed response')
      expect(html).toContain('Acknowledge response');
    else expect(html).not.toContain('Acknowledge response');
    expect(html).not.toMatch(/Kick member|Ban member|Open case|Create case/);
  }
);
