import { resolveReviewChannel, prepareThreadMember } from './setupRecords';
import { GuildMember, ThreadChannel, ThreadAutoArchiveDuration, ChannelType } from 'discord.js';
import { VerificationStatus, VerificationEvent } from '../../repositories/types';
import { getDiscordErrorCode } from '../../utils/discordErrors';
import type { ThreadDependencies } from './dependencies';
import {
  type VerificationSetupResult,
  REPORT_REVIEW_THREAD_TYPE,
  VerificationSetupSuperseded,
  VERIFICATION_THREAD_TYPE_METADATA_KEY,
  VERIFICATION_THREAD_TYPE,
  type VerificationThreadRepairResult,
} from './contracts';
import {
  isPendingGuildMember,
  buildPendingMemberThreadAddError,
  addFlaggedUserToVerificationThread,
  buildCaseStaffRoutingMetadata,
  buildThreadSetupError,
} from './access';
import {
  requirePendingVerificationSetup,
  ensureInitialVerificationPrompt,
  retireVerificationSetup,
} from './verificationSetup';
import { storeThreadId, fetchStoredThread } from './identity';

async function coordinateVerificationSetup(
  deps: ThreadDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  promoteReportReview = false
): Promise<VerificationSetupResult> {
  const existing = deps.verificationSetups.get(verificationEvent.id);
  if (existing) {
    const result = await existing;
    if (
      !promoteReportReview ||
      (result.metadata as Record<string, unknown> | null)?.thread_type !== REPORT_REVIEW_THREAD_TYPE
    )
      return result;
    // A skipped legacy repair cannot satisfy a promotion. Re-read after its owner exits.
    if (deps.verificationSetups.get(verificationEvent.id) === existing)
      deps.verificationSetups.delete(verificationEvent.id);
    return coordinateVerificationSetup(deps, member, verificationEvent, true);
  }
  const setup = Promise.resolve()
    .then(async (): Promise<VerificationSetupResult> => {
      const latest = Object.assign(
        verificationEvent,
        (await deps.verificationEventRepository.findById(verificationEvent.id)) ?? verificationEvent
      );
      if (latest.status !== VerificationStatus.PENDING) throw new VerificationSetupSuperseded();
      const isReportReview =
        latest.metadata &&
        typeof latest.metadata === 'object' &&
        !Array.isArray(latest.metadata) &&
        latest.metadata[VERIFICATION_THREAD_TYPE_METADATA_KEY] === REPORT_REVIEW_THREAD_TYPE;
      if (isReportReview && !promoteReportReview)
        return {
          metadata: latest.metadata,
          thread: null,
          repair: {
            threadId: latest.thread_id,
            threadCreated: false,
            userAdded: false,
            promptSent: false,
            promptAlreadyPresent: false,
          },
        };
      if (latest.thread_id && !(promoteReportReview && isReportReview))
        return repairVerificationThreadUnlocked(deps, member, latest);
      const thread = await createVerificationThreadUnlocked(deps, member, latest);
      return {
        metadata: latest.metadata,
        thread,
        repair: {
          threadId: thread?.id ?? null,
          threadCreated: Boolean(thread),
          userAdded: Boolean(thread),
          promptSent: Boolean(thread),
          promptAlreadyPresent: false,
        },
      };
    })
    .catch(async (error): Promise<VerificationSetupResult> => {
      if (!(error instanceof VerificationSetupSuperseded)) throw error;
      const latest = await deps.verificationEventRepository.findById(verificationEvent.id);
      if (latest) Object.assign(verificationEvent, latest);
      return {
        metadata: verificationEvent.metadata,
        thread: null,
        repair: {
          threadId: verificationEvent.thread_id,
          threadCreated: false,
          userAdded: false,
          promptSent: false,
          promptAlreadyPresent: false,
        },
      };
    });

  deps.verificationSetups.set(verificationEvent.id, setup);
  try {
    return await setup;
  } finally {
    if (deps.verificationSetups.get(verificationEvent.id) === setup)
      deps.verificationSetups.delete(verificationEvent.id);
  }
}

/**
 * Creates a thread for a suspicious user in the verification channel
 * @param member The suspicious guild member
 * @returns Promise resolving to the created thread or null if creation failed
 */
export async function createVerificationThread(
  deps: ThreadDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent
): Promise<ThreadChannel | null> {
  const result = await coordinateVerificationSetup(deps, member, verificationEvent, true);
  verificationEvent.thread_id = result.thread?.id ?? verificationEvent.thread_id;
  verificationEvent.metadata = result.metadata;
  return result.thread;
}

async function createVerificationThreadUnlocked(
  deps: ThreadDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent
): Promise<ThreadChannel | null> {
  const channel = await resolveReviewChannel(deps, member);
  if (!channel) return null;

  if (isPendingGuildMember(member)) {
    throw buildPendingMemberThreadAddError(member);
  }

  let setupStage = 'prepare verification thread records';
  let threadWasCreated = false;
  let ownedThread: ThreadChannel | undefined;
  let userAdded = false;

  try {
    await prepareThreadMember(deps, member);

    await requirePendingVerificationSetup(deps, verificationEvent);
    const priorThreadId = verificationEvent.thread_id;
    // Create a thread for verification
    setupStage = 'create verification thread';
    const threadName = `Verification: ${member.user.username}`;
    const thread = await channel.threads.create({
      name: threadName,
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      reason: `Verification thread for suspicious user: ${member.user.tag}`,
      type: ChannelType.PrivateThread,
    });
    threadWasCreated = true;
    ownedThread = thread;
    await requirePendingVerificationSetup(deps, verificationEvent, priorThreadId);

    // Persist the Discord thread before follow-up operations so partial setup
    // failures do not orphan a thread that was already created.
    setupStage = 'store verification thread id';
    await storeThreadId(
      deps,
      verificationEvent,
      thread.id,
      VERIFICATION_THREAD_TYPE,
      {},
      priorThreadId
    );
    await requirePendingVerificationSetup(deps, verificationEvent, thread.id);

    // Add the member to the private thread so they can see it
    setupStage = 'add flagged user to verification thread';
    await addFlaggedUserToVerificationThread(deps, member, thread, channel, () =>
      requirePendingVerificationSetup(deps, verificationEvent, thread.id)
    );
    userAdded = true;
    await requirePendingVerificationSetup(deps, verificationEvent, thread.id);

    // Lock invites after the flagged user has been added.
    // Some server permission setups allow creating private threads but not managing them;
    // setting `invitable: false` at creation time can prevent adding the user.
    try {
      await thread.setInvitable(false, 'Prevent members from inviting others to verification');
    } catch (error) {
      console.warn(
        `Failed to set invitable=false for verification thread ${thread.id} (continuing):`,
        error
      );
    }

    await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
    setupStage = 'route case responders to verification thread';
    const routingResult = await deps.addCaseResponderMembers(member.guild, thread, [member.id]);

    await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
    await storeThreadId(
      deps,
      verificationEvent,
      thread.id,
      VERIFICATION_THREAD_TYPE,
      buildCaseStaffRoutingMetadata(routingResult),
      thread.id
    );

    // Send an initial message to the thread
    setupStage = 'send initial verification prompt';
    await ensureInitialVerificationPrompt(deps, member, thread, verificationEvent);

    return thread;
  } catch (error) {
    if (error instanceof VerificationSetupSuperseded) {
      if (ownedThread)
        await retireVerificationSetup(
          deps,
          verificationEvent,
          ownedThread,
          userAdded ? member.id : undefined
        );
      throw error;
    }
    console.error('Failed to create verification thread:', error);
    if (threadWasCreated) {
      throw buildThreadSetupError(setupStage, error);
    }
    return null;
  }
}

export async function repairVerificationThread(
  deps: ThreadDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent
): Promise<VerificationThreadRepairResult> {
  const result = await coordinateVerificationSetup(deps, member, verificationEvent);
  verificationEvent.thread_id = result.thread?.id ?? verificationEvent.thread_id;
  verificationEvent.metadata = result.metadata;
  return result.repair;
}

async function repairVerificationThreadUnlocked(
  deps: ThreadDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent
): Promise<VerificationSetupResult> {
  const thread = await fetchStoredThread(deps, verificationEvent);
  if (!thread) {
    throw new Error(`Stored verification thread ${verificationEvent.thread_id} was not found.`);
  }

  let newlyAdded = false;
  try {
    await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
    if (thread.archived) {
      await thread.setArchived(false, 'Repair active verification case');
      await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
    }
    if (thread.locked) {
      await thread.setLocked(false, 'Repair active verification case');
      await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
    }

    const existingMember = await thread.members
      .fetch({ member: member.id, force: true })
      .catch((error) => {
        if (String(getDiscordErrorCode(error)) === '10007') return null;
        throw error;
      });
    await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
    await addFlaggedUserToVerificationThread(deps, member, thread, undefined, () =>
      requirePendingVerificationSetup(deps, verificationEvent, thread.id)
    );
    newlyAdded = !existingMember;
    await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
    const prompt = await ensureInitialVerificationPrompt(deps, member, thread, verificationEvent);
    return {
      metadata: verificationEvent.metadata,
      thread,
      repair: {
        threadId: thread.id,
        threadCreated: false,
        userAdded: true,
        promptSent: prompt.sent,
        promptAlreadyPresent: !prompt.sent,
      },
    };
  } catch (error) {
    if (error instanceof VerificationSetupSuperseded)
      await retireVerificationSetup(
        deps,
        verificationEvent,
        thread,
        newlyAdded ? member.id : undefined
      );
    throw error;
  }
}
