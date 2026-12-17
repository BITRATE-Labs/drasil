import {
  client,
  start,
  select,
  consent,
  exchange,
  payload,
  refresh,
  admission,
  discordId,
  session,
  pool,
  call,
  cookie,
  auth,
  origin,
  issuer,
  resource,
  verify,
} from './issuerFixture';
import { expect, it } from 'vitest';
import { fetchClientMetadataResource } from '@drasil/mcp-runtime/cimd-node';

it('isolates concurrent OAuth grant references', async () => {
  const [clientA, clientB] = [await client('A'), await client('B')];
  const [a, b] = await Promise.all([start(clientA), start(clientB)]);
  const grantB = await select(b, '222222222222222222');
  const grantA = await select(a, '111111111111111111');
  const [codeA, codeB] = await Promise.all([consent(a), consent(b)]);
  const tokensB = await exchange(b, codeB);
  const tokensA = await exchange(a, codeA);
  const tokenA = payload(tokensA);
  const tokenB = payload(tokensB);
  expect(tokenA.delegation_grant_id).toBe(grantA.id);
  expect(tokenB.delegation_grant_id).toBe(grantB.id);
  expect(payload(await refresh(b, tokensB)).delegation_grant_id).toBe(grantB.id);
  expect(payload(await refresh(a, tokensA)).delegation_grant_id).toBe(grantA.id);
  expect(await admission(tokensA)).toMatchObject({
    userId: discordId,
    connectionId: grantA.id,
    clientId: clientA.client_id,
    grantVersion: 1,
  });
});

it('isolates two connections for the same client and freezes reduced consent scopes', async () => {
  const c = await client();
  const a = await start(c, 'drasil:read drasil:moderate offline_access');
  const b = await start(c);
  const grantA = await select(a, '111111111111111111', ['drasil:read', 'offline_access']);
  const grantB = await select(b, '222222222222222222');
  const tokenB = await exchange(b, await consent(b));
  const tokenA = await exchange(a, await consent(a, ['drasil:read', 'offline_access']));
  expect(payload(await refresh(a, tokenA))).toMatchObject({
    delegation_grant_id: grantA.id,
    scope: 'drasil:read offline_access',
  });
  expect(payload(await refresh(b, tokenB)).delegation_grant_id).toBe(grantB.id);
});

it('uses the verified Discord account relation and separate cookies for phone-only users', async () => {
  expect(session.user.id).not.toBe(discordId);
  const row = (
    await pool.query('select * from mcp_auth_account where "userId"=$1', [session.user.id])
  ).rows[0];
  expect(row).toMatchObject({ accountId: discordId, providerId: 'discord' });
  expect((await call('/get-session')).json.user.email).toBe(
    `${discordId}@discord.placeholder.invalid`
  );
  expect(cookie).toContain('drasil_mcp');
});

it('publishes discovery and enforces access and refresh lifetimes', async () => {
  const discovery = await auth.discovery(
    new Request(origin + '/.well-known/oauth-authorization-server/api/mcp-auth')
  );
  expect(await discovery.json()).toMatchObject({
    issuer,
    grant_types_supported: ['authorization_code', 'refresh_token'],
  });
  const a = await start(await client());
  await select(a, '111111111111111111');
  const tokens = await exchange(a, await consent(a));
  expect(tokens.expires_in).toBe(900);
  const claims = payload(tokens);
  expect(Number(claims.exp) - Number(claims.iat)).toBe(900);
  const rows = (await pool.query('select * from mcp_auth_oauth_refresh_token')).rows;
  expect(rows).toHaveLength(1);
  expect((rows[0].expiresAt - rows[0].createdAt) / 1000).toBe(2592000);
  expect(JSON.stringify(tokens)).not.toContain('controlled-discord');
});

it.each(['sign-out', 'expired-session cleanup'])(
  'preserves the frozen offline authorization after %s',
  async (ending) => {
    const a = await start(await client(), 'drasil:read drasil:moderate offline_access');
    const approvedScopes = ['drasil:read', 'offline_access'];
    const grant = await select(a, '111111111111111111', approvedScopes);
    const tokens = await exchange(a, await consent(a, approvedScopes));
    const reference = (
      await pool.query('select * from mcp_authorization_references where id=$1', [
        grant.referenceId,
      ])
    ).rows[0];
    const flow = (
      await pool.query('select * from mcp_authorization_flows where id=$1', [a.flow.id])
    ).rows[0];
    if (ending === 'sign-out') {
      await call('/sign-out', {});
    } else {
      await pool.query(
        `update mcp_auth_session set "expiresAt"=now()-interval '1 second' where id=$1`,
        [session.session.id]
      );
      expect((await call('/get-session')).json).toBeNull();
    }
    expect(
      (await pool.query('select id from mcp_auth_session where id=$1', [session.session.id])).rows
    ).toEqual([]);

    const rotated = await refresh(a, tokens);
    expect(payload(rotated)).toMatchObject({
      delegation_grant_id: grant.id,
      delegation_grant_version: 1,
      scope: approvedScopes.join(' '),
    });
    expect(await admission(rotated)).toMatchObject({
      userId: discordId,
      clientId: a.client.client_id,
      connectionId: grant.id,
      grantVersion: 1,
      scopes: ['drasil:read'],
    });
    expect((await pool.query('select * from mcp_authorization_references')).rows).toEqual([
      reference,
    ]);
    expect((await pool.query('select * from mcp_authorization_flows')).rows).toEqual([flow]);
    expect(reference).toMatchObject({
      issuer_session_id: session.session.id,
      connection_id: grant.id,
      frozen_grant_version: 1,
      scopes: approvedScopes,
    });
    const refreshRows = (await pool.query('select * from mcp_auth_oauth_refresh_token')).rows;
    expect(refreshRows).toHaveLength(2);
    for (const row of refreshRows) {
      expect(row).toMatchObject({
        referenceId: grant.referenceId,
        sessionId: null,
        scopes: approvedScopes,
      });
    }

    await pool.query('update mcp_connections set revoked_at=now(),version=version+1 where id=$1', [
      grant.id,
    ]);
    expect(await refresh(a, rotated, 400)).toMatchObject({ error: 'invalid_grant' });
    await expect(admission(rotated)).rejects.toThrow();
  }
);

it.each(['user', 'client', 'connection'])(
  'still rejects offline refresh after deleting its %s',
  async (owner) => {
    const a = await start(await client());
    const grant = await select(a, '111111111111111111');
    const tokens = await exchange(a, await consent(a));
    await call('/sign-out', {});
    const rotated = await refresh(a, tokens);
    if (owner === 'user') {
      await pool.query('delete from mcp_auth_user where id=$1', [session.user.id]);
    } else if (owner === 'client') {
      await pool.query('delete from mcp_auth_oauth_client where "clientId"=$1', [
        a.client.client_id,
      ]);
    } else {
      await pool.query('delete from mcp_connections where id=$1', [grant.id]);
    }
    expect((await pool.query('select id from mcp_authorization_references')).rows).toEqual([]);
    await refresh(a, rotated, 400);
    await expect(admission(rotated)).rejects.toThrow();
  }
);

it('rejects an actually expired refresh token', async () => {
  const a = await start(await client());
  const grant = await select(a, '111111111111111111');
  const tokens = await exchange(a, await consent(a));
  await pool.query(
    `update mcp_auth_oauth_refresh_token set "expiresAt"=now()-interval '1 second' where "referenceId"=$1`,
    [grant.referenceId]
  );
  expect(await refresh(a, tokens, 400)).toMatchObject({ error: 'invalid_grant' });
});

it.each(['deleted', 'expired'])(
  'rejects pending browser operations when the issuer session is %s',
  async (ending) => {
    const c = await client();
    const pending = await start(c);
    const selected = await start(c);
    const grant = await select(selected, '111111111111111111');
    if (ending === 'deleted') {
      await call('/sign-out', {});
    } else {
      await pool.query(
        `update mcp_auth_session set "expiresAt"=now()-interval '1 second' where id=$1`,
        [session.session.id]
      );
    }
    // A previously authenticated session object cannot authorize later browser work.
    await expect(
      auth.flows.createAuthorizationFlow(session, pending.signedQuery)
    ).rejects.toThrow();
    await expect(select(pending, '222222222222222222')).rejects.toThrow();
    await expect(
      auth.flows.cancelAuthorizationFlow(session, selected.signedQuery)
    ).rejects.toThrow();
    await expect(
      auth.flows.resolveProviderFlow(session, selected.signedQuery, grant.scopes)
    ).rejects.toThrow();
    expect((await pool.query('select id,revoked_at,version from mcp_connections')).rows).toEqual([
      { id: grant.id, revoked_at: null, version: 1 },
    ]);
  }
);

it('rejects stale versions and revoked grants at refresh and MCP admission', async () => {
  for (const change of ['version=version+1', 'revoked_at=now()']) {
    const a = await start(await client());
    const grant = await select(a, '111111111111111111');
    const tokens = await exchange(a, await consent(a));
    await pool.query(`update mcp_connections set ${change} where id=$1`, [grant.id]);
    await refresh(a, tokens, 400);
    await expect(admission(tokens)).rejects.toThrow();
  }
});

it('rotates refresh tokens and rejects replay', async () => {
  const a = await start(await client());
  await select(a, '111111111111111111');
  const tokens = await exchange(a, await consent(a));
  const rotated = await refresh(a, tokens);
  expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
  await refresh(a, tokens, 400);
  await refresh(a, rotated, 400);
});

it.each<Record<string, string>>([
  { code_verifier: 'wrong' },
  { redirect_uri: 'https://wrong.example/' },
  { resource: 'https://wrong.example/api/mcp' },
])('rejects invalid token exchange %j', async (overrides) => {
  const a = await start(await client());
  await select(a, '111111111111111111');
  await exchange(a, await consent(a), overrides, 400);
});

it('rejects unsigned, tampered, expired and foreign-session flow selections', async () => {
  const a = await start(await client());
  await expect(
    auth.flows.createAuthorizationFlow(
      session,
      a.signedQuery.replace('client_id=', 'client_id=wrong')
    )
  ).rejects.toThrow();
  await expect(
    auth.flows.createAuthorizationFlow(session, 'drasil_flow=unsigned')
  ).rejects.toThrow();
  await expect(
    auth.flows.createAuthorizationFlow(
      { ...session, session: { ...session.session, id: 'other' } },
      a.signedQuery
    )
  ).rejects.toThrow();
  await pool.query(
    "update mcp_authorization_flows set expires_at=now()-interval '1 second' where id=$1",
    [a.flow.id]
  );
  await expect(select(a, '111111111111111111')).rejects.toThrow();
});

it('makes selection immutable, and cancellation prevents continuation', async () => {
  const a = await start(await client());
  await select(a, '111111111111111111');
  await expect(select(a, '222222222222222222')).rejects.toThrow();
  await auth.flows.cancelAuthorizationFlow(session, a.signedQuery);
  await call('/oauth2/continue', { postLogin: true, oauth_query: a.signedQuery }, { status: 400 });
});

it('rate limits public dynamic registration', async () => {
  for (let i = 0; i < 5; i++) await client(`client-${i}`);
  await call(
    '/oauth2/register',
    {
      client_name: 'rate-limited',
      redirect_uris: ['https://client.example/callback'],
      token_endpoint_auth_method: 'none',
    },
    { anonymous: true, status: 429 }
  );
});

it('rejects non-public CIMD addresses through the maintained Node transport', async () => {
  for (const url of [
    'http://client.example/metadata',
    'https://127.0.0.1/metadata',
    'https://localhost/metadata',
  ]) {
    await expect(fetchClientMetadataResource(url, { headers: {} })).rejects.toThrow();
  }
});

it('never expands approved scopes from authorization-code token input', async () => {
  const a = await start(await client());
  await select(a, '111111111111111111');
  const tokens = await exchange(a, await consent(a), { scope: 'drasil:configure' });
  expect(payload(tokens).scope).toBe('drasil:read offline_access');
  await call(
    '/oauth2/token',
    {
      grant_type: 'refresh_token',
      client_id: a.client.client_id,
      refresh_token: tokens.refresh_token,
      resource,
      scope: 'drasil:configure',
    },
    { anonymous: true, form: true, status: 400 }
  );
});

it('rejects invalid signed claims and never falls back to another grant', async () => {
  const a = await start(await client());
  await select(a, '111111111111111111');
  const tokens = await exchange(a, await consent(a));
  const claims = payload(tokens);
  const changes: Record<string, unknown>[] = [
    { iss: 'https://other.example' },
    { aud: 'https://other.example/api/mcp' },
    { exp: Math.floor(Date.now() / 1000) - 60 },
    { delegation_grant_id: undefined },
    { delegation_grant_version: '1' },
    { delegation_grant_version: 2 },
    { delegation_grant_id: '00000000-0000-4000-8000-000000000000' },
    { sub: discordId },
    { client_id: 'other' },
    { scope: 'drasil:configure' },
    { scope: 'unknown' },
    { cnf: { jkt: 'bound-token' } },
  ];
  for (const change of changes) {
    const signed = await auth.auth.api.signJWT({ body: { payload: { ...claims, ...change } } });
    await expect(
      admission({ ...tokens, access_token: signed.token }),
      JSON.stringify(change)
    ).rejects.toThrow();
  }
  const corrupted = tokens.access_token.slice(0, -8) + 'tampered';
  await expect(admission({ ...tokens, access_token: corrupted })).rejects.toThrow();
  await expect(
    verify(new Request(resource, { headers: { authorization: `DPoP ${tokens.access_token}` } }))
  ).rejects.toThrow();
  await pool.query('update mcp_auth_oauth_client set disabled=true where "clientId"=$1', [
    a.client.client_id,
  ]);
  await expect(admission(tokens)).rejects.toThrow();
});

it('enforces S256, approved redirect, resource and scopes at authorization', async () => {
  const c = await client();
  const base = {
    response_type: 'code',
    client_id: c.client_id,
    redirect_uri: c.redirect_uris[0],
    scope: 'drasil:read',
    resource,
    code_challenge: 'A'.repeat(43),
    code_challenge_method: 'S256',
  };
  for (const change of [
    { code_challenge_method: 'plain' },
    { code_challenge: '' },
    { redirect_uri: 'https://evil.example/callback' },
    { scope: 'unknown' },
    { resource: 'https://other.example/api/mcp' },
  ]) {
    const response = await auth.handler(
      new Request(issuer + '/oauth2/authorize?' + new URLSearchParams({ ...base, ...change }), {
        headers: { accept: 'application/json', cookie },
      })
    );
    const value = await response.json();
    expect(
      response.status >= 400 ||
        Boolean(value.error) ||
        Boolean(value.url && new URL(value.url, origin).searchParams.get('error')),
      JSON.stringify({ change, value, status: response.status })
    ).toBe(true);
  }
});

it('rejects authorization code replay and cross-client exchange', async () => {
  const a = await start(await client());
  await select(a, '111111111111111111');
  const code = await consent(a);
  await exchange(a, code);
  await exchange(a, code, {}, 400);
  const b = await start(await client());
  await select(b, '222222222222222222');
  const codeB = await consent(b);
  await exchange(b, codeB, { client_id: a.client.client_id }, 400);
});

it('cancels only the selected flow and revokes an already minted token', async () => {
  const c = await client();
  const a = await start(c);
  const b = await start(c);
  await select(a, '111111111111111111');
  await select(b, '222222222222222222');
  const tokenA = await exchange(a, await consent(a));
  const tokenB = await exchange(b, await consent(b));
  await auth.flows.cancelAuthorizationFlow(session, a.signedQuery);
  await expect(admission(tokenA)).rejects.toThrow();
  await refresh(a, tokenA, 400);
  expect((await admission(await refresh(b, tokenB))).clientId).toBe(c.client_id);
});

it('rejects browser mutations without the exact origin and issuer session', async () => {
  await expect(
    auth.requireBrowserSession(
      new Request(origin + '/mcp/select-servers', { method: 'POST', headers: { cookie } })
    )
  ).rejects.toThrow();
  await expect(
    auth.requireBrowserSession(
      new Request(origin + '/mcp/select-servers', {
        method: 'POST',
        headers: { cookie, origin: 'https://evil.example' },
      })
    )
  ).rejects.toThrow();
  await expect(
    auth.requireBrowserSession(
      new Request(origin + '/mcp/select-servers', { method: 'POST', headers: { origin } })
    )
  ).rejects.toThrow();
  expect(
    await auth.requireBrowserSession(
      new Request(origin + '/mcp/select-servers', { method: 'POST', headers: { cookie, origin } })
    )
  ).toMatchObject({ user: { id: session.user.id }, session: { id: session.session.id } });
});

it('keeps immutable references and every issuer table private', async () => {
  const a = await start(await client());
  const selected = await select(a, '111111111111111111');
  await expect(
    pool.query('update mcp_authorization_references set frozen_grant_version=2 where id=$1', [
      selected.referenceId,
    ])
  ).rejects.toThrow('immutable');
  const tables = (
    await pool.query(
      "select relname,relrowsecurity from pg_class join pg_namespace on pg_namespace.oid=relnamespace where nspname='public' and relkind='r' and (relname like 'mcp_auth_%' or relname like 'mcp_authorization_%')"
    )
  ).rows;
  expect(tables).toHaveLength(15);
  expect(tables.every((row) => row.relrowsecurity)).toBe(true);
  const exposed = (
    await pool.query(
      "select table_name from information_schema.role_table_grants where grantee in ('anon','authenticated','PUBLIC') and (table_name like 'mcp_auth_%' or table_name like 'mcp_authorization_%')"
    )
  ).rows;
  expect(exposed).toEqual([]);
});

it('rejects a nonce appended outside the provider signed parameters', async () => {
  const c = await client();
  const response = await auth.auth.handler(
    new Request(
      issuer +
        '/oauth2/authorize?' +
        new URLSearchParams({
          response_type: 'code',
          client_id: c.client_id,
          redirect_uri: c.redirect_uris[0],
          scope: 'drasil:read',
          resource,
          code_challenge: 'A'.repeat(43),
          code_challenge_method: 'S256',
        }),
      { headers: { accept: 'application/json', cookie } }
    )
  );
  const url = new URL((await response.json()).url, origin);
  url.searchParams.set('drasil_flow', '00000000-0000-4000-8000-000000000000');
  await expect(auth.flows.createAuthorizationFlow(session, url.search.slice(1))).rejects.toThrow();
});
