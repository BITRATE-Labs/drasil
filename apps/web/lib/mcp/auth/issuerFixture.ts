import { afterAll, beforeAll, beforeEach, expect, vi } from 'vitest';
import { Pool } from 'pg';
import { createHash, randomBytes } from 'node:crypto';
import { createMcpIssuer } from './issuer';
import { createPrincipalVerifier } from './principal';

vi.stubEnv('VERCEL', '1');

vi.stubEnv('DRASIL_MCP_INGRESS', 'vercel-direct');

export const origin = 'http://localhost:3456';

export const issuer = `${origin}/api/mcp-auth`;

export const resource = `${origin}/api/mcp`;

export const discordId = '123456789012345678';

export const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });

export const auth = createMcpIssuer({
  pool,
  config: {
    origin,
    issuer,
    resource,
    authSecret: 'integration-only-secret-'.repeat(3),
    ipHashSecret: 'integration-ip-hash-'.repeat(3),
    cursorSecret: 'integration-cursor-'.repeat(3),
  },
  discord: { clientId: 'controlled-client', clientSecret: 'controlled-secret' },
});

export const verify = createPrincipalVerifier({
  pool,
  config: { origin, issuer, resource, authSecret: 'unused', cursorSecret: 'unused' },
});

export let cookie = '';

export let session: { user: { id: string }; session: { id: string; userId: string } };

interface Client {
  client_id: string;
  redirect_uris: string[];
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

const originalFetch = globalThis.fetch;

beforeAll(async () => {
  // Other disposable issuer fixtures use different encryption secrets.
  await pool.query('TRUNCATE mcp_auth_jwks');
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://discord.com/api/oauth2/token')
      return Response.json({
        access_token: 'controlled-discord-access',
        refresh_token: 'controlled-discord-refresh',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'identify',
      });
    if (decodeURIComponent(url) === 'https://discord.com/api/users/@me')
      return Response.json({
        id: discordId,
        username: 'phone-only',
        global_name: 'Phone only',
        avatar: null,
        discriminator: '0',
        email: null,
        verified: false,
      });
    if (url.startsWith(issuer)) return auth.handler(new Request(input, init));
    return originalFetch(input, init);
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await pool.end();
});

export async function call(
  path: string,
  body?: Record<string, string | boolean | string[]>,
  options: { anonymous?: boolean; form?: boolean; status?: number } = {}
) {
  const headers = new Headers({ accept: 'application/json', 'x-forwarded-for': '127.0.0.1' });
  if (!options.anonymous && cookie) headers.set('cookie', cookie);
  if (body) {
    headers.set(
      'content-type',
      options.form ? 'application/x-www-form-urlencoded' : 'application/json'
    );
    if (!options.form) headers.set('origin', origin);
  }
  const response = await auth.handler(
    new Request(issuer + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body
        ? options.form
          ? new URLSearchParams(body as Record<string, string>).toString()
          : JSON.stringify(body)
        : undefined,
    })
  );
  const text = await response.text();
  const json = text ? JSON.parse(text) : {};
  if (options.status !== undefined)
    expect(response.status, JSON.stringify(json)).toBe(options.status);
  else expect(response.status, JSON.stringify(json)).toBeLessThan(400);
  return { response, json };
}

beforeEach(async () => {
  await pool.query(
    'TRUNCATE mcp_rate_buckets,mcp_metadata_permits,mcp_auth_user, mcp_auth_verification, mcp_auth_oauth_client, mcp_auth_rate_limit, mcp_authorization_flows, mcp_connections CASCADE'
  );
  cookie = '';
  const login = await call('/sign-in/social', {
    provider: 'discord',
    callbackURL: origin + '/mcp/connect',
  });
  expect(new URL(login.json.url).searchParams.get('scope')).toBe('identify');
  cookie = login.response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const callback = await call(
    '/callback/discord?' +
      new URLSearchParams({
        code: 'controlled-code',
        state: new URL(login.json.url).searchParams.get('state')!,
      })
  );
  cookie = callback.response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  session = (await call('/get-session')).json;
});

export async function client(name = 'client'): Promise<Client> {
  return (
    await call(
      '/oauth2/register',
      {
        client_name: name,
        redirect_uris: ['https://client.example/callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: 'drasil:read drasil:moderate offline_access',
      },
      { anonymous: true }
    )
  ).json;
}

export async function start(c: Client, scopes = 'drasil:read offline_access') {
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: c.client_id,
    redirect_uri: c.redirect_uris[0],
    scope: scopes,
    state: randomBytes(24).toString('hex'),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource,
    drasil_flow: 'client-controlled',
  });
  const redirect = (await call('/oauth2/authorize?' + query)).json.url;
  const signedQuery = new URL(redirect, origin).search.slice(1);
  expect(new URL(redirect, origin).pathname).toBe('/mcp/select-servers');
  expect(new URLSearchParams(signedQuery).get('drasil_flow')).not.toBe('client-controlled');
  const flow = await auth.flows.createAuthorizationFlow(session, signedQuery);
  return { client: c, verifier, signedQuery, flow };
}

type Started = Awaited<ReturnType<typeof start>>;

export async function select(item: Started, guildId: string, scopes?: string[]) {
  return auth.flows.selectAuthorizationFlow(
    session,
    item.signedQuery,
    { mode: 'selected', guildIds: [guildId] },
    scopes
  );
}

export async function consent(item: Started, scopes?: string[]) {
  const continued = (
    await call('/oauth2/continue', { postLogin: true, oauth_query: item.signedQuery })
  ).json.url;
  expect(new URL(continued, origin).pathname).toBe('/mcp/consent');
  const consentQuery = new URL(continued, origin).search.slice(1);
  const accepted = (
    await call('/oauth2/consent', {
      accept: true,
      oauth_query: consentQuery,
      ...(scopes ? { scope: scopes.join(' ') } : {}),
    })
  ).json.url;
  return new URL(accepted).searchParams.get('code')!;
}

export async function exchange(
  item: Started,
  code: string,
  overrides: Record<string, string> = {},
  status?: number
): Promise<Tokens> {
  return (
    await call(
      '/oauth2/token',
      {
        grant_type: 'authorization_code',
        client_id: item.client.client_id,
        redirect_uri: item.client.redirect_uris[0],
        code,
        code_verifier: item.verifier,
        resource,
        ...overrides,
      },
      { anonymous: true, form: true, status }
    )
  ).json;
}

export async function refresh(item: Started, tokens: Tokens, status?: number): Promise<Tokens> {
  return (
    await call(
      '/oauth2/token',
      {
        grant_type: 'refresh_token',
        client_id: item.client.client_id,
        refresh_token: tokens.refresh_token,
        resource,
      },
      { anonymous: true, form: true, status }
    )
  ).json;
}

export function payload(tokens: Tokens): Record<string, unknown> {
  return JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url').toString());
}

export function admission(tokens: Tokens) {
  return verify(
    new Request(resource, { headers: { authorization: `Bearer ${tokens.access_token}` } })
  );
}
