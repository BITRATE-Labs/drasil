import { describe, expect, it } from 'vitest';
import type { ModerationInboxItem, ModerationInboxItemKind } from '@drasil/contracts';
import { rankInboxes } from './unifiedInbox';

const now = Date.parse('2026-12-15T10:00:00Z');
const earlier = now - 86_400_000;
const later = now + 86_400_000;

function item(
  guildId: string,
  sourceId: string,
  kind: ModerationInboxItemKind = 'case'
): ModerationInboxItem {
  return {
    id: `${kind === 'submitted_report' ? 'report' : kind}:${sourceId}`,
    sourceId,
    guildId,
    kind,
    queueItemId: null,
    title: 'Private context',
    subject: {
      userId: '123',
      displayLabel: sourceId,
      secondaryLabel: 'Reporter name',
      avatarUrl: null,
    },
    summary: 'Private evidence',
    summarySource: 'other',
    statusLabel: 'Pending',
    signalLabel: null,
    createdAt: new Date(earlier).toISOString(),
    updatedAt: new Date(earlier).toISOString(),
    stale: true,
    staleHours: 24,
    detailHref: null,
    links: [{ label: 'Source', url: 'private-link' }],
    allowedActions: ['ban_user'],
  };
}

describe('all servers inbox', () => {
  it('puts failed delivery above replies and keeps identity review and cleanup out of recent activity', () => {
    const metadata: NonNullable<ModerationInboxItem['sourceMetadata']> = {
      subtype: null,
      caseId: null,
      reportId: null,
      detectionId: null,
      sourceThreadId: null,
      latestReplyMessageId: null,
      eventAt: null,
      pendingSince: null,
      thresholdDays: null,
      lastCheckedAt: null,
    };
    const { actionable } = rankInboxes(
      [
        {
          guild: { id: 'a', name: 'First' },
          data: {
            cases: [],
            items: [
              {
                ...item('a', 'cleanup', 'support_attention'),
                sourceMetadata: {
                  ...metadata,
                  subtype: 'quarantine_breach',
                  attentionCleanupPending: true,
                },
              },
              {
                ...item('a', 'target', 'report_attention'),
                sourceMetadata: { ...metadata, identityReview: true },
              },
              { ...item('a', 'reply', 'support_attention'), updatedAt: null, createdAt: null },
              {
                ...item('a', 'notification', 'observed_alert'),
                sourceMetadata: { ...metadata, responseIssue: 'delivery' },
              },
            ],
          },
        },
      ],
      now
    );
    expect(actionable.map((row) => row.reason)).toEqual([
      'Delivery failed',
      'Support reply',
      'Confirm report target',
      'Acknowledged, cleanup pending',
    ]);
    expect(actionable.map((row) => row.urgent)).toEqual([true, false, false, false]);
    expect(actionable[1].timestamp).toBeNull();
  });
  it('prioritizes protection, then new activity, before ordinary reviews and separates waiting cases', () => {
    const queue = rankInboxes(
      [
        {
          guild: { id: 'a', name: 'First' },
          data: {
            items: [item('a', 'old'), item('a', 'new'), item('a', 'reported', 'submitted_report')],
            cases: [
              { id: 'old', dueAt: earlier - 1, olderRestriction: true },
              { id: 'new', dueAt: later },
            ],
          },
        },
        {
          guild: { id: 'b', name: 'Second' },
          data: {
            items: [item('b', 'delayed'), item('b', 'urgent'), item('b', 'reply')],
            cases: [
              { id: 'delayed', dueAt: earlier, reviewAfter: later - 1 },
              { id: 'urgent', dueAt: later, reviewAfter: later, failure: 'protection' },
              { id: 'reply', dueAt: later, activity: 'reply', activityAt: now },
            ],
          },
        },
      ],
      now
    );
    expect(queue.actionable.map((row) => row.subject)).toEqual([
      'urgent',
      'reply',
      'reported',
      'old',
    ]);
    expect(queue.actionable[0]).toMatchObject({ urgent: true, reason: 'Protection failed' });
    expect(queue.waiting.map((row) => row.reason)).toEqual([
      'Review scheduled',
      'Waiting for review',
    ]);
    expect(queue.actionable[2].href).toBe(
      '/admin/guild/a/inbox?selected=report%3Areported&from=unified'
    );
  });

  it('carries the server page through actionable and waiting review links', () => {
    const servers = [
      {
        guild: { id: 'a', name: 'First' },
        data: {
          items: [item('a', 'now'), item('a', 'later')],
          cases: [
            { id: 'now', dueAt: earlier },
            { id: 'later', dueAt: later },
          ],
        },
      },
    ];
    const { actionable, waiting } = rankInboxes(servers, now, 12);
    expect(actionable[0].href).toBe(
      '/admin/guild/a/inbox?selected=case%3Anow&from=unified&start=12'
    );
    expect(waiting[0].href).toBe(
      '/admin/guild/a/inbox?selected=case%3Alater&from=unified&start=12'
    );
    expect(rankInboxes(servers, now, 200).waiting[0].href).not.toContain('start=');
  });

  it('isolates the same ID on two servers, ignores stale mirrors and omits private fields', () => {
    const queue = rankInboxes(
      [
        {
          guild: { id: 'a', name: 'One' },
          data: {
            items: [item('b', 'foreign'), item('a', 'same'), item('a', 'closed')],
            cases: [
              { id: 'foreign', dueAt: earlier },
              { id: 'same', dueAt: earlier },
            ],
          },
        },
        {
          guild: { id: 'b', name: 'Two' },
          data: { items: [item('b', 'same')], cases: [{ id: 'same', dueAt: later }] },
        },
      ],
      now
    );
    expect(queue.actionable.map((row) => row.guild.id)).toEqual(['a']);
    expect(queue.waiting.map((row) => row.guild.id)).toEqual(['b']);
    expect(JSON.stringify(queue)).not.toMatch(/private|ban_user|reporter name|foreign|closed/i);
  });
});
