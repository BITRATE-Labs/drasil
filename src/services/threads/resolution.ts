import { systemActorLabel, type ResolvedThreadClosureResult } from '@drasil/application';
import { ThreadChannel } from 'discord.js';
import { VerificationStatus, VerificationEvent } from '../../repositories/types';
import { isTrapCheckResolution } from '../../utils/verificationResolution';
import { enforceDiscordMessageLimit } from '../../utils/verificationPromptTemplate';
import type { ThreadDependencies } from './dependencies';
import { fetchThreadById, fetchStoredThread } from './identity';
import {
  type ResolvedCaseThreadClosureResult,
  type UserSnapshotMetadata,
  VerificationSetupSuperseded,
} from './contracts';
import { requirePendingVerificationSetup, retireVerificationSetup } from './verificationSetup';

async function setPrivateEvidenceThreadState(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent,
  archived: boolean,
  locked: boolean,
  ignoredThreadId?: string | null
): Promise<boolean> {
  const threadId = verificationEvent.private_evidence_thread_id;
  if (!threadId || threadId === ignoredThreadId) {
    return false;
  }

  const thread = await fetchThreadById(deps, threadId, verificationEvent.server_id);
  if (!thread) {
    return false;
  }

  try {
    await setThreadArchiveAndLockState(thread, archived, locked);
    return true;
  } catch (error) {
    console.warn(`Failed to update private evidence thread ${threadId}:`, error);
    return false;
  }
}

async function setThreadArchiveAndLockState(
  thread: ThreadChannel,
  archived: boolean,
  locked: boolean
): Promise<void> {
  if (archived) {
    await thread.setLocked(locked);
    await thread.setArchived(archived);
    return;
  }

  await thread.setArchived(archived);
  await thread.setLocked(locked);
}

/**
 * Look up a thread on the discord client close it, and lock it
 * @param threadId The Discord thread ID
 * @param resolution The resolution of the thread (verified, banned, ignored)
 * @returns Whether the thread was successfully resolved
 */
export async function resolveVerificationThread(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent,
  resolution: VerificationStatus,
  resolvedBy: string
): Promise<boolean> {
  let resolvedMainThread = false;

  if (verificationEvent.thread_id) {
    const thread = await fetchStoredThread(deps, verificationEvent);

    if (thread) {
      if (shouldSendResolutionMessage(resolution)) {
        try {
          await thread.send({
            content: buildVerificationResolutionMessage(verificationEvent, resolution, resolvedBy),
            allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
          });
        } catch (error) {
          console.warn(
            `Failed to post final resolution message for thread ${verificationEvent.thread_id}; closing anyway:`,
            error
          );
        }
      }

      try {
        await setThreadArchiveAndLockState(thread, true, true);
        resolvedMainThread = true;
      } catch (error) {
        console.warn(`Failed to close verification thread ${verificationEvent.thread_id}:`, error);
      }
    }
  }

  const resolvedPrivateEvidenceThread = await setPrivateEvidenceThreadState(
    deps,
    verificationEvent,
    true,
    true,
    verificationEvent.thread_id
  );

  // Closing the evidence thread alone cannot finish an interrupted trap receipt.
  if (resolution === VerificationStatus.VERIFIED && isTrapCheckResolution(verificationEvent))
    return resolvedMainThread;
  return resolvedMainThread || resolvedPrivateEvidenceThread;
}

export async function closeResolvedVerificationThreads(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent,
  options: { execute?: boolean } = {}
): Promise<ResolvedCaseThreadClosureResult> {
  const results: ResolvedThreadClosureResult[] = [];
  const execute = options.execute === true;

  if (verificationEvent.thread_id) {
    results.push(
      await closeThreadById(
        deps,
        verificationEvent.server_id,
        verificationEvent.thread_id,
        'case',
        execute
      )
    );
  }

  if (
    verificationEvent.private_evidence_thread_id &&
    verificationEvent.private_evidence_thread_id !== verificationEvent.thread_id
  ) {
    results.push(
      await closeThreadById(
        deps,
        verificationEvent.server_id,
        verificationEvent.private_evidence_thread_id,
        'private_evidence',
        execute
      )
    );
  }

  return {
    closedAny: results.some((result) => result.closed),
    results,
  };
}

async function closeThreadById(
  deps: ThreadDependencies,
  serverId: string,
  threadId: string,
  threadKind: ResolvedThreadClosureResult['threadKind'],
  execute: boolean
): Promise<ResolvedThreadClosureResult> {
  const baseResult = {
    threadId,
    threadKind,
  };

  const thread = await fetchThreadById(deps, threadId, serverId);
  if (!thread) {
    return {
      ...baseResult,
      wouldClose: false,
      closed: false,
      alreadyClosed: false,
      missing: true,
      error: null,
    };
  }

  if (thread.archived && thread.locked) {
    return {
      ...baseResult,
      wouldClose: false,
      closed: false,
      alreadyClosed: true,
      missing: false,
      error: null,
    };
  }

  if (!execute) {
    return {
      ...baseResult,
      wouldClose: true,
      closed: false,
      alreadyClosed: false,
      missing: false,
      error: null,
    };
  }

  try {
    await setThreadArchiveAndLockState(thread, true, true);
    return {
      ...baseResult,
      wouldClose: true,
      closed: true,
      alreadyClosed: false,
      missing: false,
      error: null,
    };
  } catch (error) {
    return {
      ...baseResult,
      wouldClose: true,
      closed: false,
      alreadyClosed: false,
      missing: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function formatUserSnapshot(
  verificationEvent: VerificationEvent,
  stored: UserSnapshotMetadata | null
): (string | null)[] {
  const snapshot: Partial<UserSnapshotMetadata> = stored ?? {};
  return [
    'User snapshot:',
    `- User: ${snapshot.tag ?? snapshot.username ?? verificationEvent.user_id} (${verificationEvent.user_id})`,
    snapshot.display_name ? `- Display name: ${snapshot.display_name}` : null,
    snapshot.username && snapshot.username !== snapshot.tag
      ? `- Username: ${snapshot.username}`
      : null,
    snapshot.account_created_at
      ? `- Account created: ${formatDiscordTimestamp(snapshot.account_created_at)}`
      : null,
    snapshot.joined_at ? `- Joined server: ${formatDiscordTimestamp(snapshot.joined_at)}` : null,
    snapshot.avatar_url ? `- Avatar at time of case: ${snapshot.avatar_url}` : null,
    verificationEvent.notes ? `- Notes: ${verificationEvent.notes}` : null,
  ];
}

function buildVerificationResolutionMessage(
  verificationEvent: VerificationEvent,
  resolution: VerificationStatus,
  resolvedBy: string
): string {
  const actionLabel = formatResolutionLabel(resolution);
  const snapshot = getUserSnapshot(verificationEvent.metadata);
  const lines = [
    `Case handled: ${actionLabel}.`,
    `Action taken by: ${formatResolvedBy(resolvedBy)}`,
    verificationEvent.resolved_at
      ? `Action time: ${formatDiscordTimestamp(verificationEvent.resolved_at)}`
      : null,
    '',
    ...formatUserSnapshot(verificationEvent, snapshot),
    '',
    resolution === VerificationStatus.VERIFIED && isTrapCheckResolution(verificationEvent)
      ? 'Other cases and restrictions are unchanged.'
      : 'No further moderator action is pending.',
    'If you have any questions, please contact a moderator.',
  ].filter((line): line is string => line !== null);

  return enforceDiscordMessageLimit(lines.join('\n'));
}

function shouldSendResolutionMessage(resolution: VerificationStatus): boolean {
  return (
    resolution === VerificationStatus.VERIFIED ||
    resolution === VerificationStatus.BANNED ||
    resolution === VerificationStatus.KICKED ||
    resolution === VerificationStatus.CLOSED_NO_ACTION
  );
}

function formatResolutionLabel(resolution: VerificationStatus): string {
  switch (resolution) {
    case VerificationStatus.BANNED:
      return 'banned';
    case VerificationStatus.KICKED:
      return 'kicked';
    case VerificationStatus.VERIFIED:
      return 'verified';
    case VerificationStatus.CLOSED_NO_ACTION:
      return 'closed with no action';
    case VerificationStatus.PENDING:
      return 'pending';
  }
}

function getUserSnapshot(metadata: VerificationEvent['metadata']): UserSnapshotMetadata | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }

  const snapshot = (metadata as Record<string, unknown>).user_snapshot;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return null;
  }

  return snapshot as UserSnapshotMetadata;
}

function formatResolvedBy(resolvedBy: string): string {
  if (/^\d{17,20}$/.test(resolvedBy)) return `<@${resolvedBy}>`;
  return systemActorLabel(resolvedBy) ?? resolvedBy;
}

function formatDiscordTimestamp(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }

  const timestamp = Math.floor(date.getTime() / 1000);
  return `<t:${timestamp}:F> (<t:${timestamp}:R>)`;
}

/**
 * Reopens a verification thread
 * @param serverId The Discord server ID
 * @param threadId The Discord thread ID
 * @returns Whether the thread was successfully reopened
 */
export async function reopenVerificationThread(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent
): Promise<boolean> {
  try {
    // Finish any already-started retirement before restoring this revision's access.
    await deps.verificationSetups.get(verificationEvent.id);
    await requirePendingVerificationSetup(deps, verificationEvent);
    let reopenedMainThread = false;

    if (verificationEvent.thread_id) {
      const thread = await fetchStoredThread(deps, verificationEvent);
      if (thread) {
        try {
          await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
          await thread.setArchived(false);
          await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
          await thread.setLocked(false);
          await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
          await thread.members.add(verificationEvent.user_id);
          await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
          reopenedMainThread = true;
        } catch (error) {
          if (error instanceof VerificationSetupSuperseded)
            await retireVerificationSetup(deps, verificationEvent, thread);
          throw error;
        }
      }
    }

    const reopenedPrivateEvidenceThread = await setPrivateEvidenceThreadState(
      deps,
      verificationEvent,
      false,
      false,
      verificationEvent.thread_id
    );

    return reopenedMainThread || reopenedPrivateEvidenceThread;
  } catch (error) {
    console.error('Failed to reopen verification thread:', error);
    return false;
  }
}
