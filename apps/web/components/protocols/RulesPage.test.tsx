import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { currentProtocol, emptyProtocolState } from '@drasil/application/protocols';
import { loadProtocolEditor, type ProtocolEditorData } from '@/lib/protocolActions';
import RulesPage from '@/app/admin/guild/[guildId]/rules/page';

vi.mock('next/navigation', () => ({
  redirect: (href: string) => {
    throw new Error('redirect ' + href);
  },
  notFound: () => {
    throw new Error('404');
  },
}));
vi.mock('@/lib/protocolActions', () => ({ loadProtocolEditor: vi.fn() }));

const guildId = '910000000000000001';
const caseId = '91000000-0000-4000-8000-000000000001';
const data: ProtocolEditorData = {
  actorId: '910000000000000002',
  username: 'Example staff',
  guildName: 'Sample server',
  channels: [],
  channelDigest: 'visible-channels',
  prerequisites: [],
  history: [],
  suggestions: [],
  current: currentProtocol(emptyProtocolState(guildId)),
  canActivate: false,
  canUseWorkspace: false,
};
async function render(searchParams: { caseId?: string | string[]; returnTo?: string } = {}) {
  return renderToStaticMarkup(
    await RulesPage({
      params: Promise.resolve({ guildId }),
      searchParams: Promise.resolve(searchParams),
    })
  );
}
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it('does not fall back to server-wide review with an ambiguous case', async () => {
  await expect(render({ caseId: [caseId, caseId] })).rejects.toThrow('404');
  expect(loadProtocolEditor).not.toHaveBeenCalled();
});

it('authenticates real rules in the sandbox and preserves the case through Discord login', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('DRASIL_SANDBOX', 'true');
  vi.mocked(loadProtocolEditor).mockResolvedValue({
    ok: false,
    code: 'authentication_required',
    message: 'Sign in.',
  });
  await expect(render({ caseId })).rejects.toThrow(
    '/api/auth/discord?' +
      new URLSearchParams({ returnTo: '/admin/guild/' + guildId + '/rules?caseId=' + caseId })
  );
  expect(loadProtocolEditor).toHaveBeenCalledWith({ guildId, caseId });
});

it('preserves a validated inbox selection through sign-in and retry only for this case', async () => {
  const prefix = '/admin/guild/' + guildId;
  const returnTo = prefix + '/inbox?selected=case%3A' + caseId + '&filter=active';
  const path = prefix + '/rules?' + new URLSearchParams({ caseId, returnTo });
  vi.mocked(loadProtocolEditor)
    .mockResolvedValueOnce({ ok: false, code: 'authentication_required', message: 'Sign in.' })
    .mockResolvedValue({ ok: false, code: 'unavailable', message: 'Try later.' });
  await expect(render({ caseId, returnTo })).rejects.toThrow(
    '/api/auth/discord?' + new URLSearchParams({ returnTo: path })
  );
  expect(await render({ caseId, returnTo })).toContain(path.replaceAll('&', '&amp;'));
  expect(
    await render({ caseId, returnTo: prefix + '/inbox?selected=case%3Aanother' })
  ).not.toContain('another');
});

it('never shows editor, case details or setup behind a failed staff visibility check', async () => {
  vi.mocked(loadProtocolEditor).mockResolvedValue({
    ok: false,
    code: 'access_denied',
    message: 'Access denied.',
  });
  const html = await render({ caseId });
  expect(html).toContain('Access denied.');
  expect(html).not.toContain('Compare outcomes');
  expect(html).not.toContain('Server rule');
  expect(html).not.toContain('href="/practice"');
});

it('lets a responder suggest without workspace access or a link back to restricted settings', async () => {
  vi.mocked(loadProtocolEditor).mockResolvedValue({ ok: true, value: data });
  const html = await render({ caseId });
  expect(html).toContain('Example staff');
  expect(html).toContain('Sample server');
  expect(html).toContain('Compare outcomes');
  expect(html).not.toContain('Back to case');
  expect(html).not.toContain('/setup');
  expect(html).not.toContain('href="/practice"');
});

it('keeps practice separate and limits return navigation to the same case and server', async () => {
  vi.mocked(loadProtocolEditor).mockResolvedValue({
    ok: true,
    value: { ...data, canActivate: true, canUseWorkspace: true },
  });
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('DRASIL_SANDBOX', 'true');
  const prefix = '/admin/guild/' + guildId;
  const html = await render({ caseId, returnTo: 'https://example.invalid/inbox' });
  expect(html).not.toContain('href="/practice"');
  expect(html).toContain('href="' + prefix + '/cases/' + caseId + '"');
  expect(html).not.toContain('example.invalid');
  const inbox = prefix + '/inbox?selected=case:' + caseId;
  expect(await render({ caseId, returnTo: inbox })).toContain('href="' + inbox + '"');
  expect(await render({ caseId, returnTo: inbox + '1' })).not.toContain('href="' + inbox + '1"');
  vi.stubEnv('NODE_ENV', 'development');
  expect(await render()).toContain('href="/practice"');
});
