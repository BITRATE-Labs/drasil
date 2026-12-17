import { fixture, modern, args, data } from './serverFixture';
import { expect, it, vi } from 'vitest';
import { guildId } from './queryTestFixtures';

it('rejects a changed principal, tampered state and modified arguments while the native intent is still pending', async () => {
  const h = await fixture(),
    c = await h.client({ ...modern, capabilities: { elicitation: { form: {} } } });
  c.setRequestHandler('elicitation/create', async () => {
    const original = [...h.wire].reverse().find((w) => w.body.method === 'tools/call')!;
    const required = h.responses
      .map((text) => JSON.parse(text))
      .find((body) => body.result?.inputRequests).result;
    expect([...h.intents.values()][0].state).toBe('pending');
    for (const variant of ['other', 'user', 'client', 'grant', 'scopes', 'state', 'args', 'tool']) {
      const body = structuredClone(original.body);
      const params = body.params as Record<string, unknown>;
      params.requestState = required.requestState;
      params.inputResponses = { confirm: { action: 'accept', content: { confirm: true } } };
      if (variant === 'state') params.requestState = String(params.requestState) + 'x';
      if (variant === 'args')
        params.arguments = { ...args, changes: { adminChannelId: '200000000000000002' } };
      if (variant === 'tool') params.name = 'drasil_update_heuristics';
      const response = await h.handler(
        new Request('https://127.0.0.1/api/mcp', {
          method: 'POST',
          headers: {
            ...original.headers,
            'mcp-name': String(params.name),
            authorization: `Bearer ${['other', 'user', 'client', 'grant', 'scopes'].includes(variant) ? variant : 'actor'}`,
          },
          body: JSON.stringify(body),
        })
      );
      const value = await response.json();
      expect(value.error ?? value.result?.isError, variant).toBeTruthy();
      if (['other', 'user', 'client', 'grant', 'scopes', 'state'].includes(variant))
        expect(value.error?.code, variant).toBe(-32602);
      expect(h.enforcement).not.toHaveBeenCalled();
      expect([...h.intents.values()][0].state).toBe('pending');
    }
    return { action: 'accept', content: { confirm: true } };
  });
  expect(data(await c.callTool({ name: 'drasil_update_setup', arguments: args })).state).toBe(
    'completed'
  );
  expect(h.enforcement).toHaveBeenCalledTimes(1);
});

it('rejects editable approval arguments and foreign receipts without leaking thrown details', async () => {
  const h = await fixture(),
    c = await h.client();
  const saved = await c.callTool({ name: 'drasil_update_setup', arguments: args });
  const bad = await c.callTool({
    name: 'confirm_action',
    arguments: { confirmationId: data(saved).confirmationId, actor: 'forged' },
  });
  expect(bad.isError).toBe(true);
  expect(h.enforcement).not.toHaveBeenCalled();
  const done = await c.callTool({
    name: 'confirm_action',
    arguments: { confirmationId: data(saved).confirmationId },
  });
  const other = await h.client(modern, undefined, 'other');
  expect(
    (
      await other.callTool({
        name: 'get_action_status',
        arguments: { executionId: data(done).executionId },
      })
    ).structuredContent
  ).toMatchObject({ state: 'denied' });
  h.queries.execute.mockRejectedValueOnce(new Error('secret database url'));
  const result = await c.callTool({ name: 'drasil_list_guilds', arguments: {} });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('secret database');
});

it.each(['drasil_update_setup', 'drasil_ban_user'])(
  'observes native %s confirmation across fresh HTTP handlers with separate request correlations',
  async (name) => {
    const lines: string[] = [];
    vi.spyOn(console, 'info').mockImplementation((line: string) => lines.push(line));
    const h = await fixture({ freshHandlers: true, summary: 'SUMMARY_SENTINEL' });
    const c = await h.client(
      { ...modern, capabilities: { elicitation: { form: {} } } },
      { action: 'accept', content: { confirm: true } },
      name === 'drasil_update_setup' ? 'configure' : 'moderate'
    );
    const result = await c.callTool({
      name,
      arguments:
        name === 'drasil_update_setup'
          ? args
          : {
              guildId,
              idempotencyKey: 'queued',
              targetUserId: '200000000000000002',
              reason: 'COMMAND_SENTINEL',
            },
    });
    expect(data(result).state).toBe(name === 'drasil_update_setup' ? 'completed' : 'queued');
    expect(h.accepted).toHaveBeenCalledTimes(1);
    const events = lines
      .map((line) => JSON.parse(line))
      .filter((event) => event.event === 'mcp_continuation');
    expect(events.map((event) => [event.stage, event.outcome, event.reason])).toEqual([
      ['mint', 'success', 'none'],
      ['wire', 'present', 'none'],
      ['verify', 'success', 'none'],
    ]);
    expect(events[0].correlationId).not.toBe(events[1].correlationId);
    expect(events[1].correlationId).toBe(events[2].correlationId);
    expect(events.every((event) => event.protocol === '2026-07-28')).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/SUMMARY_SENTINEL|COMMAND_SENTINEL/);
    expect(JSON.stringify(events)).not.toContain(guildId);
    expect(JSON.stringify(events)).not.toContain(h.actor.userId);
  }
);

it('confirms with the saved workflow scope without requiring an unrelated read scope', async () => {
  const h = await fixture(),
    c = await h.client(modern, undefined, 'configure');
  const saved = await c.callTool({ name: 'drasil_update_setup', arguments: args });
  expect(data(saved).state).toBe('confirmation_required');
  const confirmed = await c.callTool({
    name: 'confirm_action',
    arguments: { confirmationId: data(saved).confirmationId },
  });
  expect(data(confirmed).state).toBe('completed');
  expect(h.enforcement).toHaveBeenCalledTimes(1);
});

it.each(['before_write', 'after_write'] as const)(
  'preserves the owned receipt when completion persistence fails %s after a direct effect',
  async (completionFailure) => {
    const h = await fixture({ completionFailure }),
      c = await h.client();
    const saved = await c.callTool({ name: 'drasil_update_setup', arguments: args });
    const confirmationId = data(saved).confirmationId;
    const result = await c.callTool({ name: 'confirm_action', arguments: { confirmationId } });
    const execution = [...h.executions.values()][0];
    const binding = { executionId: execution.executionId, operation: 'update_setup', guildId };
    expect(data(result)).toMatchObject({
      ...binding,
      state: 'uncertain',
      code: 'completion_recording_failed',
    });
    expect(JSON.stringify(result)).not.toContain('private');
    const expected = {
      ...binding,
      state: completionFailure === 'after_write' ? 'completed' : 'uncertain',
    };
    expect(
      data(
        await c.callTool({
          name: 'get_action_status',
          arguments: { executionId: execution.executionId },
        })
      )
    ).toMatchObject(expected);
    const other = await h.client(modern, undefined, 'other');
    expect(
      data(
        await other.callTool({
          name: 'get_action_status',
          arguments: { executionId: execution.executionId },
        })
      )
    ).toMatchObject({ state: 'denied', code: 'not_found' });
    expect(
      data(await c.callTool({ name: 'confirm_action', arguments: { confirmationId } }))
    ).toMatchObject(expected);
    expect(data(await c.callTool({ name: 'drasil_update_setup', arguments: args }))).toMatchObject(
      expected
    );
    expect(h.enforcement).toHaveBeenCalledTimes(1);
    expect(h.accepted).toHaveBeenCalledTimes(1);
  }
);

it.each(
  [
    {
      token: 'moderate',
      name: 'drasil_ban_user',
      input: { targetUserId: '200000000000000002', reason: 'Approved reason' },
    },
    {
      token: 'configure',
      name: 'drasil_update_heuristics',
      input: { changes: { messageThreshold: 10 } },
    },
  ].flatMap((scenario) => [true, false].map((native) => ({ ...scenario, native })))
)(
  'preserves $token-only queued acceptance over HTTP (native: $native)',
  async ({ token, name, input, native }) => {
    const h = await fixture();
    const c = await h.client(
      native
        ? { ...modern, capabilities: { elicitation: { form: {} } } }
        : { supportedProtocolVersions: ['2025-11-25'] },
      native ? { action: 'accept', content: { confirm: true } } : undefined,
      token
    );
    const invocation = { name, arguments: { guildId, idempotencyKey: 'queued', ...input } };
    const first = await c.callTool(invocation);
    if (!native) expect(data(first).state).toBe('confirmation_required');
    const confirmationId = [...h.intents.values()][0].confirmationId;
    const receipt = native
      ? first
      : await c.callTool({ name: 'confirm_action', arguments: { confirmationId } });
    const execution = [...h.executions.values()][0];
    const expected = {
      state: 'queued',
      executionId: execution.executionId,
      requestId: execution.queueRequestId,
      operation: name.slice('drasil_'.length),
      guildId,
    };
    expect(data(receipt)).toMatchObject(expected);
    if ('targetUserId' in input) expect(data(receipt).targetUserId).toBe(input.targetUserId);
    expect(
      data(await c.callTool({ name: 'confirm_action', arguments: { confirmationId } }))
    ).toMatchObject(expected);
    expect(data(await c.callTool(invocation))).toMatchObject(expected);
    expect(h.accepted).toHaveBeenCalledTimes(1);
    expect(h.enforcement).not.toHaveBeenCalled();
    await expect(
      c.callTool({
        name: 'get_action_status',
        arguments: { executionId: execution.executionId },
      })
    ).rejects.toThrow('Insufficient scope: required "drasil:read"');
    expect(
      await h.service.status(
        { ...h.actor, scopes: [token === 'moderate' ? 'drasil:moderate' : 'drasil:configure'] },
        execution.executionId
      )
    ).toEqual({ state: 'denied', code: 'scope_denied' });
  }
);

it('preserves a moderate-only queued receipt without confirmation', async () => {
  const h = await fixture(),
    c = await h.client(modern, undefined, 'moderate');
  const invocation = {
    name: 'drasil_refresh_case_notification',
    arguments: {
      guildId,
      idempotencyKey: 'refresh',
      targetUserId: '200000000000000002',
      caseId: 'case',
    },
  };
  const result = await c.callTool(invocation);
  const execution = [...h.executions.values()][0];
  const expected = {
    state: 'queued',
    executionId: execution.executionId,
    requestId: execution.queueRequestId,
    operation: 'refresh_case_notification',
    guildId,
    targetUserId: invocation.arguments.targetUserId,
  };
  expect(execution.confirmationMethod).toBe('not_required');
  expect(data(result)).toMatchObject(expected);
  expect(data(await c.callTool(invocation))).toMatchObject(expected);
  expect(h.accepted).toHaveBeenCalledTimes(1);
  expect(h.enforcement).not.toHaveBeenCalled();
});

it('uses form capabilities from each request and falls back for URL-only elicitation', async () => {
  const h = await fixture();
  const form = await h.client(
    { ...modern, capabilities: { elicitation: {} } },
    { action: 'decline' }
  );
  expect(data(await form.callTool({ name: 'drasil_update_setup', arguments: args })).state).toBe(
    'denied'
  );
  const without = await h.client(modern);
  expect(
    data(
      await without.callTool({
        name: 'drasil_update_setup',
        arguments: { ...args, idempotencyKey: 'two' },
      })
    ).state
  ).toBe('confirmation_required');
  const url = await h.client({ ...modern, capabilities: { elicitation: { url: {} } } });
  expect(
    data(
      await url.callTool({
        name: 'drasil_update_setup',
        arguments: { ...args, idempotencyKey: 'three' },
      })
    ).state
  ).toBe('confirmation_required');
  expect(h.enforcement).not.toHaveBeenCalled();
});
