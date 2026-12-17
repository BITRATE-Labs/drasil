import OpenAI from 'openai';
import type { ParsedResponse } from 'openai/resources/responses/responses';
import { parseResponse as parseOpenAIResponse } from 'openai/lib/ResponsesParser';
import { z } from 'zod';
import { recordObservation } from '../../observability/langfuse';
import type { GPTDependencies } from './dependencies';

function responseUsage(
  usage: Partial<NonNullable<OpenAI.Responses.Response['usage']>> | null | undefined
): Record<string, number> | undefined {
  const validCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  let usageDetails: Record<string, number> | undefined;
  if (usage && validCount(usage.input_tokens) && validCount(usage.output_tokens)) {
    const cached = usage.input_tokens_details?.cached_tokens;
    const reasoning = usage.output_tokens_details?.reasoning_tokens;
    const cachedCount = validCount(cached) && cached <= usage.input_tokens ? cached : 0;
    const reasoningCount =
      validCount(reasoning) && reasoning <= usage.output_tokens ? reasoning : 0;
    usageDetails = {
      input: usage.input_tokens - cachedCount,
      ...(cachedCount ? { input_cached_tokens: cachedCount } : {}),
      output: usage.output_tokens - reasoningCount,
      ...(reasoningCount ? { output_reasoning_tokens: reasoningCount } : {}),
      total: usage.input_tokens + usage.output_tokens,
    };
  }
  return usageDetails;
}

function recordOutputDiagnostics(response: OpenAI.Responses.Response): void {
  try {
    const outputContent = response.output.flatMap((item) => {
      if (item.type !== 'message') return [];
      if (!Array.isArray(item.content)) throw new Error('Invalid response message content');
      return item.content;
    });
    recordObservation('generation', {
      metadata: {
        output_text_count: outputContent.filter((item) => item.type === 'output_text').length,
        refusal_detected: outputContent.some((item) => item.type === 'refusal'),
      },
    });
  } catch {
    // Preserve core diagnostics and let the SDK parser handle malformed provider output.
  }
}

function recordGenerationFailure(error: unknown, reportedUsage: boolean): void {
  const status =
    error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
      ? error.status
      : undefined;
  const category =
    status !== undefined
      ? 'http_error'
      : error instanceof Error && ['TimeoutError', 'APIConnectionTimeoutError'].includes(error.name)
        ? 'timeout'
        : error instanceof SyntaxError || error instanceof z.ZodError
          ? 'invalid_response'
          : 'network_error';
  recordObservation('generation', {
    level: 'ERROR',
    statusMessage: category,
    metadata: {
      error_category: category,
      request_outcome: category,
      usage_status: reportedUsage ? 'reported' : 'unknown',
      ...(status !== undefined ? { http_status: status } : {}),
    },
  });
}

export async function parseResponse(
  deps: GPTDependencies,
  request: OpenAI.Responses.ResponseCreateParamsNonStreaming,
  options?: { signal: AbortSignal; maxRetries: number }
): Promise<ParsedResponse<unknown>> {
  recordObservation('generation', {
    input: request,
    metadata: { request_sent: true, request_outcome: 'pending', cost_source: 'unknown' },
  });
  let reportedUsage = false;
  try {
    const response = await (options
      ? deps.openai.responses.create(request, options)
      : deps.openai.responses.create(request));
    const usage = response.usage;
    const rawOutput: unknown = response.output;
    const serviceTier = (response as unknown as { service_tier?: string }).service_tier;
    const usageDetails = responseUsage(usage);
    reportedUsage = Boolean(usageDetails);
    recordObservation('generation', {
      model: response.model || request.model,
      output: rawOutput,
      usageDetails,
      metadata: {
        usage_status: usageDetails ? 'reported' : 'unknown',
        ...(serviceTier ? { service_tier: serviceTier } : {}),
        response_status: response.status,
        response_error_code: response.error?.code,
        response_incomplete_reason: response.incomplete_details?.reason,
        response_id: response.id,
        request_id: response._request_id,
        output_item_count: Array.isArray(rawOutput) ? rawOutput.length : undefined,
      },
    });
    recordOutputDiagnostics(response);
    // Use the same SDK parser after preserving the provider's billable response.
    const parsedResponse = parseOpenAIResponse<typeof request, unknown>(response, request);
    recordObservation('generation', {
      metadata: {
        request_outcome: parsedResponse.output_parsed ? 'success' : 'invalid_response',
      },
    });
    return parsedResponse;
  } catch (error) {
    recordGenerationFailure(error, reportedUsage);
    throw error;
  }
}
