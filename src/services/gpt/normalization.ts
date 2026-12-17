import { clampConfidence } from '../../utils/confidence';
import type { GPTPrimarySignal } from './contracts';
import { sanitizeModelSummary, DISCORD_MESSAGE_LINK_PATTERN } from './sanitization';

const ALLOWED_GPT_REASON_CODES = [
  'insufficient_signal',
  'suspicious_keyword',
  'scam_link',
  'call_to_action',
  'impersonation',
  'mass_mention',
  'dm_request',
  'giveaway',
  'claim_flow',
  'new_account',
  'recent_join',
  'trusted_member_context',
  'normal_context',
  'repeated_suspicious_behavior',
  'scam_offer',
  'weak_signal',
  'unusual_username',
  'server_context_match',
  'evasive_reply',
  'reply_review_needed',
  'harassment',
  'image_evidence',
] as const;

const ALLOWED_GPT_REASON_CODE_SET: ReadonlySet<string> = new Set(ALLOWED_GPT_REASON_CODES);

export const ALLOWED_GPT_REASON_CODE_LIST = ALLOWED_GPT_REASON_CODES.join(', ');

export const GPT_PRIMARY_SIGNALS = [
  'message_content',
  'account_age',
  'join_age',
  'username',
  'nickname',
  'server_context',
  'mixed',
  'none',
] as const;

const PROFILE_SUMMARY_MAX_LENGTH = 160;

export const VERIFICATION_THREAD_SUMMARY_MAX_LENGTH = 160;

export const REPORT_SUMMARY_MAX_LENGTH = 160;

export const MODEL_DETAIL_MAX_LENGTH = 100;

const MODEL_DETAIL_EXCEEDED_LIMIT_MESSAGE = 'Detail exceeded display limit; review source context.';

export function normalizeConfidence(value: unknown, result: 'OK' | 'SUSPICIOUS'): number {
  return clampConfidence(value, result === 'SUSPICIOUS' ? 0.8 : 0.2);
}

export function normalizePrimarySignal(value: unknown): GPTPrimarySignal {
  const allowedSignals: readonly GPTPrimarySignal[] = GPT_PRIMARY_SIGNALS;
  return typeof value === 'string' && allowedSignals.includes(value as GPTPrimarySignal)
    ? (value as GPTPrimarySignal)
    : 'none';
}

export function normalizeReasonCodes(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) =>
      item
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, '_')
        .replace(/^_+|_+$/g, '')
    )
    .filter((item) => ALLOWED_GPT_REASON_CODE_SET.has(item))
    .slice(0, 6);
}

function normalizeEntries(
  value: unknown,
  maxItems: number,
  format: (item: string) => string | null
): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      continue;
    }

    const displayed = format(item);
    if (displayed === null) continue;
    const key = displayed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    normalized.push(displayed);
    if (normalized.length >= maxItems) {
      break;
    }
  }

  return normalized;
}

export function normalizeStringArray(
  value: unknown,
  maxItems: number,
  maxLength: number
): string[] {
  return normalizeEntries(value, maxItems, (item) => {
    const sanitized = sanitizeModelSummary(item);
    if (!sanitized) return null;
    return sanitized.length <= maxLength ? sanitized : MODEL_DETAIL_EXCEEDED_LIMIT_MESSAGE;
  });
}

export function normalizeRawStringArray(
  value: unknown,
  maxItems: number,
  maxLength: number
): string[] {
  return normalizeEntries(value, maxItems, (item) => {
    const trimmed = item.replace(/\s+/g, ' ').trim();
    return trimmed ? truncate(trimmed, maxLength) : null;
  });
}

export function normalizeDiscordIds(value: unknown, maxItems: number): string[] {
  return normalizeRawStringArray(value, maxItems, 20).filter((item) => /^\d{17,20}$/.test(item));
}

export function normalizeDiscordMessageLinks(value: unknown, maxItems: number): string[] {
  return normalizeRawStringArray(value, maxItems, 240).filter((item) =>
    DISCORD_MESSAGE_LINK_PATTERN.test(item)
  );
}

export function normalizeSummary(
  value: unknown,
  result: 'OK' | 'SUSPICIOUS',
  primarySignal: GPTPrimarySignal
): string {
  const fallback =
    result === 'SUSPICIOUS'
      ? `${formatSignalLabel(primarySignal)} looked suspicious in risk analysis.`
      : 'Risk analysis did not find enough suspicious signal.';
  if (typeof value !== 'string' || !value.trim()) {
    return fallback;
  }

  return normalizeModelSummary(value, PROFILE_SUMMARY_MAX_LENGTH, fallback);
}

export function formatSignalLabel(primarySignal: GPTPrimarySignal): string {
  switch (primarySignal) {
    case 'message_content':
      return 'recent message context';
    case 'account_age':
      return 'account age context';
    case 'join_age':
      return 'server join timing';
    case 'username':
      return 'username context';
    case 'nickname':
      return 'nickname context';
    case 'server_context':
      return 'server context mismatch';
    case 'none':
      return 'insufficient context';
    case 'mixed':
    default:
      return 'user/message context';
  }
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength - 3)}...`;
}

export function normalizeModelSummary(value: string, maxLength: number, fallback: string): string {
  const sanitized = sanitizeModelSummary(value);
  return sanitized.length <= maxLength ? sanitized : fallback;
}

export function normalizeOptionalModelText(value: string, maxLength: number): string | undefined {
  const sanitized = sanitizeModelSummary(value);
  return sanitized.length <= maxLength ? sanitized : undefined;
}
