import type { VerificationThreadAnalysisResult } from './GPTService';
import type { JevProfileAnalysis } from './JevService';
import { DetectionEvent, DetectionType } from '../repositories/types';

interface ThreadAnalysisMetadata {
  analyzedMessageIds: string[];
  latestAnalysis?: Omit<
    VerificationThreadAnalysisResult,
    'model' | 'promptVersion' | 'tokenUsage'
  > & { analyzedMessageCount: number };
}

export function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

function signalList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function currentVerdict(value: unknown): VerificationThreadAnalysisResult['result'] | undefined {
  return value === 'likely_legitimate' || value === 'needs_review' || value === 'likely_suspicious'
    ? value
    : undefined;
}

function savedVerdict(rawResult: unknown): VerificationThreadAnalysisResult['result'] | undefined {
  if (rawResult === 'OK') return 'likely_legitimate';
  if (rawResult === 'SUSPICIOUS') return 'likely_suspicious';
  return currentVerdict(rawResult);
}

function savedRecommendation(
  value: unknown
): VerificationThreadAnalysisResult['recommendedAction'] {
  return value === 'none' ||
    value === 'ask_followup' ||
    value === 'manual_review' ||
    value === 'restrict'
    ? value
    : 'manual_review';
}

function latestReview(
  latestAnalysis: Record<string, unknown> | null
): ThreadAnalysisMetadata['latestAnalysis'] {
  const result = savedVerdict(latestAnalysis?.result);
  const reasonCodes = signalList(latestAnalysis?.reasonCodes);
  if (
    !latestAnalysis ||
    !result ||
    typeof latestAnalysis.confidence !== 'number' ||
    typeof latestAnalysis.summary !== 'string' ||
    typeof latestAnalysis.analyzedMessageCount !== 'number'
  )
    return undefined;
  return {
    gptResult: currentVerdict(latestAnalysis.gptResult),
    gptSummary:
      typeof latestAnalysis.gptSummary === 'string' ? latestAnalysis.gptSummary : undefined,
    jevAnalysis: asObject(latestAnalysis.jevAnalysis) as unknown as JevProfileAnalysis | undefined,
    result,
    confidence: latestAnalysis.confidence,
    summary: latestAnalysis.summary,
    reasonCodes,
    legitimacySignals: signalList(latestAnalysis.legitimacySignals),
    suspicionSignals: signalList(latestAnalysis.suspicionSignals),
    recommendedNextQuestion:
      typeof latestAnalysis.recommendedNextQuestion === 'string'
        ? latestAnalysis.recommendedNextQuestion
        : undefined,
    recommendedAction: savedRecommendation(latestAnalysis.recommendedAction),
    isFallback:
      latestAnalysis.isFallback === true ||
      (latestAnalysis.isFallback !== false && reasonCodes.includes('ai_analysis_unavailable')),
    analyzedMessageCount: latestAnalysis.analyzedMessageCount,
  };
}

export function getThreadAnalysisMetadata(metadata: unknown): ThreadAnalysisMetadata {
  const root = asObject(metadata);
  const threadAnalysis = asObject(root?.thread_analysis);
  return {
    analyzedMessageIds: signalList(threadAnalysis?.analyzedMessageIds),
    latestAnalysis: latestReview(asObject(threadAnalysis?.latestAnalysis)),
  };
}

export function storedFlaggedMessage(detectionEvent: DetectionEvent | null): string | undefined {
  const metadata = asObject(detectionEvent?.metadata);
  const storedContent = metadata?.content;
  const isReportedMessage =
    detectionEvent?.detection_type === DetectionType.USER_REPORT &&
    (metadata?.type === 'message_report' || metadata?.type === 'external_message_report');
  return (detectionEvent?.detection_type === DetectionType.SUSPICIOUS_CONTENT ||
    isReportedMessage) &&
    typeof storedContent === 'string'
    ? JSON.stringify({ role: 'member', content: storedContent, attachments: [] })
    : undefined;
}

export function combineThreadAnalysis(
  gptAnalysis: VerificationThreadAnalysisResult,
  jevAnalysis?: JevProfileAnalysis
): VerificationThreadAnalysisResult {
  if (!jevAnalysis) return gptAnalysis;
  const jevFlagged = jevAnalysis.result === 'SUSPICIOUS';
  return {
    ...gptAnalysis,
    gptResult: gptAnalysis.isFallback ? undefined : gptAnalysis.result,
    gptSummary: gptAnalysis.isFallback ? undefined : gptAnalysis.summary,
    jevAnalysis,
    result: jevFlagged ? 'likely_suspicious' : gptAnalysis.result,
    confidence: jevFlagged
      ? Math.max(
          gptAnalysis.result === 'likely_suspicious' ? gptAnalysis.confidence : 0,
          jevAnalysis.suspiciousProbability ?? 0
        )
      : gptAnalysis.confidence,
    reasonCodes: jevFlagged
      ? [
          ...new Set([
            ...(gptAnalysis.isFallback ? [] : gptAnalysis.reasonCodes),
            ...jevAnalysis.reasonCodes,
          ]),
        ]
      : gptAnalysis.reasonCodes,
    recommendedAction: jevFlagged ? 'restrict' : gptAnalysis.recommendedAction,
    summary:
      jevFlagged && gptAnalysis.result !== 'likely_suspicious'
        ? 'Verification replies need moderator review.'
        : gptAnalysis.summary,
    isFallback: gptAnalysis.isFallback && jevAnalysis.result === 'UNAVAILABLE',
  };
}
