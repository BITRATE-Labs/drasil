import { ModerationOutcomeSource } from '../../services/ModerationOutcomeService';
import type { EventDependencies } from './dependencies';

export const DISCORD_RECENT_AUDIT_WINDOW_MS = 60 * 1000;

export function isRecentAuditLogEntry(
  entry: { createdTimestamp?: unknown },
  maxAgeMs = DISCORD_RECENT_AUDIT_WINDOW_MS
): boolean {
  if (typeof entry.createdTimestamp !== 'number' || !Number.isFinite(entry.createdTimestamp)) {
    return true;
  }

  return Date.now() - entry.createdTimestamp <= maxAgeMs;
}

export function getAuditLogEntryDate(entry: { createdTimestamp?: unknown }): Date | null {
  if (typeof entry.createdTimestamp !== 'number' || !Number.isFinite(entry.createdTimestamp)) {
    return null;
  }

  return new Date(entry.createdTimestamp);
}

export function resolveAuditLogOutcomeSource(
  deps: EventDependencies,
  executorId: string,
  executorIsBot: boolean
): ModerationOutcomeSource {
  if (executorId === deps.client.user?.id) {
    return ModerationOutcomeSource.DRASIL;
  }

  return executorIsBot
    ? ModerationOutcomeSource.EXTERNAL_BOT
    : ModerationOutcomeSource.NATIVE_DISCORD;
}
