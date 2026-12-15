import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { currentProtocol, emptyProtocolState } from '@drasil/application/protocols';
import {
  activateProtocolEdit,
  compareProtocolEdit,
  loadProtocolEditor,
  rehearseProtocolEdit,
  reviewProtocolSuggestion,
  type ProtocolEditorData,
} from '@/lib/protocolActions';
import { ServerRules } from './ServerRules';
import { editorKey, serverEditor } from './serverEditor';
import { ComparisonExpired } from './editorRequest';
import { ProtocolEditor } from './ProtocolEditor';

vi.mock('@/lib/protocolActions', () => ({
  activateProtocolEdit: vi.fn(),
  compareProtocolEdit: vi.fn(),
  loadProtocolEditor: vi.fn(),
  rehearseProtocolEdit: vi.fn(),
  reviewProtocolSuggestion: vi.fn(),
}));

const guildId = '910000000000000001';
const actorId = '910000000000000002';
const authorId = '910000000000000003';
const scope = { guildId };
const fromCase = { guildId, caseId: '91000000-0000-4000-8000-000000000001' };
const current = currentProtocol(emptyProtocolState(guildId));
const suggestion = { id: 'proposal', authorId, fromCase: true };
const data: ProtocolEditorData = {
  current,
  history: [],
  channels: [],
  channelDigest: 'visible-channels',
  actorId,
  canActivate: true,
  guildName: 'Sample server',
  username: 'Sample admin',
  canUseWorkspace: true,
  suggestions: [suggestion],
  prerequisites: ['Enable a security check.'],
};
const comparison = { changes: [], examples: [] };
const calls = { replace: vi.fn(), lock: vi.fn() };
const changed = { ok: false, code: 'changed', message: 'Compare again.' } as const;
beforeEach(() => {
  vi.resetAllMocks();
});

it('binds editor state to server, linked case and actor even when revision numbers coincide', () => {
  const key = editorKey(scope, data);
  expect(editorKey({ guildId: authorId }, data)).not.toBe(key);
  expect(editorKey(fromCase, data)).not.toBe(key);
  expect(editorKey(scope, { ...data, actorId: authorId })).not.toBe(key);
  expect(editorKey(scope, { ...data, canActivate: false })).not.toBe(key);
});

it('keeps blank case drafts neutral and separates staff suggestions from activation', () => {
  const staff = { ...data, canActivate: false, suggestions: [] };
  const html = renderToStaticMarkup(<ServerRules scope={fromCase} initial={staff} />);
  expect(html).toContain('Rules for future cases');
  expect(html).toContain('This member’s access and case stay unchanged.');
  expect(html).toContain(
    '<summary>Case reference</summary><p>Case <code>' + fromCase.caseId + '</code></p>'
  );
  const withReturn = renderToStaticMarkup(
    <ServerRules scope={fromCase} initial={staff} backHref="/case" />
  );
  expect(withReturn).not.toContain(fromCase.caseId);
  expect(html).toContain('administrator');
  expect(html).toContain('Enable a security check.');
  expect(html).toContain('No channel is visible for an advertising exception.');
  expect(html).toMatch(/<fieldset [^>]*disabled=""[^>]*aria-busy="true"/);
  expect(html).toMatch(/<details [^>]*><summary>Trap checks unavailable<\/summary>/);
  expect(html).not.toContain('Activate for this server');
  expect(html).not.toContain('Review suggestion');
  expect(html).not.toContain('href="/practice"');
  expect(html).toMatch(/<textarea[^>]*><\/textarea>/);
  const admin = renderToStaticMarkup(<ProtocolEditor {...serverEditor(scope, data, calls)} />);
  expect(admin).toContain('Review suggestion');
  expect(admin).toContain(authorId);
  expect(admin).toContain('From a case');
});

it('reviews a suggestion privately and uses its returned case scope for both subsequent steps', async () => {
  const editor = serverEditor(scope, data, calls);
  vi.mocked(reviewProtocolSuggestion).mockResolvedValue({
    ok: true,
    value: { scope: fromCase, authorId, draft: 'private', comparison },
  });
  vi.mocked(rehearseProtocolEdit).mockResolvedValue({ ok: true, value: 'proof' });
  vi.mocked(activateProtocolEdit).mockResolvedValue({ ok: true, value: undefined });
  const next = { ...data, current: { ...current, revision: 1 }, suggestions: [] };
  vi.mocked(loadProtocolEditor).mockResolvedValue({ ok: true, value: next });
  const result = await editor.suggestions!.review('proposal', 0);
  expect(reviewProtocolSuggestion).toHaveBeenCalledWith(scope, 'proposal', 0, {
    actorId,
    canActivate: true,
    channelDigest: data.channelDigest,
  });
  expect(result.caseHref).toBe('/admin/guild/' + guildId + '/cases/' + fromCase.caseId);
  expect(rehearseProtocolEdit).not.toHaveBeenCalled();
  const proof = await editor.rehearse(result.draft);
  expect(rehearseProtocolEdit).toHaveBeenCalledWith(fromCase, 'private');
  expect(activateProtocolEdit).not.toHaveBeenCalled();
  await editor.activate(proof, 0);
  expect(activateProtocolEdit).toHaveBeenCalledWith(fromCase, 'proof', 0);
  expect(loadProtocolEditor).toHaveBeenCalledWith(scope);
  expect(calls.replace).toHaveBeenCalledWith(next);
});

it('forces a fresh comparison after setup changes even if the old suggestion is still listed', async () => {
  vi.mocked(reviewProtocolSuggestion).mockResolvedValue(changed);
  vi.mocked(loadProtocolEditor).mockResolvedValue({ ok: true, value: data });
  const editor = serverEditor(scope, data, calls);
  await expect(editor.suggestions!.review('proposal', 0)).rejects.toThrow(
    /suggestion.*out of date.*new comparison/i
  );
  expect(calls.replace).toHaveBeenCalledWith(data);
  expect(activateProtocolEdit).not.toHaveBeenCalled();
});

it('drops the reviewed handle on changed and closes the editor on a different identity', async () => {
  vi.mocked(rehearseProtocolEdit).mockResolvedValue(changed);
  vi.mocked(loadProtocolEditor).mockResolvedValue({
    ok: true,
    value: { ...data, actorId: authorId },
  });
  const editor = serverEditor(fromCase, data, calls);
  await expect(editor.rehearse({ scope: fromCase, id: 'old' })).rejects.toBeInstanceOf(
    ComparisonExpired
  );
  expect(calls.lock).toHaveBeenCalledOnce();
  expect(calls.replace).not.toHaveBeenCalled();
});

it('limits staff to submission, binds their comparison, and hides unexpected provider errors', async () => {
  const staff = { ...data, canActivate: false };
  const editor = serverEditor(fromCase, staff, calls);
  expect(editor.suggestions).toBeUndefined();
  vi.mocked(compareProtocolEdit)
    .mockResolvedValueOnce({
      ok: true,
      value: { kind: 'comparison', comparison, draft: 'private' },
    })
    .mockRejectedValueOnce(new Error('private provider detail'));
  const request = { text: 'Send clean passes to staff.' };
  const draft = await editor.compare(request, 0);
  expect(compareProtocolEdit).toHaveBeenCalledWith(fromCase, request, 0, {
    actorId,
    canActivate: false,
    channelDigest: data.channelDigest,
  });
  expect(draft).toMatchObject({ kind: 'comparison', draft: { scope: fromCase, id: 'private' } });
  await expect(editor.compare(request, 0)).rejects.toThrow(/try again/i);
  await expect(editor.activate({ scope, id: 'foreign' }, 0)).rejects.toThrow();
  expect(activateProtocolEdit).not.toHaveBeenCalled();
});

it('compares the displayed channel names again after a same-revision rename', async () => {
  const id = '910000000000000007';
  const initial = { ...data, channels: [{ id, name: 'before' }] };
  const fresh = { ...initial, channels: [{ id, name: 'after' }], channelDigest: 'renamed' };
  const request = {
    text: 'Choose an advertising channel.',
    channelId: id,
    invitedReplies: 'allow',
    repeat: { count: 3, windowMinutes: 30 },
  } as const;
  vi.mocked(compareProtocolEdit)
    .mockResolvedValueOnce(changed)
    .mockResolvedValueOnce({
      ok: true,
      value: { kind: 'comparison', comparison, draft: 'fresh' },
    });
  vi.mocked(loadProtocolEditor).mockResolvedValue({ ok: true, value: fresh });

  await expect(serverEditor(scope, initial, calls).compare(request, 0)).rejects.toBeInstanceOf(
    ComparisonExpired
  );
  expect(compareProtocolEdit).toHaveBeenCalledWith(scope, request, 0, {
    actorId,
    canActivate: true,
    channelDigest: initial.channelDigest,
  });
  expect(calls.replace).toHaveBeenCalledWith(fresh);
  expect(rehearseProtocolEdit).not.toHaveBeenCalled();
  const refreshed = serverEditor(scope, fresh, calls);
  expect(refreshed.channels).toEqual([{ id, name: 'after' }]);
  await expect(refreshed.compare(request, 0)).resolves.toMatchObject({ draft: { id: 'fresh' } });
  expect(compareProtocolEdit).toHaveBeenLastCalledWith(scope, request, 0, {
    actorId,
    canActivate: true,
    channelDigest: fresh.channelDigest,
  });
});

it('refreshes setup and requires a new review before reusing a stale rehearsal', async () => {
  vi.mocked(activateProtocolEdit).mockResolvedValue(changed);
  const refreshed = { ...data, prerequisites: ['Enable the trap-role guard.'] };
  vi.mocked(loadProtocolEditor).mockResolvedValue({ ok: true, value: refreshed });
  const editor = serverEditor(scope, data, calls);
  await expect(editor.activate({ scope, id: 'stale' }, 0)).rejects.toBeInstanceOf(
    ComparisonExpired
  );
  expect(calls.replace).toHaveBeenCalledWith(refreshed);
  expect(calls.lock).not.toHaveBeenCalled();
  expect(activateProtocolEdit).toHaveBeenCalledTimes(1);
});

it('does not describe a failed refresh after activation as a failed write', async () => {
  vi.mocked(activateProtocolEdit).mockResolvedValue({ ok: true, value: undefined });
  vi.mocked(loadProtocolEditor).mockResolvedValue({
    ok: false,
    code: 'unavailable',
    message: 'Unavailable.',
  });
  await serverEditor(scope, data, calls).activate({ scope, id: 'proof' }, 0);
  expect(calls.lock).toHaveBeenCalledWith(expect.stringMatching(/activated.*reload/i));
});
