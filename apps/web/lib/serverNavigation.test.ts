import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listServerDestinations } from './serverNavigation';
import type { ManageableGuild } from './setupDashboardService';

const list = vi.hoisted(() => vi.fn());
vi.mock('./setupDashboardService', () => ({
  createSetupDashboardService: () => ({ listManageableGuilds: list }),
}));

const guild = { id: 'demo', name: 'Test server', icon: null, readiness: 'ready' } as const;
const expiresAt = Date.now() + 3_600_000;
const session = { userId: 'one', username: 'One', issuedAt: 0, avatarUrl: null, expiresAt };
const token = { accessToken: 'fixture', expiresAt };

function pendingList() {
  let resolve!: (value: ManageableGuild[]) => void;
  const promise = new Promise<ManageableGuild[]>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  session.issuedAt++;
  list.mockReset().mockResolvedValue([guild]);
});
afterEach(() => {
  vi.useRealTimers();
});

it('shares a pending lookup, including a simultaneous refresh, and expires the result', async () => {
  const deferred = pendingList();
  list.mockReturnValueOnce(deferred.promise);
  const visits = [false, true, false].map((refresh) =>
    listServerDestinations(session, token, refresh)
  );
  expect(list).toHaveBeenCalledTimes(1);
  deferred.resolve([guild]);
  await expect(Promise.all(visits)).resolves.toEqual([[guild], [guild], [guild]]);
  vi.advanceTimersByTime(59_999);
  await expect(listServerDestinations(session, token)).resolves.toEqual([guild]);
  expect(list).toHaveBeenCalledTimes(1);
  list.mockResolvedValueOnce([]);
  vi.advanceTimersByTime(1);
  await expect(listServerDestinations(session, token)).resolves.toEqual([]);
  expect(list).toHaveBeenCalledTimes(2);
});

it('separates moderators, sign-ins and token changes even in the same worker', async () => {
  await listServerDestinations(session, token);
  list.mockResolvedValue([]);
  await expect(listServerDestinations({ ...session, userId: 'other' }, token)).resolves.toEqual([]);
  await expect(listServerDestinations({ ...session, issuedAt: 510 }, token)).resolves.toEqual([]);
  await expect(
    listServerDestinations(session, { ...token, accessToken: 'other' })
  ).resolves.toEqual([]);
  expect(list).toHaveBeenCalledTimes(4);
});

it('honors the first explicit refresh, then coalesces reloads of that URL for five seconds', async () => {
  await listServerDestinations(session, token);
  list.mockResolvedValueOnce([]);
  await expect(listServerDestinations(session, token, true)).resolves.toEqual([]);
  vi.advanceTimersByTime(4_999);
  await expect(listServerDestinations(session, token, true)).resolves.toEqual([]);
  expect(list).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  await expect(listServerDestinations(session, token, true)).resolves.toEqual([guild]);
  expect(list).toHaveBeenCalledTimes(3);
});

it('a failed manual refresh discards the old list and allows an immediate retry', async () => {
  await listServerDestinations(session, token);
  list.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce([]);
  await expect(listServerDestinations(session, token, true)).rejects.toThrow('Unavailable');
  await expect(listServerDestinations(session, token)).resolves.toEqual([]);
  expect(list).toHaveBeenCalledTimes(3);
});

it('does not let a late request overwrite a newer list', async () => {
  const slow = pendingList();
  list.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([]);
  const old = listServerDestinations(session, token);
  vi.advanceTimersByTime(61_000);
  await expect(listServerDestinations(session, token)).resolves.toEqual([]);
  slow.resolve([guild]);
  await old;
  await expect(listServerDestinations(session, token)).resolves.toEqual([]);
  expect(list).toHaveBeenCalledTimes(2);
});
