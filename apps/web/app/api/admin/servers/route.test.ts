import { beforeEach, it, vi, expect } from 'vitest';
import { DiscordApiError } from '@/lib/discordApi';
import { GET } from './route';

const mocks = vi.hoisted(() => ({ session: vi.fn(), token: vi.fn(), list: vi.fn() }));
vi.mock('@/lib/session', () => ({
  getCurrentAdminSession: mocks.session,
  getCurrentDiscordToken: mocks.token,
}));
vi.mock('@/lib/setupDashboardService', () => ({
  createSetupDashboardService: () => ({ listManageableGuilds: mocks.list }),
}));

let login = 0;

beforeEach(() => {
  vi.resetAllMocks();

  const expiresAt = Date.now() + 60_000;
  mocks.session.mockResolvedValue({ userId: 'moderator', issuedAt: ++login, expiresAt });
  mocks.token.mockResolvedValue({ accessToken: 'controlled-token', expiresAt });
});

it.each(['session', 'token'] as const)(
  'does not list any servers without the %s cookie',
  async (missing) => {
    mocks[missing].mockResolvedValue(null);
    const response = await GET();
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(mocks.list).not.toHaveBeenCalled();
  }
);
it('keeps the directory private and serves the permission-filtered list once', async () => {
  const servers = [{ id: '1', name: 'Guild', icon: null, readiness: 'ready' }];
  mocks.list.mockResolvedValue([{ ...servers[0], banner: 'b'.repeat(32) }]);
  const response = await GET();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toEqual(servers);
  expect(mocks.list).toHaveBeenCalledExactlyOnceWith('controlled-token');
});
it.each([
  { error: new DiscordApiError(403, 'private detail'), status: 401 },
  { error: new DiscordApiError(429, 'private detail'), status: 503 },
  { error: new Error('private detail'), status: 503 },
])('returns a private, empty $status on a failed directory read', async ({ error, status }) => {
  mocks.list.mockRejectedValue(error);
  const response = await GET();
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.text()).toBe('');
});
