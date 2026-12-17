import { trace } from '@opentelemetry/api';
import type { GPTTokenUsage, GPTProfileAnalysis } from './contracts';

export const DEFAULT_GPT_MODERATION_MODEL = 'gpt-5.4-mini';

export const GPT_PROFILE_MODEL = DEFAULT_GPT_MODERATION_MODEL;

export const GPT_PROFILE_PROMPT_VERSION = 'profile-context-v3';

export const GPT_VERIFICATION_THREAD_PROMPT_VERSION = 'verification-thread-legitimacy-v2';

export const GPT_REPORT_TRIAGE_PROMPT_VERSION = 'report-triage-v1';

export const GPT_REPORT_INTAKE_EXTRACTION_PROMPT_VERSION = 'report-intake-extraction-v1';

export const GPT_PROFILE_IMAGE_PROMPT_VERSION = 'profile-image-description-v2';

export const OPENAI_MODERATION_MODEL_ENV = 'OPENAI_MODERATION_MODEL';

export function getGptModerationModel(defaultModel = DEFAULT_GPT_MODERATION_MODEL): string {
  return process.env[OPENAI_MODERATION_MODEL_ENV]?.trim() || defaultModel;
}

export function isDebugGptEnabled(): boolean {
  const debugGptEnv = process.env.DEBUG_GPT;
  return (
    debugGptEnv === '1' || (typeof debugGptEnv === 'string' && debugGptEnv.toLowerCase() === 'true')
  );
}

export function getReasoningOptions(model: string): { reasoning?: { effort: 'low' } } {
  return model.startsWith('gpt-5') || model === 'gpt-6.1-terra' || model === 'gpt-6-luna'
    ? { reasoning: { effort: 'low' } }
    : {};
}

export function getTemperatureOptions(
  model: string,
  temperature: number
): { temperature?: number } {
  return getReasoningOptions(model).reasoning ? {} : { temperature };
}

export function extractTokenUsage(usage: unknown): GPTTokenUsage | undefined {
  if (!usage || typeof usage !== 'object') {
    return undefined;
  }

  const typedUsage = usage as {
    prompt_tokens?: number;
    completion_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };

  return {
    promptTokens: typedUsage.prompt_tokens ?? typedUsage.input_tokens,
    completionTokens: typedUsage.completion_tokens ?? typedUsage.output_tokens,
    totalTokens: typedUsage.total_tokens,
  };
}

export function getTraceContext(
  span: ReturnType<typeof trace.getActiveSpan> | undefined
): Pick<GPTProfileAnalysis, 'traceId' | 'spanId'> {
  const spanContext = span?.spanContext();
  return {
    ...(spanContext?.traceId ? { traceId: spanContext.traceId } : {}),
    ...(spanContext?.spanId ? { spanId: spanContext.spanId } : {}),
  };
}
