import { metadataToRecord } from '../../utils/metadataRecord';
import { DetectionResult } from '../DetectionOrchestrator';
import type { ReportAIAnalysis } from '../GPTService';
import { DetectionEvent, VerificationEvent } from '../../repositories/types';
import { formatCompactEmbedFieldValue, formatConfidencePhrase } from './fields';
import type { ThreadAnalysisMetadata } from './contracts';

type ThreadAnalysis = NonNullable<ThreadAnalysisMetadata['latestAnalysis']>;

function jevLabel(result: string): string {
  if (result === 'SUSPICIOUS') return 'flagged';
  if (result === 'UNAVAILABLE') return 'unavailable';
  return 'did not flag';
}

function comparisonLabel(
  gptResult: string | undefined,
  flagged: string,
  clear: string,
  jevResult: string
): string {
  const label =
    gptResult === flagged
      ? 'flagged'
      : gptResult === clear
        ? 'did not flag'
        : gptResult === 'needs_review'
          ? 'needs review'
          : 'unavailable';
  return 'Two checks: GPT ' + label + '; Jev ' + jevLabel(jevResult) + '.';
}

export function formatThreadAnalysisFieldValue(analysis: ThreadAnalysis): string {
  if (analysis.isFallback) {
    return formatCompactEmbedFieldValue(['**Unavailable**', analysis.summary]);
  }

  const responseLabel = `${analysis.analyzedMessageCount} ${
    analysis.analyzedMessageCount === 1 ? 'response' : 'responses'
  } reviewed`;

  return formatCompactEmbedFieldValue(
    [
      `**${formatThreadAnalysisResult(analysis.result)}** (${formatConfidencePhrase(analysis.confidence)}, ${responseLabel})`,
      analysis.jevAnalysis
        ? comparisonLabel(
            analysis.gptResult,
            'likely_suspicious',
            'likely_legitimate',
            analysis.jevAnalysis.result
          )
        : `**AI Assessment:** ${formatAiAuthoredInlineCode(analysis.summary)}`,
    ],
    [
      analysis.recommendedAction
        ? `**Suggested action:** ${formatThreadAnalysisAction(analysis.recommendedAction)}`
        : null,
      analysis.jevAnalysis && analysis.gptSummary
        ? `**GPT assessment:** ${formatAiAuthoredInlineCode(analysis.gptSummary)}`
        : null,
      analysis.jevAnalysis?.reasonCodes.length
        ? `Jev reason: ${analysis.jevAnalysis.reasonCodes.join(', ')}`
        : null,
    ]
  );
}

function formatAiAuthoredInlineCode(value: string): string {
  return `\`${value.replace(/`/g, "'")}\``;
}

function formatThreadAnalysisResult(
  result: 'likely_legitimate' | 'needs_review' | 'likely_suspicious'
): string {
  switch (result) {
    case 'likely_legitimate':
      return 'Likely legitimate';
    case 'needs_review':
      return 'Needs review';
    case 'likely_suspicious':
      return 'Likely suspicious';
  }
}

function formatThreadAnalysisAction(
  action: 'none' | 'ask_followup' | 'manual_review' | 'restrict'
): string {
  switch (action) {
    case 'none':
      return 'No action';
    case 'ask_followup':
      return 'Ask a follow-up';
    case 'manual_review':
      return 'Manual review';
    case 'restrict':
      return 'Restrict pending review';
  }
}

export function findReportAiAnalysis(
  detectionEvents: DetectionEvent[],
  detectionEventId?: string
): ReportAIAnalysis | null {
  const candidates = detectionEventId
    ? detectionEvents.filter((event) => event.id === detectionEventId)
    : detectionEvents;

  for (const event of candidates) {
    const metadata = metadataToRecord(event.metadata);
    const reportAi = metadata.report_ai;
    if (reportAi && typeof reportAi === 'object' && !Array.isArray(reportAi)) {
      return reportAi as ReportAIAnalysis;
    }
  }

  return null;
}

export function formatReportAiFieldValue(analysis: ReportAIAnalysis | null): string | null {
  if (!analysis) {
    return null;
  }

  if (analysis.isFallback) {
    return formatCompactEmbedFieldValue(['**Unavailable**', analysis.summary]);
  }

  return formatCompactEmbedFieldValue(
    [
      `**${formatReportAnalysisResult(analysis.result)}** (${formatConfidencePhrase(analysis.confidence)}${
        analysis.analyzedImageCount > 0
          ? `, ${analysis.analyzedImageCount} ${analysis.analyzedImageCount === 1 ? 'image' : 'images'} analyzed`
          : ''
      })`,
      analysis.jevAnalysis
        ? comparisonLabel(
            analysis.gptResult,
            'likely_abusive',
            'low_risk',
            analysis.jevAnalysis.result
          )
        : `**Assessment:** ${formatAiAuthoredInlineCode(analysis.summary)}`,
    ],
    [
      `**Suggested action:** ${formatReportAnalysisAction(analysis.recommendedAction)}`,
      analysis.jevAnalysis && analysis.gptSummary
        ? `**GPT assessment:** ${formatAiAuthoredInlineCode(analysis.gptSummary)}`
        : null,
      analysis.jevAnalysis?.reasonCodes.length
        ? `Jev reason: ${analysis.jevAnalysis.reasonCodes.join(', ')}`
        : null,
    ]
  );
}

function formatReportAnalysisResult(result: ReportAIAnalysis['result']): string {
  switch (result) {
    case 'low_risk':
      return 'Low risk';
    case 'needs_review':
      return 'Needs review';
    case 'likely_abusive':
      return 'Likely abusive';
  }
}

function formatReportAnalysisAction(action: ReportAIAnalysis['recommendedAction']): string {
  switch (action) {
    case 'none':
      return 'No action';
    case 'monitor':
      return 'Monitor';
    case 'open_case':
      return 'Open a case';
    case 'manual_review':
      return 'Manual review';
  }
}

function diagnosticComparison(
  analysis: DetectionResult['gptAnalysis'],
  jev: NonNullable<DetectionResult['jevAnalysis']>
): string {
  const gptResult =
    !analysis || analysis.isFallback
      ? 'unavailable'
      : analysis.result === 'SUSPICIOUS'
        ? 'flagged'
        : 'did not flag';
  const jevResult = jevLabel(jev.result);
  return formatCompactEmbedFieldValue(
    [`Two checks: GPT ${gptResult}; Jev ${jevResult}.`],
    [
      analysis && !analysis.isFallback
        ? `GPT assessment: ${formatAiAuthoredInlineCode(analysis.summary)}`
        : null,
      jev.reasonCodes.length ? `Jev reason: ${jev.reasonCodes.join(', ')}` : null,
    ]
  );
}

export function formatGptDiagnosticFieldValue(detectionResult: DetectionResult): string | null {
  const analysis = detectionResult.gptAnalysis;
  const jev = detectionResult.jevAnalysis;
  if (jev) return diagnosticComparison(analysis, jev);
  if (!analysis) {
    return null;
  }

  if (analysis.isFallback) {
    return formatCompactEmbedFieldValue(['**Unavailable**', analysis.summary]);
  }

  return formatCompactEmbedFieldValue([
    `**${analysis.result === 'SUSPICIOUS' ? 'Suspicious' : 'No suspicious signal'}** (${formatConfidencePhrase(analysis.confidence)})`,
    `**AI Assessment:** ${formatAiAuthoredInlineCode(analysis.summary)}`,
  ]);
}

function threadResult(rawResult: unknown): ThreadAnalysis['result'] | null {
  const result =
    rawResult === 'likely_legitimate' ||
    rawResult === 'needs_review' ||
    rawResult === 'likely_suspicious'
      ? rawResult
      : rawResult === 'OK'
        ? 'likely_legitimate'
        : rawResult === 'SUSPICIOUS'
          ? 'likely_suspicious'
          : null;
  return result;
}

function providerMetadata(
  latestAnalysis: Record<string, unknown>
): Pick<ThreadAnalysis, 'gptResult' | 'gptSummary' | 'jevAnalysis'> {
  return {
    gptResult:
      latestAnalysis.gptResult === 'likely_legitimate' ||
      latestAnalysis.gptResult === 'needs_review' ||
      latestAnalysis.gptResult === 'likely_suspicious'
        ? latestAnalysis.gptResult
        : undefined,
    gptSummary:
      typeof latestAnalysis.gptSummary === 'string' ? latestAnalysis.gptSummary : undefined,
    jevAnalysis:
      latestAnalysis.jevAnalysis && typeof latestAnalysis.jevAnalysis === 'object'
        ? (latestAnalysis.jevAnalysis as import('../JevService').JevProfileAnalysis)
        : undefined,
  };
}

function analysisStrings(values: unknown): string[] {
  return Array.isArray(values)
    ? values.filter((value): value is string => typeof value === 'string')
    : [];
}

function suggestedAction(
  latestAnalysis: Record<string, unknown>
): ThreadAnalysis['recommendedAction'] {
  return latestAnalysis.recommendedAction === 'none' ||
    latestAnalysis.recommendedAction === 'ask_followup' ||
    latestAnalysis.recommendedAction === 'manual_review' ||
    latestAnalysis.recommendedAction === 'restrict'
    ? latestAnalysis.recommendedAction
    : 'manual_review';
}

function normalizeThreadAnalysis(
  metadataRecord: ThreadAnalysisMetadata,
  latestAnalysis: Record<string, unknown>
): ThreadAnalysisMetadata {
  const result = threadResult(latestAnalysis.result);
  if (
    !result ||
    typeof latestAnalysis.confidence !== 'number' ||
    typeof latestAnalysis.summary !== 'string' ||
    typeof latestAnalysis.analyzedMessageCount !== 'number'
  ) {
    return metadataRecord;
  }

  const reasonCodes = analysisStrings(latestAnalysis.reasonCodes);
  return {
    ...metadataRecord,
    latestAnalysis: {
      ...providerMetadata(latestAnalysis),
      result,
      confidence: latestAnalysis.confidence,
      summary: latestAnalysis.summary,
      reasonCodes,
      legitimacySignals: analysisStrings(latestAnalysis.legitimacySignals),
      suspicionSignals: analysisStrings(latestAnalysis.suspicionSignals),
      recommendedNextQuestion:
        typeof latestAnalysis.recommendedNextQuestion === 'string'
          ? latestAnalysis.recommendedNextQuestion
          : undefined,
      recommendedAction: suggestedAction(latestAnalysis),
      isFallback:
        latestAnalysis.isFallback === true ||
        (latestAnalysis.isFallback !== false && reasonCodes.includes('ai_analysis_unavailable')),
      analyzedMessageCount: latestAnalysis.analyzedMessageCount,
    },
  };
}

export function getThreadAnalysisMetadata(
  metadata: VerificationEvent['metadata']
): ThreadAnalysisMetadata | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }

  const threadAnalysis = (metadata as { thread_analysis?: unknown }).thread_analysis;
  if (!threadAnalysis || typeof threadAnalysis !== 'object' || Array.isArray(threadAnalysis)) {
    return null;
  }

  const metadataRecord = threadAnalysis as ThreadAnalysisMetadata;
  const latestAnalysis =
    metadataRecord.latestAnalysis &&
    typeof metadataRecord.latestAnalysis === 'object' &&
    !Array.isArray(metadataRecord.latestAnalysis)
      ? (metadataRecord.latestAnalysis as Record<string, unknown>)
      : null;
  if (!latestAnalysis) {
    return metadataRecord;
  }

  return normalizeThreadAnalysis(metadataRecord, latestAnalysis);
}
