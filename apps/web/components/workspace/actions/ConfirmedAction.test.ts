import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ConfirmedAction } from './ConfirmedAction';
import type { ModerationActionRequestSummary } from '@/lib/moderationActionRequestDataAdapter';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }));
it('includes the actual server ID in shared modal context and accessible description', () => {
  const html = renderToStaticMarkup(
    createElement(ConfirmedAction, {
      target: {
        guildId: 'actual-guild',
        kind: 'case',
        recordId: 'case-1',
        targetUserId: 'member-1',
        label: 'Member one',
        loadedAt: '2026-10-25T12:00:00Z',
      },
      action: { id: 'verify_user', label: 'Verify member', description: 'Verify pending cases.' },
      durableRequest: null,
      submit: vi.fn(),
    })
  );
  expect(html).toContain('Server ID actual-guild');
  expect(html).toMatch(/aria-describedby="[^"]*-context [^"]*-description"/);
});

it.each([
  ['case', 'ban_user', 'Ban member', 'Case', true],
  ['case', 'kick_user', 'Kick member', 'Case', false],
  ['case', 'ban_by_id', 'Ban by ID', 'Case', true],
  ['observed_alert', 'ban_user', 'Ban member', 'Alert', false],
  ['observed_alert', 'kick_user', 'Kick member', 'Alert', true],
  ['submitted_report', 'ban_user', 'Ban member', 'Report', true],
] as const)('only the final %s %s button supplies consent', (kind, id, label, source, required) => {
  const html = renderToStaticMarkup(
    createElement(ConfirmedAction, {
      target: {
        guildId: 'guild-1',
        guildName: 'Example server',
        kind,
        recordId: 'record-1',
        targetUserId: 'member-1',
        label: 'Member one',
        loadedAt: '2026-10-25T12:00:00Z',
      },
      action: { id, label, description: 'Queue this action.', reasonRequired: required },
      durableRequest: null,
      submit: vi.fn(),
    })
  );
  expect(html).not.toContain('type="checkbox"');
  expect(html.match(/name="confirmAction"/g)).toHaveLength(1);
  expect(html).toMatch(
    new RegExp(
      `<button(?=[^>]*name="confirmAction")(?=[^>]*value="on")(?=[^>]*type="submit")[^>]*>${label}</button>`
    )
  );
  expect(html).toContain('Member one');
  expect(html).toContain('Example server');
  expect(html).toMatch(/<details(?![^>]* open)[^>]*><summary>Account details<\/summary>/);
  const [visible, details] = html.split('<details');
  expect(visible).not.toContain('member-1');
  expect(visible).not.toContain('guild-1');
  expect(details).toContain('Member ID <code>member-1</code>');
  expect(details).toContain('Server ID <code>guild-1</code>');
  expect(details).toContain(`${source} ID <code>record-1</code>`);
  expect(html).toContain(required ? 'Reason (required)' : 'Reason (optional)');
  expect(/<textarea[^>]* required/.test(html)).toBe(required);
});

it.each(['member-1', 'Target member-1'])(
  'shows the member ID once for generated label %s',
  (label) => {
    const html = renderToStaticMarkup(
      createElement(ConfirmedAction, {
        target: {
          guildId: 'guild-1',
          kind: 'observed_alert',
          recordId: 'record-1',
          targetUserId: 'member-1',
          label,
          loadedAt: '2026-10-25T12:00:00Z',
        },
        action: { id: 'ban_user', label: 'Ban member', description: 'Review.' },
        durableRequest: null,
        submit: vi.fn(),
      })
    );
    expect(html).toContain('Member ID member-1');
    expect(html.match(/member-1/g)).toHaveLength(1);
  }
);

it.each([
  'verify_user',
  'quarantine_compromised_account',
  'bypass_captcha',
  'execute_case_message_deletion',
  'ban_case_user_with_message_cleanup',
] as const)('%s still requires a separate checkbox', (id) => {
  const html = renderToStaticMarkup(
    createElement(ConfirmedAction, {
      target: {
        guildId: 'guild-1',
        kind: 'case',
        recordId: 'record-1',
        targetUserId: 'member-1',
        label: 'Member one',
        loadedAt: '2026-10-25T12:00:00Z',
      },
      action: { id, label: 'Review action', description: 'Review the scope.' },
      durableRequest: null,
      submit: vi.fn(),
    })
  );
  expect(html).toMatch(/<input(?=[^>]*type="checkbox")(?=[^>]*name="confirmAction")[^>]*required/);
  expect(html).not.toMatch(/<button[^>]*name="confirmAction"/);
});

const request: ModerationActionRequestSummary = {
  id: 'request-1',
  actionType: 'ban_observed_detection',
  actorSurface: 'web',
  actorUserId: 'moderator-1',
  completedAt: null,
  failedAt: null,
  lastError: null,
  requestedAt: '2026-10-24T12:00:00Z',
  updatedAt: '2026-10-25T12:00:00Z',
  detectionEventId: 'detection-1',
  verificationEventId: null,
  reportIntakeId: null,
  messageDeletionJobId: null,
  targetUserId: 'member-1',
  requestedAction: 'ban_user',
  resultSummary:
    'Use /review-report-ban operation:operation-1 reason:<review reason> if no current ban exists.',
  status: 'failed',
  observedBanResult: { status: 'ban_outcome_unknown', operationId: 'operation-1' },
};
function renderReceipt(
  durableRequest: ModerationActionRequestSummary,
  kind: 'observed_alert' | 'submitted_report' = 'observed_alert'
) {
  return renderToStaticMarkup(
    createElement(ConfirmedAction, {
      target: {
        guildId: 'actual-guild',
        kind,
        recordId: 'detection-1',
        targetUserId: 'member-1',
        label: 'Member one',
        loadedAt: '2026-10-25T12:00:00Z',
      },
      action: { id: 'ban_user', label: 'Ban member', description: 'Ban this member.' },
      durableRequest,
      submit: vi.fn(),
    })
  );
}
it('exposes inspectable request/operation identity, actor, actual times and supported instructions', () => {
  const html = renderReceipt(request);
  expect(html).toContain('Request request-1');
  expect(html).toContain('Operation operation-1');
  expect(html).toContain(
    '/admin/guild/actual-guild/operations?request=request-1#request-request-1'
  );
  expect(html).toContain('moderator-1');
  expect(html).toContain('dateTime="2026-10-24T12:00:00Z"');
  expect(html).toContain('/review-report-ban operation:operation-1');
});
it('presents reviewed current absence separately from historical uncertainty', () => {
  const html = renderReceipt({
    ...request,
    observedBanResult: { status: 'ban_reviewed_no_current_ban', operationId: 'operation-1' },
    resultSummary: 'Matching claims released.',
  });
  expect(html).toContain('Reviewed: no current ban');
  expect(html).toContain('historical outcome remains uncertain');
  expect(html).toContain('Matching claims released.');
  expect(html).not.toContain('Request failed.');
});
it('does not render a receipt for another record or explicit foreign guild', () => {
  expect(renderReceipt({ ...request, detectionEventId: 'other' })).not.toContain(
    'Operation operation-1'
  );
  expect(
    renderReceipt({ ...request, guildId: 'foreign' } as ModerationActionRequestSummary)
  ).not.toContain('Operation operation-1');
});
it.each([
  [
    'refresh_notification',
    'refresh_case_notification',
    'Update Discord alert',
    'Discord alert updated for this case.',
  ],
  [
    'repair_thread',
    'repair_active_case',
    'Repair case thread',
    'Thread repair completed for this case.',
  ],
] as const)(
  'explains completed %s before expanding request details',
  (id, actionType, label, message) => {
    const html = renderToStaticMarkup(
      createElement(ConfirmedAction, {
        target: {
          guildId: 'actual-guild',
          kind: 'case',
          recordId: 'case-1',
          targetUserId: 'member-1',
          label: 'Member one',
          loadedAt: '2026-10-26T12:00:00Z',
        },
        action: {
          id,
          label,
          description: label,
        },
        durableRequest: {
          ...request,
          actionType,
          requestedAction: id,
          verificationEventId: 'case-1',
          detectionEventId: null,
          observedBanResult: null,
          status: 'completed',
          completedAt: '2026-10-25T12:00:00Z',
          resultSummary: 'Completed by the bot.',
        },
        submit: vi.fn(),
      })
    );
    expect(html.replace(/<svg\b[^]*?<\/svg>/g, '')).toMatch(
      new RegExp('disabled=""[^>]*>' + label)
    );
    const visible = html.split('<details')[0];
    expect(visible).toContain(message);
    expect(visible).not.toContain('Request completed.');
    expect(html).toContain('<summary>Request details</summary>');
    expect(html).toContain('Completed by the bot.');
    expect(visible).toContain('dateTime="2026-10-25T12:00:00Z"');
    expect(visible).toContain('Once per case from the dashboard');
  }
);
