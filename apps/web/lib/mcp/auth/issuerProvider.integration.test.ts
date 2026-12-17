import {
  start,
  select,
  issuer,
  exchange,
  consent,
  admission,
  pool,
  client,
  auth,
  session,
  refresh,
  call,
  cookie,
  origin,
  resource,
  discordId,
  payload,
} from './issuerFixture';
import { expect, it, vi } from 'vitest';
import dns from 'node:dns/promises';
import https from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { createMcpIssuer } from './issuer';
import { createBearerVerifier } from './principal';
import { fetchClientMetadataResource } from '@drasil/mcp-runtime/cimd-node';

it('uses the maintained CIMD discovery with public DNS pinning and no redirect following', async () => {
  const metadataUrl = 'https://client.example/metadata.json';
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = {
    keys: [
      {
        ...keys.publicKey.export({ format: 'jwk' }),
        kid: 'controlled-key',
        alg: 'RS256',
        use: 'sig',
      },
    ],
  };
  const metadata = {
    client_id: metadataUrl,
    client_name: 'Controlled CIMD client',
    redirect_uris: ['https://client.example/callback'],
    token_endpoint_auth_method: 'private_key_jwt',
    jwks_uri: 'https://client.example/jwks.json',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: 'drasil:read offline_access',
  };
  let status = 200;
  let lookups = 0;
  let requests = 0;
  let mixed = false;
  const controlledLookup = (async () => {
    lookups++;
    return mixed
      ? [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ]
      : [{ address: '93.184.216.34', family: 4 }];
  }) as unknown as typeof dns.lookup;
  const dnsSpy = vi.spyOn(dns, 'lookup').mockImplementation(controlledLookup);
  const httpsSpy = vi
    .spyOn(https, 'request')
    .mockImplementation((...args: Parameters<typeof https.request>) => {
      requests++;
      const [url, options, callback] = args as unknown as [
        URL,
        https.RequestOptions,
        (response: IncomingMessage) => void,
      ];
      expect(url.hostname).toBe('client.example');
      expect(options.servername).toBe('client.example');
      expect(options.headers).toMatchObject({ host: 'client.example' });
      expect(options.agent).toBe(false);
      const lookup = options.lookup as (
        host: string,
        options: { all: boolean },
        callback: (error: Error | null, address: unknown, family?: number) => void
      ) => void;
      lookup(url.hostname, { all: false }, (error, address, family) => {
        expect(error).toBeNull();
        expect(address).toBe('93.184.216.34');
        expect(family).toBe(4);
      });
      lookup(url.hostname, { all: true }, (error, address) => {
        expect(error).toBeNull();
        expect(address).toEqual([{ address: '93.184.216.34', family: 4 }]);
      });
      const request = new EventEmitter() as ClientRequest;
      request.end = (() => {
        const response = Readable.from([
          Buffer.from(JSON.stringify(url.pathname === '/jwks.json' ? jwks : metadata)),
        ]) as IncomingMessage;
        response.statusCode = status;
        response.headers = {
          'content-type': 'application/json',
          'cache-control': 'max-age=3600',
          ...(status === 302 ? { location: 'https://private.example/' } : {}),
        };
        callback(response);
        return request;
      }) as ClientRequest['end'];
      return request;
    });
  syncBuiltinESMExports();
  try {
    const a = await start({ client_id: metadataUrl, redirect_uris: metadata.redirect_uris });
    const grant = await select(a, '111111111111111111');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = [
      { alg: 'RS256', kid: 'controlled-key', typ: 'JWT' },
      {
        iss: metadataUrl,
        sub: metadataUrl,
        aud: issuer + '/oauth2/token',
        iat: now,
        exp: now + 60,
        jti: randomUUID(),
      },
    ]
      .map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
      .join('.');
    const assertion =
      unsigned + '.' + sign('sha256', Buffer.from(unsigned), keys.privateKey).toString('base64url');
    const tokens = await exchange(a, await consent(a), {
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
    });
    expect((await admission(tokens)).connectionId).toBe(grant.id);
    expect(lookups).toBe(2);
    expect(requests).toBe(2);
    expect(
      (
        await pool.query(
          "select cardinality(starts) as count from mcp_rate_buckets where category='metadata' and subject='global'"
        )
      ).rows[0].count
    ).toBe(2);
    expect((await pool.query('select * from mcp_metadata_permits')).rowCount).toBe(0);
    status = 302;
    const response = await fetchClientMetadataResource('https://client.example/redirect', {});
    expect(response.status).toBe(302);
    expect(requests).toBe(3);
    mixed = true;
    await expect(fetchClientMetadataResource('https://client.example/mixed', {})).rejects.toThrow(
      'public-routable'
    );
    expect(requests).toBe(3);
  } finally {
    dnsSpy.mockRestore();
    httpsSpy.mockRestore();
    syncBuiltinESMExports();
  }
});

it('rejects an expired provider-signed query before creating a selection', async () => {
  const a = await start(await client());
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(Date.now() + 31 * 60 * 1000));
  try {
    await expect(auth.flows.createAuthorizationFlow(session, a.signedQuery)).rejects.toThrow();
  } finally {
    vi.useRealTimers();
  }
});

it('does not permit provider consent to expand the persisted approved subset', async () => {
  const a = await start(await client(), 'drasil:read drasil:moderate offline_access');
  await select(a, '111111111111111111', ['drasil:read', 'offline_access']);
  const code = await consent(a);
  await exchange(a, code, {}, 400);
});

it('rejects refresh when the verified Discord account relation disappears', async () => {
  const a = await start(await client());
  await select(a, '111111111111111111');
  const tokens = await exchange(a, await consent(a));
  await pool.query('delete from mcp_auth_account where "userId"=$1', [session.user.id]);
  await expect(admission(tokens)).rejects.toThrow();
  await refresh(a, tokens, 400);
});

it('disables unused grants, session JWT issuance and client administration', async () => {
  await call(
    '/oauth2/token',
    { grant_type: 'client_credentials', client_id: 'unused' },
    { anonymous: true, form: true, status: 400 }
  );
  for (const path of ['/token', '/admin/oauth2/create-client', '/oauth2/create-client']) {
    const response = await auth.handler(new Request(issuer + path, { headers: { cookie } }));
    expect(response.status).toBe(404);
  }
});

it('commits only one selection when the same flow is submitted concurrently', async () => {
  const a = await start(await client());
  const selected = await Promise.allSettled([
    select(a, '111111111111111111'),
    select(a, '222222222222222222'),
  ]);
  expect(selected.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(selected.filter((result) => result.status === 'rejected')).toHaveLength(1);
  expect((await pool.query('select id from mcp_connections')).rows).toHaveLength(1);
  expect((await pool.query('select id from mcp_authorization_references')).rows).toHaveLength(1);
});

it('serves SDK reads using real issued bearer identity and rejects expired, wrong-audience and revoked grants at HTTP admission', async () => {
  const { createMcpHandler } = await import('../server');
  const { createMcpReadTools } = await import('../tools/reads');
  const { Client: SdkClient, StreamableHTTPClientTransport } =
    await import('@modelcontextprotocol/client');
  const a = await start(await client());
  const grant = await select(a, '111111111111111111');
  const tokens = await exchange(a, await consent(a));
  const config = {
    origin,
    issuer,
    resource,
    authSecret: 'integration-continuation-'.repeat(3),
    cursorSecret: 'integration-cursor-'.repeat(3),
  };
  const execute = vi.fn(async () => ({
    kind: 'allowed' as const,
    items: [],
    nextCursor: null,
    truncated: false,
  }));
  const unused = async (): Promise<never> => {
    throw new Error('unused mutation');
  };
  const handler = createMcpHandler({
    config,
    tools: createMcpReadTools({ execute }),
    service: { submit: unused, confirm: unused, cancel: unused, status: unused },
    loadIntent: async () => null,
    verifyBearer: createBearerVerifier({ pool, config }),
  });
  const sdk = new SdkClient(
    { name: 'real-issuer-test', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } }
  );
  await sdk.connect(
    new StreamableHTTPClientTransport(new URL(resource), {
      authProvider: { token: async () => tokens.access_token },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        request.headers.set('host', 'localhost');
        return handler(request);
      },
    })
  );
  try {
    await sdk.callTool({ name: 'drasil_list_guilds', arguments: {} });
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: discordId,
        clientId: a.client.client_id,
        connectionId: grant.id,
        grantVersion: 1,
        scopes: ['drasil:read'],
      }),
      expect.objectContaining({ kind: 'list_guilds' }),
      undefined
    );
    for (const change of [
      { exp: Math.floor(Date.now() / 1000) - 60 },
      { aud: 'https://other.example/api/mcp' },
    ]) {
      const signed = await auth.auth.api.signJWT({
        body: { payload: { ...payload(tokens), ...change } },
      });
      const response = await handler(
        new Request(resource, {
          headers: { host: 'localhost', authorization: `Bearer ${signed.token}` },
        })
      );
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain(
        `${origin}/.well-known/oauth-protected-resource/api/mcp`
      );
    }
    await pool.query('update mcp_connections set revoked_at=now(),version=version+1 where id=$1', [
      grant.id,
    ]);
    expect(
      (
        await handler(
          new Request(resource, {
            headers: { host: 'localhost', authorization: `Bearer ${tokens.access_token}` },
          })
        )
      ).status
    ).toBe(401);
  } finally {
    await sdk.close();
  }
});

it('rejects unsupported or ambiguous registration ingress before allocating a client', async () => {
  const before = Number(
    (await pool.query('select count(*) from mcp_auth_oauth_client')).rows[0].count
  );
  for (const ip of ['', '127.0.0.1,', '1.2.3.4, 5.6.7.8']) {
    const response = await auth.handler(
      new Request(issuer + '/oauth2/register', {
        method: 'POST',
        headers: { 'x-forwarded-for': ip, 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://client.example/callback'] }),
      })
    );
    expect(response.status).toBe(503);
  }
  expect(
    Number((await pool.query('select count(*) from mcp_auth_oauth_client')).rows[0].count)
  ).toBe(before);
});

it('enforces the shared global registration budget across actual issuer instances before allocation', async () => {
  const other = createMcpIssuer({
    pool,
    config: {
      origin,
      issuer,
      resource,
      authSecret: 'integration-only-secret-'.repeat(3),
      cursorSecret: 'integration-cursor-'.repeat(3),
      ipHashSecret: 'integration-ip-hash-'.repeat(3),
    },
    discord: { clientId: 'controlled-client', clientSecret: 'controlled-secret' },
  });
  for (let i = 0; i < 101; i++) {
    const response = await (i % 2 ? other : auth).handler(registrationRequest(`192.0.2.${i + 1}`));
    expect(response.status).toBe(i === 100 ? 429 : 201);
    if (i === 100) expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
  }
  expect(
    Number((await pool.query('select count(*) from mcp_auth_oauth_client')).rows[0].count)
  ).toBe(100);
});

it('uses the safe logger in the real maintained issuer context', async () => {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'info').mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  try {
    const context = await auth.auth.$context;
    context.logger.error(
      'Bearer AUDIT_SENTINEL',
      { refresh_token: 'REFRESH_SENTINEL' },
      new Error('PRIVATE_SENTINEL')
    );
    expect(lines).toContain(JSON.stringify({ event: 'provider', level: 'error' }));
    expect(lines.join('')).not.toMatch(/SENTINEL|Bearer|refresh_token/);
  } finally {
    log.mockRestore();
  }
});

it('blocks alternate provider registration path spellings without client allocation', async () => {
  for (const path of ['/oauth2/register/', '//oauth2/register', '/oauth2/%72egister']) {
    const response = await auth.handler(
      new Request(issuer + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://client.example/callback'] }),
      })
    );
    expect(response.status).toBe(404);
  }
  expect(
    Number((await pool.query('select count(*) from mcp_auth_oauth_client')).rows[0].count)
  ).toBe(0);
});

it('keeps issuer secret ownership explicit despite ambient global rings', async () => {
  vi.stubEnv(
    'BETTER_AUTH_SECRETS',
    '[{"version":90,"value":"ambient-should-not-control-this-issuer-000000000"}]'
  );
  try {
    const isolated = createMcpIssuer({
      pool,
      config: {
        origin,
        issuer,
        resource,
        authSecret: 'legacy-only-key-'.repeat(3),
        cursorSecret: 'cursor-key-'.repeat(4),
        authSecrets: [
          { version: 2, value: 'current-mcp-key-'.repeat(3) },
          { version: 1, value: 'old-mcp-key-'.repeat(4) },
        ],
      },
      discord: { clientId: 'controlled-client', clientSecret: 'controlled-secret' },
    });
    expect((await isolated.auth.$context).secret).toBe('current-mcp-key-'.repeat(3));
  } finally {
    vi.stubEnv('BETTER_AUTH_SECRETS', undefined);
  }
});

function registrationRequest(ip: string) {
  return new Request(issuer + '/oauth2/register', {
    method: 'POST',
    headers: { 'x-forwarded-for': ip, 'content-type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: ['https://client.example/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    }),
  });
}

it('keeps the hourly IP gate after native short-window counters reset', async () => {
  for (let i = 0; i < 11; i++) {
    await pool.query('delete from mcp_auth_rate_limit');
    const response = await auth.handler(registrationRequest('192.0.2.200'));
    expect(response.status).toBe(i === 10 ? 429 : 201);
  }
  expect(
    Number((await pool.query('select count(*) from mcp_auth_oauth_client')).rows[0].count)
  ).toBe(10);
  const buckets = (
    await pool.query(
      "select subject from mcp_rate_buckets where category='registration' and subject<>'global'"
    )
  ).rows;
  expect(buckets).toHaveLength(1);
  expect(buckets[0].subject).toMatch(/^ip:[a-f0-9]{64}$/);
});

it('registers through a Next-style proxied request without losing the JSON body', async () => {
  const native = new Request(issuer + '/oauth2/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.201' },
    body: JSON.stringify({
      client_name: 'Proxied controlled client',
      redirect_uris: ['https://client.example/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    }),
  });
  const request = new Proxy(native, { get: (target, key) => Reflect.get(target, key, target) });
  const response = await auth.handler(request);
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({
    client_name: 'Proxied controlled client',
    redirect_uris: ['https://client.example/callback'],
  });
});
