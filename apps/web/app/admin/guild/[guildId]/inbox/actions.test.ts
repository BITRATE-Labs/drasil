import { beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({
  session: vi.fn(),
  guild: vi.fn(),
  detail: vi.fn(),
  attentionDetail: vi.fn(),
  queue: vi.fn(),
  acknowledge: vi.fn(),
  markReviewed: vi.fn(),
  server: vi.fn(),
  resources: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/application/createWebApplication', () => ({
  createWebApplication: () => ({ staffReview: { markReviewed: m.markReviewed } }),
}));
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw Object.assign(new Error(path), { digest: 'NEXT_REDIRECT' });
  },
}));
import { workspaceDecisionProof } from '@/lib/workspaceDecision';
vi.mock('@/lib/session', () => ({
  getSessionSecret: () => 'test-session-secret',
  getCurrentAdminSession: m.session,
  getCurrentDiscordToken: async () => ({ accessToken: 'token' }),
}));
vi.mock('@/lib/setupDashboardService', () => ({
  createSetupDashboardService: () => ({ assertCanManageGuild: m.guild }),
}));
vi.mock('@/lib/setupDataAdapter', () => ({
  createSetupDataAdapter: () => ({ getServer: m.server }),
}));
vi.mock('@/lib/discordApi', () => ({ fetchGuildResources: m.resources }));
vi.mock('@/lib/application/adapters/authority', () => ({
  createWebAuthority: () => ({
    loadFresh: async () => ({
      userId: 'admin-1',
      guildId: 'guild-1',
      present: true,
      owner: true,
      permissions: '8',
      roleIds: [],
    }),
  }),
}));
vi.mock('@/lib/moderationWorkspaceDataAdapter', () => ({
  createModerationWorkspaceDataAdapter: () => ({ getInboxItemDetail: m.detail }),
}));
vi.mock('@/lib/moderationAttentionDataAdapter', () => ({
  createModerationAttentionDataAdapter: () => ({ getAttentionDetail: m.attentionDetail }),
}));
vi.mock('@/lib/observedAlertActionQueue', async (original) => ({
  ...(await original<typeof import('@/lib/observedAlertActionQueue')>()),
  queueObservedAlertActionRequest: m.queue,
}));
vi.mock('@/lib/queueAttentionActionAdapter', () => ({
  createQueueAttentionActionAdapter: () => ({ acknowledgeAttentionItem: m.acknowledge }),
}));
import { revalidatePath } from 'next/cache';
import {
  submitWorkspaceObservedAction,
  submitWorkspaceAttentionAction,
  submitWorkspaceStaffReviewAction,
} from './actions';
function form(recordId = 'detection-1') {
  const data = new FormData();
  data.set('confirmAction', 'on');
  data.set('confirmedRecordId', recordId);
  data.set('confirmedTargetUserId', 'member-1');
  data.set(
    'decisionProof',
    workspaceDecisionProof({
      guildId: 'guild-1',
      actorId: 'admin-1',
      action: 'ban_user',
      kind: 'observed_alert',
      recordId,
      targetUserId: 'member-1',
    })
  );
  return data;
}
function submitObservedBan(data: FormData) {
  return submitWorkspaceObservedAction(
    { guildId: 'guild-1', detectionId: 'detection-1', action: 'ban_user' },
    data
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  m.session.mockResolvedValue({ userId: 'admin-1' });
  m.guild.mockResolvedValue({ id: 'guild-1', owner: true, permissions: '8' });
  m.detail.mockResolvedValue({
    kind: 'observed_alert',
    item: { guildId: 'guild-1', sourceId: 'detection-1', subject: { userId: 'member-1' } },
    detection: { id: 'detection-1' },
    policy: { allowedActions: ['dismiss_no_action', 'mark_false_positive', 'ban_user'] },
  });
  m.attentionDetail.mockResolvedValue({
    item: {
      guildId: 'guild-1',
      sourceId: 'queue-1',
      queueItemId: 'queue-1',
      subject: { userId: 'member-1' },
      allowedActions: ['acknowledge'],
    },
  });
  m.queue.mockResolvedValue({ id: 'request-1', status: 'queued' });
  m.acknowledge.mockResolvedValue({
    actor: { id: 'admin-1', surface: 'web' },
    itemId: 'queue-1',
    status: 'acknowledged',
  });
  m.server.mockResolvedValue({ settings: { moderator_ban_action_requires_reason: true } });
});
it.each(['dismiss_no_action', 'mark_false_positive'] as const)(
  'requires contextual confirmation for observed %s',
  async (action) => {
    const data = form();
    data.delete('confirmAction');
    expect(
      await submitWorkspaceObservedAction(
        { guildId: 'guild-1', detectionId: 'detection-1', action },
        data
      )
    ).toMatchObject({ kind: 'failed' });
    expect(m.queue).not.toHaveBeenCalled();
  }
);
it.each(['confirmedRecordId', 'confirmedTargetUserId'])(
  'rejects wrong observed %s',
  async (field) => {
    const data = form();
    data.set(field, 'wrong');
    expect(
      await submitWorkspaceObservedAction(
        { guildId: 'guild-1', detectionId: 'detection-1', action: 'dismiss_no_action' },
        data
      )
    ).toMatchObject({ kind: 'failed' });
    expect(m.queue).not.toHaveBeenCalled();
  }
);
it('uses the detection target instead of a submitted target', async () => {
  const data = form();
  data.set('targetUserId', 'attacker');
  expect(
    await submitWorkspaceObservedAction(
      { guildId: 'guild-1', detectionId: 'detection-1', action: 'dismiss_no_action' },
      data
    )
  ).toMatchObject({ kind: 'request', receipt: { id: 'request-1' } });
  expect(m.queue).toHaveBeenCalledWith(
    expect.objectContaining({ targetUserId: 'member-1', detectionEventId: 'detection-1' })
  );
});
it.each([
  null,
  {
    kind: 'observed_alert',
    item: { guildId: 'other-guild', sourceId: 'detection-1', subject: { userId: 'member-1' } },
    policy: { allowedActions: ['dismiss_no_action'] },
  },
  {
    kind: 'observed_alert',
    item: { guildId: 'guild-1', sourceId: 'detection-1', subject: { userId: 'member-1' } },
    policy: { allowedActions: [] },
  },
])('blocks unavailable, cross-guild and stale detections', async (detail) => {
  m.detail.mockResolvedValue(detail);
  expect(
    await submitWorkspaceObservedAction(
      { guildId: 'guild-1', detectionId: 'detection-1', action: 'dismiss_no_action' },
      form()
    )
  ).toMatchObject({ kind: 'failed' });
  expect(m.queue).not.toHaveBeenCalled();
});
it('rejects an observed ban without a verified decision despite current permissions', async () => {
  m.resources.mockResolvedValue({
    botMember: { roles: [] },
    roles: [{ id: 'guild-1', permissions: '8' }],
  });
  const data = form();
  data.set('reason', 'Reviewed');
  data.set('decisionProof', 'edited');
  expect(await submitObservedBan(data)).toMatchObject({
    kind: 'failed',
    message: expect.stringContaining('Review'),
  });
  expect(m.queue).not.toHaveBeenCalled();
});
it('rejects an authorized actor switch before observed ban submission', async () => {
  const data = form();
  data.set('reason', 'Reviewed');
  m.session.mockResolvedValue({ userId: 'admin-2' });
  expect(await submitObservedBan(data)).toMatchObject({
    kind: 'failed',
    message: expect.stringContaining('Review'),
  });
  expect(m.queue).not.toHaveBeenCalled();
});
it('retains the observed ban reason policy', async () => {
  expect(await submitObservedBan(form())).toMatchObject({
    kind: 'failed',
    message: 'Ban reason is required.',
  });
  expect(m.queue).not.toHaveBeenCalled();
});
it.each(['confirmAction', 'confirmedRecordId', 'confirmedTargetUserId'])(
  'requires %s before acknowledgement',
  async (field) => {
    const data = form('queue-1');
    data.delete(field);
    expect(
      await submitWorkspaceAttentionAction({ guildId: 'guild-1', queueItemId: 'queue-1' }, data)
    ).toMatchObject({ kind: 'failed' });
    expect(m.acknowledge).not.toHaveBeenCalled();
  }
);
it('blocks stale attention and preserves structured acknowledgement', async () => {
  const data = form('queue-1');
  expect(
    await submitWorkspaceAttentionAction({ guildId: 'guild-1', queueItemId: 'queue-1' }, data)
  ).toMatchObject({ kind: 'attention', result: { status: 'acknowledged' } });
  m.acknowledge.mockClear();
  m.attentionDetail.mockResolvedValue(null);
  expect(
    await submitWorkspaceAttentionAction({ guildId: 'guild-1', queueItemId: 'queue-1' }, data)
  ).toMatchObject({ kind: 'failed' });
  expect(m.acknowledge).not.toHaveBeenCalled();
});

describe('staff review', () => {
  const review = { guildId: 'guild-1', caseId: '92000000-0000-4000-8000-000000000001' };
  const outcome = (status: string) => ({
    kind: 'outcome',
    outcome: { caseId: review.caseId, status },
  });
  function expectNoOtherWork() {
    for (const other of [m.queue, m.acknowledge, m.resources, m.detail, m.attentionDetail])
      expect(other).not.toHaveBeenCalled();
  }

  it('sends a signed-out moderator to sign in', async () => {
    m.session.mockResolvedValue(null);
    await expect(submitWorkspaceStaffReviewAction(review)).rejects.toMatchObject({
      digest: 'NEXT_REDIRECT',
    });
    expect(m.markReviewed).not.toHaveBeenCalled();
  });

  it('stops without access to the server', async () => {
    m.guild.mockRejectedValue(new Error('Server access required'));
    expect(await submitWorkspaceStaffReviewAction(review)).toMatchObject({
      status: 'failed',
      message: 'Server access required',
    });
    expect(m.markReviewed).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    [
      'denied',
      { kind: 'denied', code: 'permission_denied' },
      { status: 'failed', message: 'You need moderation permissions to mark a case reviewed.' },
      false,
    ],
    [
      'denied for another reason',
      { kind: 'denied', code: 'actor_unavailable' },
      {
        status: 'failed',
        message: 'The case was not marked reviewed (actor_unavailable). Refresh and try again.',
      },
      false,
    ],
    [
      'not open',
      outcome('not_open'),
      { status: 'failed', message: 'Already reviewed or reopened. Refresh the record.' },
      true,
    ],
    ['reviewed', outcome('reviewed'), { status: 'completed', message: 'Reviewed.' }, true],
  ])('reports a %s review and does nothing else', async (_name, result, state, refreshed) => {
    m.markReviewed.mockResolvedValue(result);
    expect(await submitWorkspaceStaffReviewAction(review)).toEqual({ requestId: null, ...state });
    expect(m.guild).toHaveBeenCalledWith('guild-1', 'token');
    expect(m.markReviewed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        guildId: 'guild-1',
        actor: expect.objectContaining({ kind: 'user', userId: 'admin-1' }),
      }),
      { caseId: review.caseId }
    );
    expect(vi.mocked(revalidatePath).mock.calls.flat()).toEqual(
      refreshed ? ['/admin/guild/guild-1/inbox', `/admin/guild/guild-1/cases/${review.caseId}`] : []
    );
    expectNoOtherWork();
  });
});
