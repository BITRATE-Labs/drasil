import { Message } from 'discord.js';
import { ReportCandidate } from '../ReportCandidateService';
import type { MessageSendChannel, ArchivableThreadChannel } from './contracts';

export function hasMessageSend(channel: unknown): channel is MessageSendChannel {
  const candidate = channel as Partial<MessageSendChannel> | null;
  return typeof candidate?.send === 'function';
}

export async function archiveClosedThread(channel: unknown): Promise<void> {
  const candidate = channel as Partial<ArchivableThreadChannel> | null;
  if (!candidate || candidate.archived || typeof candidate.setArchived !== 'function') {
    return;
  }

  try {
    await candidate.setArchived(true, 'Report intake closed');
  } catch (error) {
    console.warn(`Failed to archive closed report intake thread ${candidate.id}:`, error);
  }
}

export function sameStringArray(value: unknown, expected: string[]): boolean {
  if (!Array.isArray(value) || value.length !== expected.length) {
    return false;
  }

  const sortedValue = [...value].sort();
  const sortedExpected = [...expected].sort();
  return sortedValue.every((item, index) => item === sortedExpected[index]);
}

export function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

export function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function isReportCandidate(candidate: unknown): candidate is ReportCandidate {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return false;
  }

  const value = candidate as Record<string, unknown>;
  return (
    typeof value.candidateId === 'string' &&
    typeof value.discordUserId === 'string' &&
    typeof value.serverId === 'string' &&
    Array.isArray(value.matchReasons) &&
    value.matchReasons.every((item) => typeof item === 'string') &&
    typeof value.confidence === 'number' &&
    Array.isArray(value.ambiguityNotes) &&
    value.ambiguityNotes.every((item) => typeof item === 'string') &&
    Array.isArray(value.platformBackedEvidence) &&
    value.platformBackedEvidence.every((item) => typeof item === 'string') &&
    typeof value.confirmationRequired === 'boolean'
  );
}

export function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 3)}...` : value;
}

export function isEditablePrompt(value: unknown): value is Pick<Message, 'id' | 'edit'> {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'edit' in value &&
    typeof value.edit === 'function'
  );
}
