import { DetectionResult } from '../../services/DetectionOrchestrator';
import { DetectionType, type GlobalMessageWatchlistEntry } from '../../repositories/types';
import { type MessageWatchlistMatch } from '../../utils/messageDeletionSettings';
import type { EventDependencies } from './dependencies';

const GLOBAL_MESSAGE_WATCHLIST_CACHE_TTL_MS = 30_000;

const GLOBAL_MESSAGE_WATCHLIST_INITIAL_FAILURE_RETRY_MS = 5_000;

export async function getGlobalMessageWatchlistEntries(
  deps: EventDependencies
): Promise<readonly GlobalMessageWatchlistEntry[]> {
  if (!deps.globalMessageWatchlistRepository) {
    return [];
  }

  const now = Date.now();
  if (now < deps.state.globalMessageWatchlistRetryAfter) {
    return deps.state.globalMessageWatchlistCache;
  }

  if (now - deps.state.globalMessageWatchlistLoadedAt < GLOBAL_MESSAGE_WATCHLIST_CACHE_TTL_MS) {
    return deps.state.globalMessageWatchlistCache;
  }

  deps.state.globalMessageWatchlistLoadPromise ??= refreshGlobalMessageWatchlistEntries(deps);
  return deps.state.globalMessageWatchlistLoadPromise;
}

async function refreshGlobalMessageWatchlistEntries(
  deps: EventDependencies
): Promise<readonly GlobalMessageWatchlistEntry[]> {
  if (!deps.globalMessageWatchlistRepository) {
    return [];
  }

  try {
    const entries = await deps.globalMessageWatchlistRepository.findEnabled();
    deps.state.globalMessageWatchlistCache = entries;
    deps.state.globalMessageWatchlistLoadedAt = Date.now();
    deps.state.globalMessageWatchlistRetryAfter = 0;
    deps.state.globalMessageWatchlistHasLoaded = true;
    return entries;
  } catch (error) {
    const failedAt = Date.now();
    deps.state.globalMessageWatchlistRetryAfter =
      failedAt +
      (deps.state.globalMessageWatchlistHasLoaded
        ? GLOBAL_MESSAGE_WATCHLIST_CACHE_TTL_MS
        : GLOBAL_MESSAGE_WATCHLIST_INITIAL_FAILURE_RETRY_MS);
    if (deps.state.globalMessageWatchlistHasLoaded) {
      deps.state.globalMessageWatchlistLoadedAt = failedAt;
    }
    console.warn('Failed to load global message watchlist entries; using stale cache.', error);
    return deps.state.globalMessageWatchlistCache;
  } finally {
    deps.state.globalMessageWatchlistLoadPromise = null;
  }
}

export function createWatchlistDetectionResult(
  content: string,
  match: MessageWatchlistMatch,
  deleteSourceMessage: boolean
): DetectionResult {
  return {
    label: 'SUSPICIOUS',
    confidence: 1,
    reasons: [
      `Matched high-confidence message watchlist: ${match.entry.label}`,
      `Matched watchlist term: ${match.matchedTerm}`,
    ],
    triggerSource: DetectionType.PATTERN_MATCH,
    triggerContent: content,
    messageAction: {
      kind: deleteSourceMessage ? 'delete_source_message' : 'review_only',
      source: 'watchlist',
      watchlistEntryId: match.entry.id,
      watchlistEntryLabel: match.entry.label,
      matchedTerm: match.matchedTerm,
    },
  };
}
