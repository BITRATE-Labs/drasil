import { systemActorLabel } from '@drasil/application';
import { EmbedBuilder } from 'discord.js';

export const EMBED_FIELD_VALUE_MAX_LENGTH = 1024;

export const CASE_COLOR_PENDING = 0xff0000;

export const CASE_COLOR_WARNING = 0xffc107;

export const CASE_COLOR_VERIFIED = 0x00ff00;

export const CASE_COLOR_BANNED = 0x000000;

export const CASE_COLOR_CLOSED = 0x808080;

export const THREAD_ANALYSIS_FIELD_NAME = 'Thread Analysis';

export const LATEST_ADMIN_ACTION_FIELD_NAME = 'Latest Admin Action';

export const MODERATION_ACTION_WARNING_FIELD_NAME = 'Moderation Action Warning';

export const RESOLUTION_FIELD_NAME = 'Resolution';

export const ACCOUNT_QUARANTINE_FIELD_NAME = 'Account Quarantine';

export const CAPTCHA_FIELD_NAME = 'Security Check';

export function isUserReportEmbed(embed: EmbedBuilder): boolean {
  return (
    embed.data.fields?.some(
      (field) =>
        field.name === 'Report' ||
        (field.name === 'Trigger' && field.value.startsWith('Flagged via user report:'))
    ) ?? false
  );
}

export function truncateEmbedFieldValue(value: string): string {
  return value.length <= EMBED_FIELD_VALUE_MAX_LENGTH
    ? value
    : `${value.slice(0, EMBED_FIELD_VALUE_MAX_LENGTH - 3)}...`;
}

export function formatCompactEmbedFieldValue(
  primaryLines: string[],
  optionalLines: Array<string | null | undefined> = []
): string {
  const lines: string[] = [];
  for (const line of [...primaryLines, ...optionalLines]) {
    const normalized = line?.trim();
    if (!normalized) {
      continue;
    }

    const candidate = [...lines, normalized].join('\n');
    if (candidate.length <= EMBED_FIELD_VALUE_MAX_LENGTH) {
      lines.push(normalized);
    }
  }

  return lines.join('\n') || 'Review manually.';
}

export function upsertField(
  embed: EmbedBuilder,
  field: { name: string; value: string; inline: boolean }
): void {
  const existingFieldIndex = embed.data.fields?.findIndex(
    (embedField) => embedField.name === field.name
  );
  if (existingFieldIndex !== undefined && existingFieldIndex > -1) {
    embed.spliceFields(existingFieldIndex, 1, field);
  } else {
    embed.addFields(field);
  }
}

export function formatActorReference(actorId: string): string {
  return systemActorLabel(actorId) ?? `<@${actorId}>`;
}

export function formatConfidenceLabel(confidence: number): string {
  if (confidence >= 0.8) {
    return 'High';
  }
  if (confidence >= 0.5) {
    return 'Medium';
  }
  return 'Low';
}

export function formatConfidencePhrase(confidence: number): string {
  return `${formatConfidenceLabel(confidence)} confidence`;
}
