const PROMPT_ROLE_LABEL_PATTERN = /^\s*(system|assistant|user|developer|tool)\s*:/gim;

const URL_PATTERN = /https?:\/\/\S+|www\.\S+/gi;

const DISCORD_MENTION_PATTERN = /<[@#&!?]*\d{17,20}>/g;

const PLAIN_DISCORD_MENTION_PATTERN = /@(everyone|here)\b/gi;

const DISCORD_SNOWFLAKE_PATTERN = /\b\d{17,20}\b/g;

export const DISCORD_MESSAGE_LINK_PATTERN =
  /^https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/channels\/(?:\d{17,20}|@me)\/\d{17,20}\/\d{17,20}(?:[/?#].*)?$/i;

const QUOTED_TEXT_PATTERN = /"[^"\n]+"|'[^'\n]+'/g;

export function sanitizeContextValue(value: string, maxLength: number): string {
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  const sanitized = normalized.replace(
    PROMPT_ROLE_LABEL_PATTERN,
    (_, role: string) => `[${role.toLowerCase()} label removed]:`
  );

  if (sanitized.length <= maxLength) {
    return sanitized;
  }

  const overflow = sanitized.length - maxLength;
  return `${sanitized.slice(0, maxLength)}\n[truncated ${overflow} characters]`;
}

export function sanitizeModelSummary(value: string): string {
  const sanitized = value
    .replace(/`[^`]*`/g, '[content removed]')
    .replace(QUOTED_TEXT_PATTERN, '[content removed]')
    .replace(/`+/g, '')
    .replace(URL_PATTERN, '[link removed]')
    .replace(DISCORD_MENTION_PATTERN, '[mention removed]')
    .replace(PLAIN_DISCORD_MENTION_PATTERN, '[mention removed]')
    .replace(DISCORD_SNOWFLAKE_PATTERN, '[id removed]')
    .replace(/\s+/g, ' ')
    .trim();

  return sanitized || 'Analysis did not provide a usable summary.';
}
