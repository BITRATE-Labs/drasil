import { withObservation, recordObservation } from '../../observability/langfuse';
import { getGptModerationModel } from './models';

export function observeAnalysis<T extends { isFallback: boolean }>(
  name: string,
  promptVersion: string,
  analyze: () => Promise<T>,
  metadata?: () => Record<string, string | undefined>
): Promise<T> {
  return withObservation(
    name,
    'generation',
    async () => {
      const result = await analyze();
      recordObservation('generation', {
        metadata: { is_fallback: result.isFallback, parsed_result: result },
        ...(result.isFallback
          ? { level: 'WARNING' as const, statusMessage: 'analysis_fallback' }
          : {}),
      });
      return result;
    },
    {
      model: getGptModerationModel(),
      metadata: {
        provider: 'openai',
        requested_model: getGptModerationModel(),
        prompt_version: promptVersion,
        request_sent: false,
        ...metadata?.(),
      },
    }
  );
}
