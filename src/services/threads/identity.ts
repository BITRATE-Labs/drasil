import { Message, TextChannel, ThreadChannel } from 'discord.js';
import { VerificationEvent } from '../../repositories/types';
import type { ThreadDependencies } from './dependencies';
import {
  VERIFICATION_THREAD_TYPE,
  REPORT_REVIEW_THREAD_TYPE,
  VerificationSetupSuperseded,
} from './contracts';

export async function storeThreadId(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent,
  threadId: string,
  threadType: typeof VERIFICATION_THREAD_TYPE | typeof REPORT_REVIEW_THREAD_TYPE,
  extraMetadata: Record<string, unknown> = {},
  expectedPendingThreadId?: string | null
): Promise<void> {
  // Thread identity and type must commit together so a retry cannot mistake a
  // newly promoted verification thread for its old moderator-only review thread.
  const updated = await deps.verificationEventRepository.setThreadIdentity(
    verificationEvent.id,
    threadId,
    threadType,
    extraMetadata,
    expectedPendingThreadId
  );
  if (!updated && expectedPendingThreadId !== undefined) throw new VerificationSetupSuperseded();
  if (!updated) throw new Error(`Verification event ${verificationEvent.id} was not found`);
  verificationEvent.thread_id = updated.thread_id;
  verificationEvent.metadata = updated.metadata;
}

export async function storePrivateEvidenceThreadId(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent,
  threadId: string
): Promise<void> {
  const updatedEvent = await deps.verificationEventRepository.update(verificationEvent.id, {
    private_evidence_thread_id: threadId,
  });
  if (!updatedEvent) {
    throw new Error(`Verification event ${verificationEvent.id} was not found`);
  }

  verificationEvent.private_evidence_thread_id =
    updatedEvent.private_evidence_thread_id ?? threadId;
}

function getAttachedThreadFromMessage(message: Message): ThreadChannel | null {
  return (message as Message & { thread?: ThreadChannel | null }).thread ?? null;
}

export async function fetchAttachedThreadFromMessage(
  message: Message
): Promise<ThreadChannel | null> {
  const cachedThread = getAttachedThreadFromMessage(message);
  if (cachedThread) {
    return cachedThread;
  }

  const fetchMessage = (message as unknown as { fetch?: () => Promise<Message> }).fetch;
  if (!fetchMessage) {
    return null;
  }

  try {
    const refreshedMessage = await fetchMessage.call(message);
    return getAttachedThreadFromMessage(refreshedMessage);
  } catch (error) {
    console.warn('Failed to fetch admin notification message while recovering thread:', error);
    return null;
  }
}

export async function fetchStoredThread(
  deps: ThreadDependencies,
  verificationEvent: VerificationEvent
): Promise<ThreadChannel | null> {
  if (!verificationEvent.thread_id) {
    return null;
  }

  return fetchThreadById(deps, verificationEvent.thread_id, verificationEvent.server_id);
}

export async function fetchThreadById(
  deps: ThreadDependencies,
  threadId: string,
  serverId?: string
): Promise<ThreadChannel | null> {
  const parentChannels: TextChannel[] = [];
  if (serverId) {
    const verificationChannel = await deps.configService
      .getVerificationChannel(serverId)
      .catch(() => null);
    if (verificationChannel) {
      parentChannels.push(verificationChannel);
    }

    const adminChannel = await deps.configService.getAdminChannel(serverId).catch(() => null);
    if (adminChannel && !parentChannels.some((channel) => channel.id === adminChannel.id)) {
      parentChannels.push(adminChannel);
    }
  }

  for (const parentChannel of parentChannels) {
    const thread = await parentChannel.threads.fetch(threadId).catch(() => null);
    if (thread?.isThread()) {
      return thread;
    }
  }

  const fetchChannel = (
    deps.client.channels as { fetch?: (id: string) => Promise<unknown> } | undefined
  )?.fetch;
  const fetchedChannel = fetchChannel
    ? await fetchChannel.call(deps.client.channels, threadId).catch(() => null)
    : null;
  if (!fetchedChannel) {
    return null;
  }

  const maybeThread = fetchedChannel as ThreadChannel;
  return maybeThread.isThread() ? maybeThread : null;
}
