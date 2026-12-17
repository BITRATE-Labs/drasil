import {
  ButtonStyle,
  GuildMember,
  FetchMessagesOptions,
  Message,
  MessageType,
  ThreadChannel,
  ComponentType,
} from 'discord.js';
import { VerificationStatus, VerificationEvent } from '../../repositories/types';
import { enforceDiscordMessageLimit } from '../../utils/verificationPromptTemplate';
import { getDiscordErrorCode } from '../../utils/discordErrors';
import { parseAdminActionCustomId } from '../../utils/adminActionCustomIds';
import type { ThreadDependencies } from './dependencies';
import { VerificationSetupSuperseded, REPORT_REVIEW_THREAD_TYPE } from './contracts';
import { getInitialVerificationPrompt } from './messages';

const INITIAL_VERIFICATION_PROMPT_SCAN_LIMIT = 100;

export async function requirePendingVerificationSetup(
  deps: ThreadDependencies,
  event: VerificationEvent,
  expectedThreadId = event.thread_id
): Promise<void> {
  const latest = await deps.verificationEventRepository.findById(event.id);
  const superseded =
    !latest ||
    latest.status !== VerificationStatus.PENDING ||
    latest.thread_id !== expectedThreadId ||
    latest.case_revision !== event.case_revision;
  if (latest) Object.assign(event, latest);
  if (superseded) throw new VerificationSetupSuperseded('Verification setup was superseded.');
}

export async function retireVerificationSetup(
  deps: ThreadDependencies,
  event: Pick<VerificationEvent, 'id' | 'case_revision'>,
  thread: ThreadChannel,
  addedMemberId?: string
): Promise<void> {
  const isCurrentPendingThread = async (): Promise<boolean> => {
    const latest = await deps.verificationEventRepository.findById(event.id);
    return Boolean(
      latest?.status === VerificationStatus.PENDING &&
      latest.thread_id === thread.id &&
      latest.case_revision >= event.case_revision
    );
  };
  try {
    if (await isCurrentPendingThread()) return;
    if (addedMemberId) {
      try {
        await thread.members.remove(addedMemberId);
      } catch (error) {
        if (!['10003', '10007'].includes(String(getDiscordErrorCode(error)))) throw error;
      }
    }

    if (await isCurrentPendingThread()) return;
    await thread.setLocked(true);
    if (await isCurrentPendingThread()) return;
    await thread.setArchived(true);
  } catch (error) {
    if (String(getDiscordErrorCode(error)) !== '10003') throw error;
  }
}

async function sendInitialVerificationPrompt(
  deps: ThreadDependencies,
  member: GuildMember,
  thread: ThreadChannel,
  verificationEvent: VerificationEvent
): Promise<Message> {
  const rawInitialPrompt = await getInitialVerificationPrompt(deps, member);
  const initialPrompt = enforceDiscordMessageLimit(rawInitialPrompt);
  if (initialPrompt.length < rawInitialPrompt.length) {
    console.warn(
      `Verification prompt exceeded Discord content limit for guild ${member.guild.id}; truncated before sending.`
    );
  }

  await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
  const message = await thread.send({
    content: initialPrompt,
    allowedMentions: {
      parse: [],
      users: [member.id],
      roles: [],
      repliedUser: false,
    },
    components: [
      deps.presentationBuilder.createActionRow(member.id, {
        verificationEventId: verificationEvent.id,
      }),
    ],
  });
  return message;
}

interface PromptContext {
  deps: ThreadDependencies;
  member: GuildMember;
  thread: ThreadChannel;
  verificationEvent: VerificationEvent;
  metadata: VerificationEvent['metadata'];
}

function matchesLegacyPrompt(
  context: PromptContext,
  message: Message,
  rowSize: number,
  component: { customId: string | null; style: ButtonStyle; label: string | null }
): boolean {
  const { thread, member, verificationEvent, metadata } = context;
  if (!component.customId) return false;
  // The shipped initial prompt has one Primary Admin Actions button. Its
  // historical custom copy cannot be reconstructed from current configuration.
  return (
    thread.id === verificationEvent.thread_id &&
    [`admin_actions:m:c:${member.id}`, `admin_actions:menu:case:${member.id}`].includes(
      component.customId
    ) &&
    message.channelId === thread.id &&
    message.guildId === member.guild.id &&
    message.type === MessageType.Default &&
    Boolean(message.content) &&
    message.embeds.length === 0 &&
    message.attachments.size === 0 &&
    message.components.length === 1 &&
    rowSize === 1 &&
    component.style === ButtonStyle.Primary &&
    component.label === 'Admin Actions' &&
    (metadata as Record<string, unknown> | null)?.thread_type !== REPORT_REVIEW_THREAD_TYPE
  );
}

function isInitialPrompt(context: PromptContext, message: Message): boolean {
  const { deps, member, verificationEvent } = context;
  if (!deps.client.user || message.author.id !== deps.client.user.id) return false;
  return message.components.some(
    (row) =>
      row.type === ComponentType.ActionRow &&
      row.components.some((component) => {
        if (component.type !== ComponentType.Button || !component.customId) return false;
        const action = parseAdminActionCustomId(component.customId);
        if (action?.surface !== 'case' || action.action !== 'menu' || action.userId !== member.id)
          return false;
        if (action.verificationEventId === verificationEvent.id) return true;
        return matchesLegacyPrompt(context, message, row.components.length, component);
      })
  );
}

async function findPromptInHistory(context: PromptContext): Promise<string | null> {
  const { thread, deps, verificationEvent } = context;
  let historyOptions: FetchMessagesOptions = { limit: INITIAL_VERIFICATION_PROMPT_SCAN_LIMIT };
  for (;;) {
    const messages = await thread.messages.fetch(historyOptions);
    await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
    for (const message of messages.values()) {
      if (isInitialPrompt(context, message)) return message.id;
    }
    if (messages.size < INITIAL_VERIFICATION_PROMPT_SCAN_LIMIT) break;
    const oldestId = messages.last()?.id;
    if (oldestId === undefined || oldestId === historyOptions.before)
      throw new Error('Verification prompt history scan did not advance');
    historyOptions = { limit: INITIAL_VERIFICATION_PROMPT_SCAN_LIMIT, before: oldestId };
  }
  return null;
}

async function retireSupersededPrompt(context: PromptContext, sent: Message): Promise<void> {
  const { deps, thread, verificationEvent } = context;
  try {
    await sent.delete();
  } catch (deleteError) {
    if (!['10003', '10008'].includes(String(getDiscordErrorCode(deleteError)))) throw deleteError;
  } finally {
    await retireVerificationSetup(deps, verificationEvent, thread);
  }
}

export async function ensureInitialVerificationPrompt(
  deps: ThreadDependencies,
  member: GuildMember,
  thread: ThreadChannel,
  verificationEvent: VerificationEvent
): Promise<{ messageId: string; sent: boolean }> {
  await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
  const metadata = verificationEvent.metadata;
  const storedId =
    metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? metadata.initial_verification_prompt_message_id
      : undefined;
  const context = { deps, member, thread, verificationEvent, metadata };
  const remember = async (
    messageId: string,
    sent: boolean
  ): Promise<{ messageId: string; sent: boolean }> => {
    const updated = await deps.verificationEventRepository.patchMetadata(
      verificationEvent.id,
      {
        initial_verification_prompt_message_id: messageId,
      },
      { expectedPendingThreadId: thread.id }
    );
    if (!updated) throw new VerificationSetupSuperseded('Prompt ownership changed.');
    verificationEvent.metadata = updated.metadata;
    return { messageId, sent };
  };
  if (typeof storedId === 'string' && storedId) {
    try {
      const message = await thread.messages.fetch({ message: storedId, force: true });
      await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
      if (isInitialPrompt(context, message)) return { messageId: message.id, sent: false };
    } catch (error) {
      if (String(getDiscordErrorCode(error)) !== '10008') throw error;
    }
  }
  const existingId = await findPromptInHistory(context);
  if (existingId !== null) return remember(existingId, false);
  const sent = await sendInitialVerificationPrompt(deps, member, thread, verificationEvent);
  try {
    await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
    const remembered = await remember(sent.id, true);
    await requirePendingVerificationSetup(deps, verificationEvent, thread.id);
    return remembered;
  } catch (error) {
    if (error instanceof VerificationSetupSuperseded) {
      await retireSupersededPrompt(context, sent);
    }
    throw error;
  }
}
