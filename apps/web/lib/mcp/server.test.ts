import { fixture, args, data, modern } from './serverFixture';
import { expect, it } from 'vitest';
import { workflowDefinitions } from '@drasil/application';
import { MCP_RESULT_METADATA_BYTES, MCP_SERVER_RESULT_META } from './protocol';
import { toMcpQueryResult } from './results';

it('discovers the complete fixed catalog and preserves query envelopes over real HTTP', async () => {
  const h = await fixture(),
    c = await h.client();
  const listed = await c.listTools();
  expect(listed.tools.map((t) => t.name).sort()).toEqual(h.tools.map((t) => t.toolName).sort());
  expect(listed.tools).toHaveLength(workflowDefinitions.length + 16 + 3);
  const read = await c.callTool({ name: 'drasil_list_guilds', arguments: {} });
  expect(read).toMatchObject(toMcpQueryResult(h.query));
  expect(read._meta).toEqual(MCP_SERVER_RESULT_META);
  expect(
    Buffer.byteLength(JSON.stringify(read)) -
      Buffer.byteLength(JSON.stringify(toMcpQueryResult(h.query)))
  ).toBe(MCP_RESULT_METADATA_BYTES);
  expect(h.queries.execute).toHaveBeenCalledWith(
    h.actor,
    expect.objectContaining({ kind: 'list_guilds' }),
    undefined
  );
});

it('returns a saved confirmation before any mutation', async () => {
  const { client, enforcement, intents } = await fixture();
  const c = await client();
  const result = await c.callTool({ name: 'drasil_update_setup', arguments: args });
  expect(result.structuredContent).toMatchObject({ state: 'confirmation_required' });
  expect(enforcement).not.toHaveBeenCalled();
  expect(intents.size).toBe(1);
  const id = data(result).confirmationId;
  const done = await c.callTool({ name: 'confirm_action', arguments: { confirmationId: id } });
  expect(done.structuredContent).toMatchObject({ state: 'completed' });
  expect(enforcement).toHaveBeenCalledTimes(1);
  await c.callTool({ name: 'confirm_action', arguments: { confirmationId: id } });
  expect(enforcement).toHaveBeenCalledTimes(1);
  const status = await c.callTool({
    name: 'get_action_status',
    arguments: { executionId: data(done).executionId },
  });
  expect(status.structuredContent).toMatchObject({ state: 'completed' });
});

it.each(['accept', 'decline', 'cancel'] as const)(
  'uses native saved form %s and invalidates refused attempts',
  async (action) => {
    const h = await fixture();
    const c = await h.client(
      { ...modern, capabilities: { elicitation: { form: {} } } },
      { action, ...(action === 'accept' ? { content: { confirm: true } } : {}) }
    );
    const result = await c.callTool({ name: 'drasil_update_setup', arguments: args });
    expect(data(result).state).toBe(action === 'accept' ? 'completed' : 'denied');
    expect(h.enforcement).toHaveBeenCalledTimes(action === 'accept' ? 1 : 0);
    const saved = [...h.intents.values()][0];
    if (action === 'accept')
      expect((await h.store.loadExecution(h.actor, saved.executionId!))?.confirmationMethod).toBe(
        'elicitation'
      );
    if (action !== 'accept') {
      expect(saved.state).toBe('cancelled');
      await c.callTool({
        name: 'confirm_action',
        arguments: { confirmationId: saved.confirmationId },
      });
      expect(h.enforcement).not.toHaveBeenCalled();
    }
  }
);

it.each([false, 'true', undefined])(
  'does not accept a non-true or malformed response %s',
  async (confirm) => {
    const h = await fixture(),
      c = await h.client(
        { ...modern, capabilities: { elicitation: { form: {} } } },
        { action: 'accept', content: confirm === undefined ? {} : { confirm } }
      );
    expect(data(await c.callTool({ name: 'drasil_update_setup', arguments: args })).state).toBe(
      'denied'
    );
    expect(h.enforcement).not.toHaveBeenCalled();
  }
);

it.each(['2025-11-25', '2025-06-18', '2025-03-26'])(
  'uses stateless two-step compatibility for %s despite advertised elicitation',
  async (version) => {
    const h = await fixture(),
      c = await h.client({
        supportedProtocolVersions: [version],
        capabilities: { elicitation: { form: {} } },
      });
    expect(data(await c.callTool({ name: 'drasil_update_setup', arguments: args })).state).toBe(
      'confirmation_required'
    );
    expect(h.enforcement).not.toHaveBeenCalled();
    for (const method of ['GET', 'DELETE'])
      expect(
        (
          await h.handler(
            new Request('https://127.0.0.1/api/mcp', {
              method,
              headers: { host: '127.0.0.1', authorization: 'Bearer actor' },
            })
          )
        ).status
      ).toBe(405);
  }
);

it('rejects cookies, missing/invalid bearer, foreign Host/Origin and insufficient tool scopes', async () => {
  const h = await fixture();
  for (const headers of [
    { cookie: 'session=website' },
    { authorization: 'Bearer invalid' },
    {},
  ] as Record<string, string>[]) {
    const r = await h.handler(
      new Request('https://127.0.0.1/api/mcp', {
        method: 'POST',
        headers: { host: '127.0.0.1', ...headers },
      })
    );
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain(
      'https://127.0.0.1/.well-known/oauth-protected-resource/api/mcp'
    );
  }
  for (const headers of [
    { host: 'evil.test' },
    { origin: 'https://evil.test' },
    { origin: 'null' },
  ] as Record<string, string>[])
    expect(
      (
        await h.handler(
          new Request('https://127.0.0.1/api/mcp', {
            headers: { host: '127.0.0.1', authorization: 'Bearer actor', ...headers },
          })
        )
      ).status
    ).toBe(403);
  const c = await h.client(modern, undefined, 'read');
  await expect(c.callTool({ name: 'drasil_update_setup', arguments: args })).rejects.toThrow(
    /403|scope/
  );
  expect(h.intents.size).toBe(0);
});
