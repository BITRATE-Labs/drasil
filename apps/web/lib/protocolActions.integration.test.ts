import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { currentProtocol } from '@drasil/application';
import { loadPublishedProtocol } from '@drasil/application/postgres';
import { ownedTestDatabase } from '../../../scripts/owned-test-database.js';
import { createWebDelegationDatabase } from './mcp/adapters/database';
import { getPostgresPool, PostgresSetupDataAdapter } from './setupDataAdapter';
import { DISCORD_PERMISSIONS as P } from './discordPermissions';
import { loadWorkspaceAccess } from './workspaceAccess';
import {
  activateProtocolEdit,
  compareProtocolEdit,
  loadProtocolEditor,
  rehearseProtocolEdit,
  reviewProtocolSuggestion,
  type ProtocolResult,
  type ProtocolScope,
} from './protocolActions';

const api = vi.hoisted(() => ({
  session: vi.fn(),
  token: vi.fn(),
  user: vi.fn(),
  guild: vi.fn(),
  member: vi.fn(),
  roles: vi.fn(),
  channels: vi.fn(),
  channel: vi.fn(),
  bot: vi.fn(),
  issues: vi.fn(),
}));
vi.mock('./session', () => ({
  getCurrentAdminSession: api.session,
  getCurrentDiscordToken: api.token,
}));
vi.mock('./turnstile', () => ({ captchaProviderConfigurationIssues: api.issues }));
vi.mock('./discordApi', async (original) => ({
  ...(await original<typeof import('./discordApi')>()),
  fetchDiscordUser: api.user,
  fetchDiscordGuild: api.guild,
  fetchDiscordGuildMember: api.member,
  fetchDiscordGuildRoles: api.roles,
  fetchDiscordGuildChannels: api.channels,
  fetchDiscordChannel: api.channel,
  fetchDiscordBotUser: api.bot,
}));

vi.stubEnv('DRASIL_WEB_DATABASE_URL', ownedTestDatabase());
vi.stubEnv('DRASIL_CAPTCHA_IMAGE_ANSWER_SECRET', undefined);
const pool = getPostgresPool();
const db = createWebDelegationDatabase(pool);
const setup = new PostgresSetupDataAdapter();
const guildId = '912000000000000001';
const otherGuild = '912000000000000002';
const admin = '912000000000000003';
const staff = '912000000000000004';
const staffRole = '912000000000000005';
const caseRole = '912000000000000006';
const trapRole = '912000000000000007';
const bot = '912000000000000008';
const threadId = '912000000000000009';
const caseId = randomUUID();
const scope = { guildId };
const fromCase = { guildId, caseId };
const channel = {
  id: '912000000000000010',
  name: 'commissions',
  type: 0,
  guild_id: guildId,
  permission_overwrites: [],
};
const otherChannel = { ...channel, id: '912000000000000011' };
const staffChannel = {
  ...otherChannel,
  name: 'staff-private',
  permission_overwrites: [{ id: staff, type: 1, deny: String(P.ViewChannel), allow: '0' }],
};
const botRole = '912000000000000014';
const accessRole = '912000000000000015';
const authorityRole = '912000000000000016';
const botPermissions =
  P.ManageRoles |
  P.SendMessages |
  P.EmbedLinks |
  P.CreatePrivateThreads |
  P.SendMessagesInThreads |
  P.ManageThreads;
function guildRoles(id: string) {
  return [id, staffRole, caseRole, trapRole, accessRole, authorityRole, botRole].map(
    (roleId, position) => ({
      id: roleId,
      position,
      permissions: String(
        roleId === id
          ? P.ViewChannel | P.ReadMessageHistory
          : roleId === botRole
            ? botPermissions
            : roleId === authorityRole
              ? P.Administrator
              : 0n
      ),
      managed: roleId === botRole,
    })
  );
}
const settings = {
  role_gate_enabled: true,
  honeypot_role_id: trapRole,
  captcha_method: 'turnstile',
  captcha_mode: 'manual',
  case_responder_role_ids: [staffRole],
  unrelated: 'keep',
};
const checks = { text: 'Restore access after a clean check.' };
const ads = {
  text: 'Allow advertising in #commissions.',
  invitedReplies: 'allow',
  repeat: { count: 3, windowMinutes: 30 },
} as const;
let currentUser: string;

function result<T>(response: ProtocolResult<T>): T {
  if (!response.ok) throw new Error(response.code + ' ' + response.message);
  return response.value;
}

async function draftFor(
  target: ProtocolScope = scope,
  request: { text: string } = checks,
  revision = 0
) {
  const proposal = result(await compareProtocolEdit(target, request, revision));
  if (proposal.kind !== 'comparison') throw new Error(proposal.kind);
  return proposal.draft;
}

async function rehearse(target: ProtocolScope = scope, request: { text: string } = checks) {
  return result(await rehearseProtocolEdit(target, await draftFor(target, request)));
}

async function active() {
  return currentProtocol(await loadPublishedProtocol(db, guildId));
}

async function updateSettings(patch: Record<string, unknown>) {
  await pool.query('update servers set settings=settings || $2::jsonb where guild_id=$1', [
    guildId,
    patch,
  ]);
}

beforeEach(async () => {
  vi.resetAllMocks();
  currentUser = admin;
  api.session.mockImplementation(() => ({ userId: currentUser, expiresAt: Date.now() + 60000 }));
  api.token.mockResolvedValue({ accessToken: 'synthetic', expiresAt: Date.now() + 60000 });
  api.user.mockImplementation(() => ({ id: currentUser }));
  api.guild.mockImplementation((id: string) => ({ id, owner_id: admin }));
  api.member.mockImplementation((_guild: string, id: string) => ({
    user: { id },
    roles: id === staff ? [staffRole] : id === bot ? [botRole] : [],
  }));
  api.roles.mockImplementation(guildRoles);
  api.channels.mockResolvedValue([channel, staffChannel]);
  api.channel.mockImplementation((id: string) =>
    id === threadId ? { ...channel, id, type: 11, parent_id: channel.id } : channel
  );
  api.bot.mockResolvedValue({ id: bot });
  api.issues.mockReturnValue([]);
  for (const id of [guildId, otherGuild]) {
    await pool.query(
      'insert into servers(guild_id,settings,case_role_id,admin_channel_id,verification_channel_id) values ($1,$2,$3,$4,$5)',
      [id, settings, caseRole, otherChannel.id, channel.id]
    );
  }
  await pool.query(
    'insert into verification_events(id,server_id,thread_id,notes) values($1,$2,$3,$4)',
    [caseId, guildId, threadId, 'private notes']
  );
});

afterEach(async () => {
  await pool.query('delete from servers where guild_id=any($1::text[])', [[guildId, otherGuild]]);
});
afterAll(async () => {
  await pool.end();
  vi.unstubAllEnvs();
});

it('authenticates each operation against fresh identity, server and membership', async () => {
  const id = await rehearse();
  api.session.mockResolvedValueOnce(null);
  expect(await loadProtocolEditor(scope)).toMatchObject({
    ok: false,
    code: 'authentication_required',
  });
  api.token.mockResolvedValueOnce({ expiresAt: 1 });
  expect(await compareProtocolEdit(scope, checks, 0)).toMatchObject({
    ok: false,
    code: 'authentication_required',
  });
  api.user.mockResolvedValueOnce({ id: staff });
  expect(await activateProtocolEdit(scope, id, 0)).toMatchObject({
    ok: false,
    code: 'access_denied',
  });
  api.guild.mockResolvedValueOnce({ id: otherGuild, owner_id: admin });
  expect(await loadProtocolEditor(scope)).toMatchObject({ ok: false, code: 'access_denied' });
  api.member.mockResolvedValueOnce({ user: { id: staff }, roles: [] });
  expect(await loadProtocolEditor(scope)).toMatchObject({ ok: false, code: 'access_denied' });
  api.guild.mockResolvedValueOnce({ id: guildId, owner_id: bot });
  expect(await activateProtocolEdit(scope, id, 0)).toMatchObject({
    ok: false,
    code: 'access_denied',
  });
  api.guild.mockRejectedValueOnce(new Error('provider details'));
  expect(await loadProtocolEditor(scope)).toMatchObject({ ok: false, code: 'unavailable' });
  expect((await active()).revision).toBe(0);
});

it('requires scoped, typed input and server-computed evidence even for administrators', async () => {
  expect(await loadProtocolEditor({ ...scope, authority: 'admin' } as ProtocolScope)).toMatchObject(
    { ok: false, code: 'invalid' }
  );
  expect(
    await compareProtocolEdit(scope, { ...checks, outcomes: [] } as typeof checks, 0)
  ).toMatchObject({ ok: false, code: 'invalid' });
  expect(await compareProtocolEdit(scope, checks, -1)).toMatchObject({
    ok: false,
    code: 'invalid',
  });
  expect(
    await compareProtocolEdit(scope, { kind: 'trap', mode: 'restore' } as never, 0)
  ).toMatchObject({ ok: false, code: 'invalid' });
  expect(await rehearseProtocolEdit(scope, {} as never)).toMatchObject({
    ok: false,
    code: 'invalid',
  });
  expect(await activateProtocolEdit(scope, { rehearsedBy: admin } as never, 0)).toMatchObject({
    ok: false,
    code: 'invalid',
  });
  const draft = await draftFor();
  expect(await activateProtocolEdit(scope, draft, 0)).toMatchObject({ ok: false });
  expect(await rehearseProtocolEdit({ guildId: otherGuild }, draft)).toMatchObject({ ok: false });
  const rehearsal = result(await rehearseProtocolEdit(scope, draft));
  expect(await rehearseProtocolEdit(scope, draft)).toMatchObject({ ok: false });
  expect(await activateProtocolEdit(scope, rehearsal, 1)).toMatchObject({
    ok: false,
    code: 'changed',
  });
  await pool.query(
    "update moderation_protocol_proposals set rehearsal=jsonb_set(rehearsal, '{outcomes,0,after}', '\"forged\"') where id=$1",
    [draft]
  );
  expect(await activateProtocolEdit(scope, rehearsal, 0)).toMatchObject({ ok: false });
  expect((await active()).revision).toBe(0);
});

it('keeps staff submissions separate from active settings, unpublished drafts and the case itself', async () => {
  currentUser = staff;
  expect((await loadWorkspaceAccess(guildId, await api.session(), await api.token())).kind).toBe(
    'access_denied'
  );
  const editor = result(await loadProtocolEditor(fromCase));
  expect(editor).toMatchObject({ actorId: staff, canActivate: false, suggestions: [] });
  expect(JSON.stringify(editor)).not.toContain('private notes');
  expect((await loadProtocolEditor({ guildId: otherGuild, caseId })).ok).toBe(false);
  const draft = await draftFor(fromCase);
  await draftFor(fromCase, { text: 'Send clean passes to staff.' });
  expect((await rehearseProtocolEdit(scope, draft)).ok).toBe(false);
  const staffRehearsal = result(await rehearseProtocolEdit(fromCase, draft));
  expect((await activateProtocolEdit(fromCase, staffRehearsal, 0)).ok).toBe(false);
  expect(result(await loadProtocolEditor(fromCase)).suggestions).toEqual([]);
  currentUser = admin;
  expect((await activateProtocolEdit(fromCase, staffRehearsal, 0)).ok).toBe(false);
  const { suggestions } = result(await loadProtocolEditor(scope));
  expect(suggestions).toEqual([{ id: draft, authorId: staff, fromCase: true }]);
  api.channel.mockResolvedValueOnce({ ...channel, id: threadId, guild_id: otherGuild });
  expect((await reviewProtocolSuggestion(scope, draft, 0)).ok).toBe(false);
  const review = result(await reviewProtocolSuggestion(scope, draft, 0));
  expect(review).toMatchObject({
    authorId: staff,
    scope: fromCase,
    comparison: { changes: [{ field: 'trap', before: 'manual', after: 'restore' }] },
  });
  expect(JSON.stringify(review)).not.toContain('private notes');
  const ownReview = result(await rehearseProtocolEdit(fromCase, review.draft));
  expect((await active()).revision).toBe(0);
  expect((await activateProtocolEdit(fromCase, ownReview, 0)).ok).toBe(true);
  expect((await loadPublishedProtocol(db, guildId)).history).toMatchObject([
    { revision: 1, authorId: staff, activatedBy: admin, rehearsedBy: admin },
  ]);
  expect(
    (
      await pool.query('select case_revision,status,notes from verification_events where id=$1', [
        caseId,
      ])
    ).rows[0]
  ).toEqual({ case_revision: 0, status: 'pending', notes: 'private notes' });
});

it('does not compare a draft or review a suggestion under a different signed-in actor or role', async () => {
  currentUser = staff;
  const before = result(await loadProtocolEditor(scope));
  const draft = await draftFor(scope);
  result(await rehearseProtocolEdit(scope, draft));
  currentUser = admin;
  expect(await compareProtocolEdit(scope, checks, 0, before)).toMatchObject({
    ok: false,
    code: 'access_denied',
  });
  expect(await compareProtocolEdit(scope, checks, 0, { ...before, actorId: admin })).toMatchObject({
    ok: false,
    code: 'access_denied',
  });
  expect(await reviewProtocolSuggestion(scope, draft, 0, before)).toMatchObject({
    ok: false,
    code: 'access_denied',
  });
});

it('checks current case visibility and rejects changes while the case is under review', async () => {
  currentUser = staff;
  api.channel.mockResolvedValueOnce({
    ...channel,
    id: threadId,
    type: 12,
    parent_id: channel.id,
    guild_id: otherGuild,
  });
  expect((await loadProtocolEditor(fromCase)).ok).toBe(false);
  const staffDraft = await draftFor(fromCase);
  api.member.mockResolvedValueOnce({ user: { id: staff }, roles: [] });
  expect((await rehearseProtocolEdit(fromCase, staffDraft)).ok).toBe(false);
  currentUser = admin;
  const id = await rehearse(fromCase);
  await pool.query('update verification_events set case_revision=case_revision+1 where id=$1', [
    caseId,
  ]);
  expect(await activateProtocolEdit(fromCase, id, 0)).toMatchObject({ ok: false, code: 'changed' });
  expect((await active()).revision).toBe(0);
});

it('invalidates an explicit selection renamed before final comparison at the same revision', async () => {
  const original = result(await loadProtocolEditor(scope));
  const request = { ...ads, text: 'Choose an advertising channel.', channelId: channel.id };
  api.channels.mockResolvedValue([staffChannel, channel]);
  expect(
    result(await compareProtocolEdit(scope, { text: request.text }, 0, original))
  ).toMatchObject({
    kind: 'question',
    field: 'channelId',
  });
  api.channels.mockResolvedValue([staffChannel, { ...channel, name: 'renamed' }]);
  expect(await compareProtocolEdit(scope, request, 0, original)).toMatchObject({
    ok: false,
    code: 'changed',
  });
  expect(
    (await pool.query('select id from moderation_protocol_proposals where server_id=$1', [guildId]))
      .rows
  ).toEqual([]);
  const fresh = result(await loadProtocolEditor(scope));
  expect(fresh.channels).toContainEqual({ id: channel.id, name: 'renamed' });
  expect(fresh.current.revision).toBe(0);
  expect(result(await compareProtocolEdit(scope, request, 0, fresh))).toMatchObject({
    kind: 'comparison',
  });
});

it('rejects a suggestion review with older channel labels than the submitted suggestion', async () => {
  const original = result(await loadProtocolEditor(scope));
  api.channels.mockResolvedValue([staffChannel, { ...channel, name: 'renamed' }]);
  currentUser = staff;
  const draft = await draftFor(scope, { ...ads, text: 'Allow advertising in #renamed.' });
  result(await rehearseProtocolEdit(scope, draft));
  currentUser = admin;
  expect(await reviewProtocolSuggestion(scope, draft, 0, original)).toMatchObject({
    ok: false,
    code: 'changed',
  });
  const fresh = result(await loadProtocolEditor(scope));
  expect(result(await reviewProtocolSuggestion(scope, draft, 0, fresh))).toMatchObject({
    authorId: staff,
  });
});

it('resolves exact visible channels only and binds the reviewed ID and name through publication', async () => {
  currentUser = staff;
  const privateChannel = {
    ...channel,
    id: '912000000000000012',
    name: 'secret-room',
    permission_overwrites: [{ type: 1, id: staff, deny: String(P.ViewChannel), allow: '0' }],
  };
  api.channels.mockResolvedValue([
    channel,
    otherChannel,
    privateChannel,
    { ...channel, id: '912000000000000013', name: 'wrong-guild', guild_id: otherGuild },
  ]);
  expect(result(await loadProtocolEditor(fromCase)).channels).toEqual(
    [channel, otherChannel].map(({ id, name }) => ({ id, name }))
  );
  expect(result(await compareProtocolEdit(fromCase, ads, 0))).toMatchObject({
    kind: 'question',
    field: 'channelId',
  });
  expect(
    result(
      await compareProtocolEdit(
        fromCase,
        { ...ads, text: 'Allow advertising in #secret-room.', channelId: privateChannel.id },
        0
      )
    )
  ).toMatchObject({ kind: 'unsupported' });
  currentUser = admin;
  const proposal = result(
    await compareProtocolEdit(scope, { ...ads, channelId: otherChannel.id }, 0)
  );
  if (proposal.kind !== 'comparison') throw new Error(proposal.kind);
  const id = result(await rehearseProtocolEdit(scope, proposal.draft));
  api.channels.mockResolvedValue([channel, { ...otherChannel, name: 'renamed' }]);
  expect(await activateProtocolEdit(scope, id, 0)).toMatchObject({ ok: false, code: 'changed' });
  api.channels.mockResolvedValue([channel]);
  expect((await activateProtocolEdit(scope, id, 0)).ok).toBe(false);
  expect((await active()).revision).toBe(0);
});

it.each([
  { role_gate_enabled: false },
  { honeypot_role_id: null },
  { honeypot_role_id: '912000000000000027' },
  { honeypot_role_response_mode: 'notify_only' },
  { captcha_mode: 'off' },
  { captcha_method: 'none' },
])('reports missing trap prerequisites and blocks unsupported automation %j', async (patch) => {
  await updateSettings(patch);
  const editor = result(await loadProtocolEditor(scope));
  expect(editor.prerequisites.length).toBeGreaterThan(0);
  const id = await rehearse();
  expect(await activateProtocolEdit(scope, id, 0)).toMatchObject({
    ok: false,
    code: 'setup_required',
  });
  expect((await active()).revision).toBe(0);
  const adId = await rehearse(scope, ads);
  expect((await activateProtocolEdit(scope, adId, 0)).ok).toBe(true);
  expect((await active()).rule.advertising?.channelId).toBe(channel.id);
});

it('distinguishes an explicit staff-only edit from a rollback that restores automated message enforcement', async () => {
  await updateSettings({
    message_detection_response_mode: 'restrict',
    message_detection_auto_kick_enabled: true,
  });
  result(await activateProtocolEdit(scope, await rehearse(), 0));
  result(
    await activateProtocolEdit(
      scope,
      result(await rehearseProtocolEdit(scope, await draftFor(scope, ads, 1))),
      1
    )
  );
  await updateSettings({ captcha_mode: 'off' });
  api.channels.mockResolvedValue([staffChannel]);
  const rollback = result(await compareProtocolEdit(scope, { kind: 'rollback', revision: 1 }, 2));
  if (rollback.kind !== 'comparison') throw new Error(rollback.kind);
  expect(rollback.comparison).toMatchObject({
    requiresTrapSetup: true,
    advertisingNotice: expect.stringMatching(/restrict.*kick/i),
  });
  expect(
    await activateProtocolEdit(scope, result(await rehearseProtocolEdit(scope, rollback.draft)), 2)
  ).toMatchObject({ ok: false, code: 'setup_required' });
  const manual = result(
    await compareProtocolEdit(scope, { text: 'Handle advertising manually.' }, 2)
  );
  if (manual.kind !== 'comparison') throw new Error(manual.kind);
  expect(manual.comparison).toMatchObject({ requiresTrapSetup: false });
  expect(manual.comparison.examples.find((e) => e.id === 'portfolio')?.after.outcome).toBe('staff');
  result(
    await activateProtocolEdit(scope, result(await rehearseProtocolEdit(scope, manual.draft)), 2)
  );
  expect((await active()).rule).toMatchObject({ manualAdvertising: true, advertising: null });
});

it('serializes competing publications, consumes rehearsal IDs and reverts through a fresh revision', async () => {
  const first = await rehearse();
  const second = await rehearse(scope, { text: 'Send clean passes to staff.' });
  const attempts = await Promise.all(
    [first, second].map((id) => activateProtocolEdit(scope, id, 0))
  );
  expect(attempts.filter((attempt) => attempt.ok)).toHaveLength(1);
  expect((await active()).revision).toBe(1);
  for (const id of [first, second])
    expect((await activateProtocolEdit(scope, id, 0)).ok).toBe(false);
  expect(await compareProtocolEdit(scope, checks, 0)).toMatchObject({ ok: false, code: 'changed' });
  const rollback = result(await compareProtocolEdit(scope, { kind: 'rollback', revision: 0 }, 1));
  if (rollback.kind !== 'comparison') throw new Error(rollback.kind);
  expect((await activateProtocolEdit(scope, rollback.draft, 1)).ok).toBe(false);
  const reviewed = result(await rehearseProtocolEdit(scope, rollback.draft));
  expect((await activateProtocolEdit(scope, reviewed, 1)).ok).toBe(true);
  expect(await active()).toMatchObject({ revision: 2, rule: { trap: 'manual' } });
  expect(result(await loadProtocolEditor(scope)).history.map((h) => h.revision)).toEqual([1, 2]);
});

it('preserves generic setup and rejects a stale comparison even when the rule version is unchanged', async () => {
  const id = await rehearse();
  await setup.updateGuildSetup({ guildId, heuristicMessageThreshold: 8 });
  expect(await activateProtocolEdit(scope, id, 0)).toMatchObject({ ok: false, code: 'changed' });
  const fresh = await rehearse();
  expect((await activateProtocolEdit(scope, fresh, 0)).ok).toBe(true);
  const attempt = { guildId, heuristicMessageThreshold: 9, moderation_protocols: { revision: 15 } };
  await expect(setup.updateGuildSetup(attempt)).rejects.toThrow();
  await setup.updateGuildSetup({ guildId, heuristicMessageThreshold: 9 });
  expect(await setup.getServer(guildId)).toMatchObject({
    heuristic_message_threshold: 9,
    settings: { unrelated: 'keep' },
  });
  expect(await active()).toMatchObject({ revision: 1, rule: { trap: 'restore' } });
});

it('checks the locked configuration even if setup saves between the Discord check and publication', async () => {
  const id = await rehearse();
  api.channels.mockImplementationOnce(async () => {
    await setup.updateGuildSetup({ guildId, heuristicMessageThreshold: 10 });
    return [channel];
  });
  expect(await activateProtocolEdit(scope, id, 0)).toMatchObject({ ok: false, code: 'changed' });
  expect((await active()).revision).toBe(0);
  const fresh = await rehearse();
  const [published] = await Promise.all([
    activateProtocolEdit(scope, fresh, 0),
    setup.updateGuildSetup({ guildId, heuristicMessageThreshold: 11 }),
  ]);
  expect((await active()).revision).toBe(published.ok ? 1 : 0);
  if (!published.ok) expect(published.code).toBe('changed');
  expect(await setup.getServer(guildId)).toMatchObject({
    heuristic_message_threshold: 11,
    settings: { unrelated: 'keep' },
  });
});

it('binds admin handles to the actor and detects a draft replaced before rehearsal', async () => {
  const draft = await draftFor();
  currentUser = staff;
  api.guild.mockResolvedValueOnce({ id: guildId, owner_id: staff });
  expect(await rehearseProtocolEdit(scope, draft)).toMatchObject({
    ok: false,
    code: 'access_denied',
  });
  currentUser = admin;
  const alternate = await draftFor(scope, { text: 'Send clean passes to staff.' });
  await pool.query(
    'update moderation_protocol_proposals set draft=(select draft from moderation_protocol_proposals where id=$2) where id=$1',
    [draft, alternate]
  );
  expect(await rehearseProtocolEdit(scope, draft)).toMatchObject({ ok: false, code: 'changed' });
  const fresh = await rehearse();
  currentUser = staff;
  api.guild.mockResolvedValueOnce({ id: guildId, owner_id: staff });
  expect(await activateProtocolEdit(scope, fresh, 0)).toMatchObject({
    ok: false,
    code: 'access_denied',
  });
  expect((await active()).revision).toBe(0);
});

it('limits Manage Guild and Moderate Members to suggestions and requires Administrator to publish or roll back', async () => {
  currentUser = staff;
  api.member.mockImplementation((_guild: string, id: string) => ({ user: { id }, roles: [] }));
  api.roles.mockResolvedValue([{ id: guildId, permissions: String(P.ModerateMembers) }]);
  expect(result(await loadProtocolEditor(scope))).toMatchObject({
    canActivate: false,
    channels: [],
  });
  api.roles.mockResolvedValue([{ id: guildId, permissions: String(P.ManageGuild) }]);
  expect(result(await loadProtocolEditor(scope))).toMatchObject({
    canActivate: false,
    channels: [],
  });
  const request = { text: 'Guidance: Check for a prior invitation.' };
  const suggested = await rehearse(scope, request);
  expect(await activateProtocolEdit(scope, suggested, 0)).toMatchObject({
    ok: false,
    code: 'access_denied',
  });
  api.roles.mockResolvedValue([{ id: guildId, permissions: String(P.Administrator) }]);
  expect(result(await loadProtocolEditor(scope)).canActivate).toBe(true);
  const publish = await rehearse(scope, request);
  expect((await activateProtocolEdit(scope, publish, 0)).ok).toBe(true);
  const revert = result(await compareProtocolEdit(scope, { kind: 'rollback', revision: 0 }, 1));
  if (revert.kind !== 'comparison') throw new Error(revert.kind);
  const handle = result(await rehearseProtocolEdit(scope, revert.draft));
  api.roles.mockResolvedValue([{ id: guildId, permissions: String(P.ManageGuild) }]);
  expect(await activateProtocolEdit(scope, handle, 1)).toMatchObject({
    ok: false,
    code: 'access_denied',
  });
  expect((await active()).revision).toBe(1);
  api.roles.mockResolvedValue([{ id: guildId, permissions: '0' }]);
  expect((await loadProtocolEditor(scope)).ok).toBe(false);
});

it('checks provider readiness again and still permits turning off an unavailable check', async () => {
  const candidate = await rehearse();
  api.issues.mockReturnValue(['missing']);
  expect(await activateProtocolEdit(scope, candidate, 0)).toMatchObject({
    ok: false,
    code: 'setup_required',
  });
  api.issues.mockReturnValue([]);
  const id = await rehearse();
  expect((await activateProtocolEdit(scope, id, 0)).ok).toBe(true);
  api.issues.mockReturnValue(['missing']);
  const disabled = await draftFor(scope, { text: 'Disable trap role checks.' }, 1);
  const stop = result(await rehearseProtocolEdit(scope, disabled));
  expect((await activateProtocolEdit(scope, stop, 1)).ok).toBe(true);
  expect(await active()).toMatchObject({ revision: 2, rule: { trap: 'manual' } });
});

it.each([
  ['missing staff channel', [channel]],
  ['missing verification channel', [staffChannel]],
  ['staff channel in another server', [channel, { ...staffChannel, guild_id: otherGuild }]],
  ['verification channel in another server', [{ ...channel, guild_id: otherGuild }, staffChannel]],
  ['staff channel is a forum', [channel, { ...staffChannel, type: 15 }]],
  ['verification channel is an announcement channel', [{ ...channel, type: 5 }, staffChannel]],
  [
    'staff embeds denied',
    [
      channel,
      {
        ...staffChannel,
        permission_overwrites: [{ id: bot, type: 1, deny: String(P.EmbedLinks), allow: '0' }],
      },
    ],
  ],
  [
    'private thread creation denied',
    [
      {
        ...channel,
        permission_overwrites: [
          { id: botRole, type: 0, deny: String(P.CreatePrivateThreads), allow: '0' },
        ],
      },
      staffChannel,
    ],
  ],
  [
    'thread messages denied',
    [
      {
        ...channel,
        permission_overwrites: [
          { id: guildId, type: 0, deny: String(P.SendMessagesInThreads), allow: '0' },
        ],
      },
      staffChannel,
    ],
  ],
  [
    'missing verification permission facts',
    [{ ...channel, permission_overwrites: undefined }, staffChannel],
  ],
] as const)(
  'blocks activation when case delivery becomes unavailable after rehearsal: %s',
  async (_label, resources) => {
    const id = await rehearse();
    api.channels.mockResolvedValue(resources);
    expect(await activateProtocolEdit(scope, id, 0)).toMatchObject({
      ok: false,
      code: 'setup_required',
    });
    expect((await active()).revision).toBe(0);
  }
);

it('checks private staff channel reachability without sharing its identity with responders', async () => {
  currentUser = staff;
  const available = result(await loadProtocolEditor(scope));
  expect(available.prerequisites).toEqual([]);
  expect(JSON.stringify(available)).not.toContain(staffChannel.id);
  expect(JSON.stringify(available)).not.toContain(staffChannel.name);
  api.channels.mockResolvedValue([
    channel,
    {
      ...staffChannel,
      permission_overwrites: [
        ...staffChannel.permission_overwrites,
        { id: bot, type: 1, deny: String(P.SendMessages), allow: '0' },
      ],
    },
  ]);
  const blocked = result(await loadProtocolEditor(scope));
  expect(blocked.prerequisites.length).toBeGreaterThan(0);
  expect(JSON.stringify(blocked)).not.toContain(staffChannel.id);
  expect(JSON.stringify(blocked)).not.toContain(staffChannel.name);
});

it.each([
  ['Manage Roles revoked', botRole, { permissions: String(botPermissions & ~P.ManageRoles) }],
  ['case role moved above bot', caseRole, { position: 8 }],
  ['trap role tied with bot', trapRole, { position: 6 }],
  ['member access role above bot', accessRole, { position: 9 }],
  ['managed member access role', accessRole, { managed: true }],
  ['missing role hierarchy', botRole, { position: undefined }],
] as const)('rejects an unusable role after rehearsal: %s', async (_label, roleId, patch) => {
  await updateSettings({ member_access_role_id: accessRole });
  expect(result(await loadProtocolEditor(scope)).prerequisites).toEqual([]);
  const id = await rehearse();
  api.roles.mockResolvedValue(
    guildRoles(guildId).map((role) => (role.id === roleId ? { ...role, ...patch } : role))
  );
  expect(await activateProtocolEdit(scope, id, 0)).toMatchObject({
    ok: false,
    code: 'setup_required',
  });
  expect((await active()).revision).toBe(0);
});

it.each([caseRole, trapRole, guildId, '912000000000000017'])(
  'rejects a conflicting or unavailable member access role %s',
  async (memberAccess) => {
    await updateSettings({ member_access_role_id: memberAccess });
    const id = await rehearse();
    expect(await activateProtocolEdit(scope, id, 0)).toMatchObject({
      ok: false,
      code: 'setup_required',
    });
  }
);

it('still permits stopping a published rule when delivery and role management are unavailable', async () => {
  const id = await rehearse();
  expect((await activateProtocolEdit(scope, id, 0)).ok).toBe(true);
  api.channels.mockResolvedValue([]);
  api.roles.mockResolvedValue(
    guildRoles(guildId).map((role) => (role.id === botRole ? { ...role, permissions: '0' } : role))
  );
  const draft = await draftFor(scope, { text: 'Disable trap role checks.' }, 1);
  const stop = result(await rehearseProtocolEdit(scope, draft));
  expect((await activateProtocolEdit(scope, stop, 1)).ok).toBe(true);
  expect((await active()).rule.trap).toBe('manual');
});

it.each(['administrator', 'responder'] as const)(
  'rejects a %s losing authority on the later case visibility read',
  async (kind) => {
    currentUser = staff;
    const assigned = kind === 'administrator' ? authorityRole : staffRole;
    let revoked = false;
    api.member.mockImplementation((_guild: string, id: string) => ({
      user: { id },
      roles: id === bot ? [botRole] : revoked ? [] : [assigned],
    }));
    const draft = await draftFor(fromCase);
    const rehearsal =
      kind === 'administrator' ? result(await rehearseProtocolEdit(fromCase, draft)) : null;
    let reads = 0;
    api.member.mockImplementation((_guild: string, id: string) => {
      if (id === staff && ++reads > 1) revoked = true;
      return { user: { id }, roles: id === bot ? [botRole] : revoked ? [] : [assigned] };
    });
    const response = rehearsal
      ? await activateProtocolEdit(fromCase, rehearsal, 0)
      : await rehearseProtocolEdit(fromCase, draft);
    expect(response).toMatchObject({ ok: false, code: 'access_denied' });
    expect((await active()).revision).toBe(0);
    currentUser = admin;
    expect(result(await loadProtocolEditor(scope)).suggestions).toEqual([]);
  }
);
