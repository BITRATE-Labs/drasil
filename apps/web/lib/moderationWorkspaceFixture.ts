import { beforeEach, vi } from 'vitest';

export const state = {
  query: vi.fn(),
  detail: vi.fn(),
  report: vi.fn(),
  member: vi.fn(),
  requests: vi.fn(),
  request: vi.fn(),
  cleanup: vi.fn(),
  job: vi.fn(),
};

vi.mock('./setupDataAdapter', () => ({ getPostgresPool: () => ({ query: state.query }) }));

vi.mock('./activeCaseDataAdapter', async (original) => ({
  ...(await original<typeof import('./activeCaseDataAdapter')>()),
  createActiveCaseDataAdapter: () => ({
    getCaseDetail: state.detail,
    canQueueCaseActions: () => true,
  }),
}));

vi.mock('./reportDetailDataAdapter', () => ({
  createReportDetailDataAdapter: () => ({ getReportDetail: state.report }),
}));

vi.mock('./memberProfileDataAdapter', async (original) => ({
  ...(await original<typeof import('./memberProfileDataAdapter')>()),
  createMemberProfileDataAdapter: () => ({ getMemberProfile: state.member }),
}));

vi.mock('./moderationActionRequestDataAdapter', async (original) => ({
  ...(await original<typeof import('./moderationActionRequestDataAdapter')>()),
  createModerationActionRequestDataAdapter: () => ({
    listCaseRequests: state.requests,
    listInboxRequests: state.requests,
    getRequest: state.request,
  }),
}));

vi.mock('./messageCleanupDataAdapter', () => ({
  createMessageCleanupDataAdapter: () => ({
    getCaseWorkspace: state.cleanup,
    getJobDetail: state.job,
  }),
}));

vi.mock('./reportQueueDataAdapter', () => ({
  createReportQueueDataAdapter: () => ({ canOpenSubmittedReportCase: () => true }),
}));

export const actor = {
  guildId: 'guild-1',
  userId: 'admin',
  present: true,
  owner: true,
  permissions: '8',
  roleIds: [],
};

beforeEach(() => {
  vi.stubEnv('DRASIL_SESSION_SECRET', 'test-session-secret');
  vi.resetAllMocks();
  state.query.mockResolvedValue({ rows: [] });
  state.detail.mockResolvedValue(null);
  state.report.mockResolvedValue(null);
  state.member.mockResolvedValue(null);
  state.requests.mockResolvedValue([]);
  state.cleanup.mockResolvedValue(null);
});
