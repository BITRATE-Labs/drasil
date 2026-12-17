import { fixture, modern, data, args } from './serverFixture';
import { currentReadRequestContext, type ReadRequestContext } from '../readRequestContext';
import { expect, it, vi } from 'vitest';
import { guildId } from './queryTestFixtures';
import { readReliabilityFixture } from './readReliabilityFixtures';

it('observes rejected wire states before SDK denial without accepting an action', async () => {
  const lines: string[] = [];
  vi.spyOn(console, 'info').mockImplementation((line: string) => lines.push(line));
  const h = await fixture({ freshHandlers: true });
  const c = await h.client({ ...modern, capabilities: { elicitation: { form: {} } } });
  c.setRequestHandler('elicitation/create', async () => {
    const original = [...h.wire].reverse().find((entry) => entry.body.method === 'tools/call')!;
    const required = h.responses
      .map((text) => JSON.parse(text))
      .find((body) => body.result?.inputRequests).result;
    const signatureOffset = required.requestState.lastIndexOf('.') + 1;
    const signature = Buffer.from(required.requestState.slice(signatureOffset), 'base64url');
    const corruptedSignature = Buffer.from(signature);
    corruptedSignature[0] ^= 1;
    const foreign =
      required.requestState.slice(0, signatureOffset) + corruptedSignature.toString('base64url');
    expect(Buffer.from(foreign.slice(signatureOffset), 'base64url')).not.toEqual(signature);
    const scenarios = [
      { state: null, reason: 'malformed', verify: false },
      { state: false, reason: 'malformed', verify: false },
      { state: 42, reason: 'malformed', verify: false },
      { state: [], reason: 'malformed', verify: false },
      { state: { private: 'STATE_SENTINEL' }, reason: 'malformed', verify: false },
      { state: 'STATE_SENTINEL', reason: 'malformed', verify: true },
      { state: foreign, reason: 'mac', verify: true },
      { state: required.requestState, reason: 'bind', verify: true, token: 'other' },
      { state: required.requestState, reason: 'expired', verify: true, expired: true },
      { state: required.requestState, reason: 'unknown', verify: true, cryptoFailure: true },
    ];
    for (const scenario of scenarios) {
      lines.length = 0;
      const body = structuredClone(original.body);
      const params = body.params as Record<string, unknown>;
      params.requestState = scenario.state;
      params.inputResponses = { confirm: { action: 'accept', content: { confirm: true } } };
      const clock = scenario.expired
        ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000)
        : undefined;
      const cryptoFailure = scenario.cryptoFailure
        ? vi.spyOn(crypto.subtle, 'verify').mockRejectedValueOnce(new Error('RAW_ERROR_SENTINEL'))
        : undefined;
      const response = await h.handler(
        new Request('https://127.0.0.1/api/mcp', {
          method: 'POST',
          headers: { ...original.headers, authorization: `Bearer ${scenario.token ?? 'actor'}` },
          body: JSON.stringify(body),
        })
      );
      clock?.mockRestore();
      cryptoFailure?.mockRestore();
      expect(await response.json()).toMatchObject({
        error: {
          code: -32602,
          message: 'Invalid or expired requestState',
          data: { reason: 'invalid_request_state' },
        },
      });
      const events = lines
        .map((line) => JSON.parse(line))
        .filter((event) => event.event === 'mcp_continuation');
      expect(events.map((event) => event.stage)).toEqual(
        scenario.verify ? ['wire', 'verify'] : ['wire']
      );
      expect(events.at(-1)).toMatchObject({ reason: scenario.reason });
      expect(new Set(events.map((event) => event.correlationId)).size).toBe(1);
      expect(JSON.stringify(events)).not.toContain(required.requestState);
      expect(JSON.stringify(events)).not.toContain('STATE_SENTINEL');
      expect(JSON.stringify(events)).not.toContain('RAW_ERROR_SENTINEL');
      expect(h.accepted).not.toHaveBeenCalled();
      expect(h.enforcement).not.toHaveBeenCalled();
      expect([...h.intents.values()][0].state).toBe('pending');
    }
    return { action: 'decline' };
  });
  expect(data(await c.callTool({ name: 'drasil_update_setup', arguments: args })).state).toBe(
    'denied'
  );
  expect(h.accepted).not.toHaveBeenCalled();
});

it('preserves native success and SDK denial when the diagnostic sink throws', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {
    throw new Error('PRIVATE_SINK');
  });
  const h = await fixture({ freshHandlers: true });
  const c = await h.client(
    { ...modern, capabilities: { elicitation: { form: {} } } },
    { action: 'accept', content: { confirm: true } }
  );
  expect(data(await c.callTool({ name: 'drasil_update_setup', arguments: args })).state).toBe(
    'completed'
  );
  expect(h.accepted).toHaveBeenCalledTimes(1);
  const original = [...h.wire].reverse().find((entry) => entry.body.method === 'tools/call')!;
  const body = structuredClone(original.body);
  (body.params as Record<string, unknown>).requestState = 'STATE_SENTINEL';
  const response = await h.handler(
    new Request('https://127.0.0.1/api/mcp', {
      method: 'POST',
      headers: original.headers,
      body: JSON.stringify(body),
    })
  );
  expect(await response.json()).toMatchObject({
    error: { code: -32602, data: { reason: 'invalid_request_state' } },
  });
  expect(h.accepted).toHaveBeenCalledTimes(1);
});

it('reserves native SDK metadata before the last emitted query row and cursor', async () => {
  const rows = Array.from({ length: 9 }, (_, n) => ({
    key: { id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, timestamp: null },
    value: { id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, notes: '' },
  }));
  const h = await fixture({ rows }),
    c = await h.client();
  let lower = 3000,
    upper = 4000;
  while (lower < upper) {
    const length = Math.ceil((lower + upper) / 2);
    for (const row of rows) row.value.notes = 'x'.repeat(length);
    const result = await c.callTool({
      name: 'drasil_list_cases',
      arguments: { guildId, limit: 8 },
    });
    if ((data(result).items as unknown[]).length === 8) lower = length;
    else upper = length - 1;
  }
  for (const row of rows) row.value.notes = 'x'.repeat(lower);
  const result = await c.callTool({ name: 'drasil_list_cases', arguments: { guildId, limit: 8 } });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(65536);
  const page = data(result);
  expect((page.items as unknown[]).length).toBe(8);
  const next = await c.callTool({
    name: 'drasil_list_cases',
    arguments: { guildId, cursor: page.nextCursor, limit: 8 },
  });
  expect(data(next).items).toMatchObject([{ id: rows[8].value.id }]);
});

it.each(['"\\'.repeat(4000), '😀'.repeat(4000)])(
  'bounds the native signed inputRequired result with exact hostile summary',
  async (summary) => {
    const h = await fixture({ summary }),
      c = await h.client(
        { ...modern, capabilities: { elicitation: { form: {} } } },
        { action: 'decline' }
      );
    await c.callTool({ name: 'drasil_update_setup', arguments: args });
    const required = h.responses
      .map((text) => JSON.parse(text))
      .find((body) => body.result?.inputRequests);
    expect(required).toBeTruthy();
    expect(Buffer.byteLength(JSON.stringify(required.result))).toBeLessThanOrEqual(65536);
    expect(required.result.inputRequests.confirm.params.message).toContain(summary);
    expect(JSON.stringify(required.result)).not.toContain('approvedState');
  }
);

it('keeps signed continuation state small when a large canonical input has a small effective diff', async () => {
  const currentKeywords = ['unchanged'.repeat(10000)];
  const h = await fixture({ currentKeywords }),
    c = await h.client(
      { ...modern, capabilities: { elicitation: { form: {} } } },
      { action: 'decline' }
    );
  await c.callTool({
    name: 'drasil_update_setup',
    arguments: { ...args, changes: { heuristicSuspiciousKeywords: currentKeywords } },
  });
  const required = h.responses
    .map((text) => JSON.parse(text))
    .find((body) => body.result?.inputRequests);
  expect(Buffer.byteLength(JSON.stringify(required.result))).toBeLessThan(4096);
  expect(JSON.stringify(required.result)).not.toContain('unchanged');
});

it('keeps concurrent verified principals request-local and denies a receipt after revocation', async () => {
  const h = await fixture();
  const [first, second] = await Promise.all([h.client(), h.client(modern, undefined, 'other')]);
  await Promise.all([
    first.callTool({ name: 'drasil_list_guilds', arguments: {} }),
    second.callTool({ name: 'drasil_list_guilds', arguments: {} }),
  ]);
  expect(h.queries.execute.mock.calls.map((call) => call[0].connectionId).sort()).toEqual([
    'connection',
    'other',
  ]);
  const saved = await first.callTool({ name: 'drasil_update_setup', arguments: args });
  const done = await first.callTool({
    name: 'confirm_action',
    arguments: { confirmationId: data(saved).confirmationId },
  });
  h.grant.revokedAt = new Date();
  const result = await first.callTool({
    name: 'get_action_status',
    arguments: { executionId: data(done).executionId },
  });
  expect(data(result).state).toBe('denied');
});

it('binds the actual HTTP Request.signal to fresh query contexts', async () => {
  const h = await fixture();
  const cancelled = new AbortController();
  const sibling = new AbortController();
  const client = await h.client();
  await client.callTool({ name: 'drasil_list_guilds', arguments: {} });
  const call = h.wire.find((entry) => entry.body.method === 'tools/call')!;
  const requests = [cancelled, sibling].map(
    (controller) =>
      new Request('https://127.0.0.1/api/mcp', {
        method: 'POST',
        signal: controller.signal,
        headers: { ...call.headers, host: '127.0.0.1' },
        body: JSON.stringify(call.body),
      })
  );
  const contexts: ReadRequestContext[] = [];
  h.queries.execute.mockImplementation(async () => {
    contexts.push(currentReadRequestContext()!);
    await Promise.resolve();
    return h.query;
  });
  const responses = await Promise.all(requests.map((request) => h.handler(request)));
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  expect(contexts).toHaveLength(2);
  expect(new Set(contexts.map((context) => context.correlationId)).size).toBe(2);
  expect(contexts.map((context) => context.operation)).toEqual(['list_guilds', 'list_guilds']);
  expect(contexts.map((context) => context.signal)).toEqual(
    requests.map((request) => request.signal)
  );
  cancelled.abort();
  expect(contexts[0].signal!.aborted).toBe(true);
  expect(contexts[1].signal!.aborted).toBe(false);
});

it.each(['recovered', 'exhausted', 'permission_denied'] as const)(
  'preserves public read contracts over SDK HTTP after %s authority',
  async (scenario) => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const controlled = readReliabilityFixture();
    const execute = vi.spyOn(controlled.queries, 'execute');
    const h = await fixture({ readQueries: controlled.queries });
    const c = await h.client();
    const catalog = await c.listTools();
    const read = catalog.tools.find((tool) => tool.name === 'drasil_list_cases')!;
    expect(read.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(Object.keys(read.inputSchema.properties ?? {}).sort()).toEqual([
      'cursor',
      'guildId',
      'limit',
      'status',
      'userId',
    ]);
    expect(read.inputSchema.required).toEqual(['guildId']);
    expect(read.inputSchema.additionalProperties).toBe(false);
    if (scenario === 'permission_denied') controlled.state.staff = false;
    else
      controlled.failures.set('list_cases', {
        path: `/guilds/${guildId}`,
        remaining: scenario === 'recovered' ? 1 : 2,
        delaySeconds: 0.01,
      });
    const result = await c.callTool({ name: 'drasil_list_cases', arguments: { guildId } });
    const text = result.content[0];
    if (text.type !== 'text') throw new Error('Expected public text envelope');
    expect(JSON.parse(text.text)).toEqual(result.structuredContent);
    expect(result.structuredContent).toMatchObject(
      scenario === 'recovered'
        ? { kind: 'allowed', items: [{ id: 'list_cases' }] }
        : { kind: 'denied', reason: scenario === 'exhausted' ? 'unavailable' : 'permission_denied' }
    );
    if (scenario === 'exhausted')
      expect(result.structuredContent).toHaveProperty('retryAfterSeconds', 1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(
      controlled.attempts.filter((attempt) => attempt.path === `/guilds/${guildId}`)
    ).toHaveLength(scenario === 'permission_denied' ? 1 : 2);
    expect(controlled.repository.read).toHaveBeenCalledTimes(scenario === 'recovered' ? 1 : 0);
    expect(h.enforcement).not.toHaveBeenCalled();
    expect(h.accepted).not.toHaveBeenCalled();
    expect(h.intents.size).toBe(0);
    expect((await c.listTools()).tools).toEqual(catalog.tools);
  }
);

it.each(['attempt', 'wait'] as const)(
  'propagates HTTP caller cancellation during recovery %s without replaying its handler',
  async (phase) => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const controlled = readReliabilityFixture();
    const execute = vi.spyOn(controlled.queries, 'execute');
    const h = await fixture({ readQueries: controlled.queries });
    const c = await h.client();
    await c.callTool({ name: 'drasil_list_cases', arguments: { guildId } });
    const call = h.wire.find((entry) => entry.body.method === 'tools/call')!;
    execute.mockClear();
    controlled.attempts.length = 0;
    controlled.repository.read.mockClear();
    if (phase === 'attempt') controlled.stalls.add('list_cases');
    else
      controlled.failures.set('list_cases', {
        path: `/guilds/${guildId}`,
        remaining: 1,
        delaySeconds: 1,
      });
    const controller = new AbortController();
    const response = h.handler(
      new Request('https://127.0.0.1/api/mcp', {
        method: 'POST',
        signal: controller.signal,
        headers: { ...call.headers, host: '127.0.0.1' },
        body: JSON.stringify(call.body),
      })
    );
    await vi.waitFor(() =>
      expect(controlled.attempts.some((attempt) => attempt.path === `/guilds/${guildId}`)).toBe(
        true
      )
    );
    controller.abort();
    // The maintained SDK closes an aborted HTTP request with an empty 499.
    // Await the real query too, proving cancellation reached its attempt/wait.
    expect((await response).status).toBe(499);
    expect(await execute.mock.results[0].value).toMatchObject({
      kind: 'denied',
      reason: 'unavailable',
    });
    if (phase === 'attempt') {
      const attempt = controlled.attempts.find((entry) => entry.path === `/guilds/${guildId}`)!;
      expect(attempt.signal?.aborted).toBe(true);
      expect(attempt.signal?.reason).toBe(controller.signal.reason);
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(
      controlled.attempts.filter((attempt) => attempt.path === `/guilds/${guildId}`)
    ).toHaveLength(1);
    expect(controlled.repository.read).not.toHaveBeenCalled();
    expect(h.enforcement).not.toHaveBeenCalled();
    expect(h.accepted).not.toHaveBeenCalled();
  }
);
