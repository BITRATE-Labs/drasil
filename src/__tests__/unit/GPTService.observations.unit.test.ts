import { sourceRef } from '../fixtures/report-intake/source-associated';
import { createTracingRecorder } from '../fakes/recordingTracing';
import OpenAI from 'openai';
import { GPTService, type UserProfileData } from '../../services/GPTService';

function extractSyntheticReport(client: OpenAI) {
  return new GPTService(client).extractReportIdentity({
    sources: [{ ref: sourceRef, content: { kind: 'text', text: 'Synthetic evidence' } }],
    signal: new AbortController().signal,
  });
}

describe('GPT generation observations', () => {
  let recorder: ReturnType<typeof createTracingRecorder>;

  const profile: UserProfileData = {
    username: 'synthetic',
    accountCreatedAt: new Date('2020-01-01'),
    joinedServerAt: new Date('2020-01-01'),
    recentMessages: ['hello'],
  };

  beforeAll(() => {
    recorder = createTracingRecorder();
  });

  afterAll(async () => {
    await recorder.shutdown();
  });

  beforeEach(() => {
    recorder.spans.length = 0;
  });

  const cases: Array<{
    name: string;
    parsed: Record<string, unknown>;
    // eslint-disable-next-line no-unused-vars
    run: (_service: GPTService) => Promise<unknown>;
  }> = [
    {
      name: 'gpt.profile',
      parsed: {
        result: 'OK',
        confidence: 0.8,
        summary: 'Normal context.',
        reason_codes: [],
        primary_signal: 'none',
      },
      run: (s) => s.analyzeProfile(profile),
    },
    {
      name: 'gpt.verification',
      parsed: {
        result: 'likely_legitimate',
        confidence: 0.8,
        summary: 'Relevant answers.',
        reason_codes: [],
        legitimacy_signals: [],
        suspicion_signals: [],
        recommended_next_question: null,
        recommended_action: 'none',
      },
      run: (s) =>
        s.analyzeVerificationThreadResponses({
          serverId: 'server',
          userId: 'member',
          username: 'synthetic',
          messages: ['prompt', 'reply'],
        }),
    },
    {
      name: 'gpt.report-triage',
      parsed: {
        result: 'low_risk',
        confidence: 0.8,
        summary: 'No credible evidence.',
        reason_codes: [],
        evidence_categories: [],
        concerns: [],
        recommended_action: 'none',
      },
      run: (s) =>
        s.analyzeReportEvidence({
          targetUserId: 'member',
          reporterId: 'reporter',
          reportReason: 'synthetic report',
        }),
    },
    {
      name: 'gpt.profile-images',
      parsed: { summary: 'A synthetic drawing.' },
      run: (s) =>
        s.describeProfileImages({
          username: 'synthetic',
          avatarUrl: 'https://example.test/avatar.png',
        }),
    },
    {
      name: 'gpt.report-intake-extraction',
      parsed: {
        visible_names: [],
        visible_usernames: [],
        visible_user_ids: [],
        visible_message_links: [],
        quoted_message_text: [],
        platform_hints: [],
        abuse_signals: [],
        uncertainty: [],
        confidence: 0.5,
      },
      run: (s) =>
        s.extractReportIntakeEvidence({ reporterId: 'reporter', reporterText: 'synthetic report' }),
    },
  ];

  it.each(cases)(
    'captures the actual request, output and exclusive usage for $name',
    async ({ name, parsed, run }) => {
      const output = [
        { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(parsed) }] },
      ];
      const parse = jest.fn().mockResolvedValue({
        model: 'returned-model',
        output,
        output_parsed: parsed,
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 80 },
          output_tokens: 30,
          output_tokens_details: { reasoning_tokens: 10 },
          total_tokens: 130,
        },
      });
      await run(
        new GPTService({
          responses: { create: parse },
          apiKey: 'synthetic-runtime-secret',
        } as unknown as OpenAI)
      );
      const format = parse.mock.calls[0][0].text.format;
      expect(format).toMatchObject({
        type: 'json_schema',
        strict: true,
        schema: { type: 'object', additionalProperties: false },
      });
      expect(format.schema.required).toEqual(Object.keys(parsed));
      expect(format.$parseRaw(JSON.stringify(parsed))).toEqual(parsed);
      expect(() => format.$parseRaw('{}')).toThrow();
      expect(recorder.spans).toHaveLength(1);
      const span = recorder.spans[0];
      expect(span.name).toBe(name);
      expect(JSON.parse(String(span.attributes['langfuse.observation.input']))).toEqual(
        parse.mock.calls[0][0]
      );
      expect(JSON.parse(String(span.attributes['langfuse.observation.output']))).toEqual(output);
      expect(JSON.parse(String(span.attributes['langfuse.observation.usage_details']))).toEqual({
        input: 20,
        input_cached_tokens: 80,
        output: 20,
        output_reasoning_tokens: 10,
        total: 130,
      });
      expect(span.attributes['langfuse.observation.model.name']).toBe('returned-model');
      expect(span.attributes['langfuse.observation.metadata.is_fallback']).toBe('false');
      expect(JSON.stringify(span.attributes)).not.toContain('synthetic-runtime-secret');
    }
  );

  it('marks fallback OK as failed analysis and retains reported usage', async () => {
    const parse = jest.fn().mockResolvedValue({
      output: [],
      model: 'returned-model',
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    });
    const result = await new GPTService({
      responses: { create: parse },
    } as unknown as OpenAI).analyzeProfile(profile);
    expect(result.result).toBe('OK');
    expect(result.isFallback).toBe(true);
    const span = recorder.spans[0];
    expect(span.attributes['langfuse.observation.metadata.is_fallback']).toBe('true');
    expect(span.attributes['langfuse.observation.metadata.request_outcome']).toBe(
      'invalid_response'
    );
    expect(JSON.parse(String(span.attributes['langfuse.observation.usage_details']))).toEqual({
      input: 3,
      output: 2,
      total: 5,
    });
  });

  it.each([
    { status: 'completed', error: null, incomplete_details: null },
    {
      status: 'failed',
      error: { code: 'server_error', message: 'synthetic-private-provider-detail' },
      incomplete_details: null,
    },
    {
      status: 'incomplete',
      error: null,
      incomplete_details: { reason: 'max_output_tokens' },
    },
  ])('retains provider diagnostics for an empty $status response', async (details) => {
    const http = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'resp_synthetic',
          object: 'response',
          ...details,
          model: 'returned-model',
          output: [],
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-request-id': 'req_synthetic' },
        }
      )
    );
    const client = new OpenAI({ apiKey: 'synthetic-runtime-secret', fetch: http });
    const result = await extractSyntheticReport(client);
    expect(result).toMatchObject({ kind: 'failed', reason: 'invalid_output', retryable: false });
    expect(http).toHaveBeenCalledTimes(1);
    const attributes = recorder.spans[0].attributes;
    expect(attributes['langfuse.observation.metadata.response_status']).toBe(details.status);
    expect(attributes['langfuse.observation.metadata.response_id']).toBe('resp_synthetic');
    expect(attributes['langfuse.observation.metadata.request_id']).toBe('req_synthetic');
    expect(attributes['langfuse.observation.metadata.output_item_count']).toBe('0');
    expect(attributes['langfuse.observation.metadata.output_text_count']).toBe('0');
    expect(attributes['langfuse.observation.metadata.refusal_detected']).toBe('false');
    expect(attributes['langfuse.observation.metadata.response_error_code']).toBe(
      details.error?.code
    );
    expect(attributes['langfuse.observation.metadata.response_incomplete_reason']).toBe(
      details.incomplete_details?.reason
    );
    expect(JSON.stringify(attributes)).not.toContain('synthetic-private-provider-detail');
  });

  it.each([
    null,
    [{ type: 'message', content: null }],
    [{ type: 'message', content: 'malformed' }],
  ])('preserves response diagnostics and usage for malformed output %j', async (output) => {
    const http = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'resp_malformed',
          object: 'response',
          status: 'failed',
          model: 'returned-model',
          error: { code: 'server_error', message: 'synthetic-private-provider-detail' },
          output: [],
          usage: { input_tokens: 3, output_tokens: 0, total_tokens: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const client = new OpenAI({ apiKey: 'synthetic-runtime-secret', fetch: http });
    const response = await client.responses.create({ model: 'synthetic', input: 'fixture' });
    Object.assign(response, { output });
    const create = jest.spyOn(client.responses, 'create').mockResolvedValue(response);
    const result = await extractSyntheticReport(client);
    expect(result).toMatchObject({ kind: 'failed', retryable: false });
    expect(http).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    const attributes = recorder.spans[0].attributes;
    expect(attributes['langfuse.observation.metadata.response_status']).toBe('failed');
    expect(attributes['langfuse.observation.metadata.response_error_code']).toBe('server_error');
    expect(attributes['langfuse.observation.metadata.output_item_count']).toBe(
      output === null ? undefined : '1'
    );
    expect(attributes['langfuse.observation.metadata.output_text_count']).toBeUndefined();
    expect(attributes['langfuse.observation.metadata.refusal_detected']).toBeUndefined();
    if (output === null) expect(attributes['langfuse.observation.output']).toBeUndefined();
    else expect(JSON.parse(String(attributes['langfuse.observation.output']))).toEqual(output);
    expect(JSON.parse(String(attributes['langfuse.observation.usage_details']))).toMatchObject({
      input: 3,
      total: 3,
    });
  });

  it('exports safe error metadata without invented usage', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const parse = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('synthetic-runtime-secret'), { status: 429 }));
    await new GPTService({ responses: { create: parse } } as unknown as OpenAI).analyzeProfile(
      profile
    );
    expect(recorder.spans).toHaveLength(1);
    expect(recorder.spans[0].attributes['langfuse.observation.metadata.http_status']).toBe('429');
    expect(recorder.spans[0].attributes['langfuse.observation.usage_details']).toBeUndefined();
    expect(JSON.stringify(recorder.spans[0].attributes)).not.toContain('synthetic-runtime-secret');
  });

  it('identifies refusal output without adding its prose to diagnostic metadata', async () => {
    const http = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'resp_refusal',
          object: 'response',
          status: 'completed',
          model: 'returned-model',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'refusal', refusal: 'synthetic-private-refusal-detail' }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const client = new OpenAI({ apiKey: 'synthetic-runtime-secret', fetch: http });
    const result = await extractSyntheticReport(client);
    expect(result).toMatchObject({ kind: 'failed', retryable: false });
    const attributes = recorder.spans[0].attributes;
    expect(attributes['langfuse.observation.metadata.refusal_detected']).toBe('true');
    expect(attributes['langfuse.observation.metadata.output_item_count']).toBe('1');
    expect(attributes['langfuse.observation.metadata.output_text_count']).toBe('0');
    const metadata = Object.entries(attributes).filter(([key]) =>
      key.startsWith('langfuse.observation.metadata.')
    );
    expect(JSON.stringify(metadata)).not.toContain('synthetic-private-refusal-detail');
  });

  it('omits a generation when no image is available', async () => {
    const parse = jest.fn();
    await new GPTService({
      responses: { create: parse },
    } as unknown as OpenAI).describeProfileImages({
      username: 'synthetic',
    });
    expect(recorder.spans).toHaveLength(0);
    expect(parse).not.toHaveBeenCalled();
  });

  it('retains usage and output when the real SDK structured parser rejects', async () => {
    const output = [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '{invalid-json', annotations: [] }],
      },
    ];
    const http = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'synthetic-response',
          object: 'response',
          status: 'completed',
          error: null,
          incomplete_details: null,
          model: 'returned-model',
          output,
          usage: { input_tokens: 100, output_tokens: 7, total_tokens: 107 },
          service_tier: 'default',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const client = new OpenAI({ apiKey: 'synthetic-runtime-secret', fetch: http });
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = await new GPTService(client).analyzeProfile(profile);
      expect(result.isFallback).toBe(true);
      expect(http).toHaveBeenCalledTimes(1);
      const span = recorder.spans[0];
      expect(JSON.parse(String(span.attributes['langfuse.observation.usage_details']))).toEqual({
        input: 100,
        output: 7,
        total: 107,
      });
      expect(JSON.parse(String(span.attributes['langfuse.observation.output']))).toEqual(output);
      expect(span.attributes['langfuse.observation.metadata.usage_status']).toBe('reported');
      expect(span.attributes['langfuse.observation.metadata.response_status']).toBe('completed');
      expect(span.attributes['langfuse.observation.metadata.output_item_count']).toBe('1');
      expect(span.attributes['langfuse.observation.metadata.output_text_count']).toBe('1');
      expect(span.attributes['langfuse.observation.metadata.request_outcome']).toBe(
        'invalid_response'
      );
      expect(JSON.stringify({ attributes: span.attributes, events: span.events })).not.toContain(
        'synthetic-runtime-secret'
      );
    } finally {
      log.mockRestore();
    }
  });

  it('sanitizes recoverable server context errors in attributes and events', async () => {
    const parse = jest.fn().mockResolvedValue({
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: JSON.stringify(cases[0].parsed), annotations: [] },
          ],
        },
      ],
    });
    const configService = {
      getServerConfig: jest.fn().mockRejectedValue(new Error('synthetic-runtime-secret')),
    } as unknown as ConstructorParameters<typeof GPTService>[1];
    const result = await new GPTService(
      { responses: { create: parse } } as unknown as OpenAI,
      configService
    ).analyzeProfile({ ...profile, serverId: 'synthetic-server' });
    expect(result.isFallback).toBe(false);
    expect(parse).toHaveBeenCalledTimes(1);
    const span = recorder.spans[0];
    expect(JSON.stringify({ attributes: span.attributes, events: span.events })).not.toContain(
      'synthetic-runtime-secret'
    );
    expect(span.attributes['langfuse.observation.metadata.server_context_load_failed']).toBe(
      'true'
    );
  });
});
