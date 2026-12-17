import { resolveReviewChannel, prepareThreadMember } from './setupRecords';
import type { MessageReportContext } from '../SecurityActionService';
import { postReportedMessageEvidence } from '../reportedMessageEvidence';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  GuildMember,
  Message,
  TextChannel,
  ThreadChannel,
  ThreadAutoArchiveDuration,
  ChannelType,
  ComponentType,
} from 'discord.js';
import { VerificationEvent, ReportIntake } from '../../repositories/types';
import { DetectionResult } from '../DetectionOrchestrator';
import {
  buildReportIntakeAdminActionsCustomId,
  buildReportIntakeThreadCloseCustomId,
} from '../../utils/reportIntakeAdminActions';
import {
  REPORT_INTAKE_CONFIRM_CUSTOM_ID_PREFIX,
  REPORT_INTAKE_REJECT_CUSTOM_ID_PREFIX,
} from '../ReportIntakeService';
import { findAuthoredReportMessage } from '../../utils/reportPresentationDiscord';
import type { ThreadDependencies } from './dependencies';
import {
  storeThreadId,
  fetchThreadById,
  fetchAttachedThreadFromMessage,
  storePrivateEvidenceThreadId,
} from './identity';
import { REPORT_REVIEW_THREAD_TYPE, REPORT_INTAKE_THREAD_NAME_PREFIX } from './contracts';
import { buildCaseStaffRoutingMetadata, buildThreadSetupError } from './access';
import {
  buildReportReviewThreadMessage,
  buildPrivateEvidenceThreadMessage,
  createNoMentionAllowedMentions,
  buildObservedEvidenceThreadMessage,
  buildReportIntakeThreadMessage,
} from './messages';

function isCurrentReportPrompt(
  message: Message,
  messageId: string,
  botId: string,
  intake: ReportIntake
): boolean {
  if (
    message.id !== messageId ||
    message.author.id !== botId ||
    message.guildId !== intake.server_id ||
    message.channelId !== intake.thread_id ||
    message.components.length === 0
  )
    return false;
  const onlyThisPrompt = message.components.every(
    (row) =>
      row.type === ComponentType.ActionRow &&
      row.components.length > 0 &&
      row.components.every((button) => {
        if (button.type !== ComponentType.Button || !('customId' in button) || !button.customId)
          return false;
        const parts = button.customId.split(':');
        return (
          parts.length === 3 &&
          parts[1] === intake.id &&
          Boolean(parts[2]) &&
          [REPORT_INTAKE_CONFIRM_CUSTOM_ID_PREFIX, REPORT_INTAKE_REJECT_CUSTOM_ID_PREFIX].includes(
            parts[0]
          )
        );
      })
  );
  return onlyThisPrompt;
}

export async function retireReportConfirmationPrompts(
  deps: ThreadDependencies,
  intake: ReportIntake,
  messageIds: readonly string[]
): Promise<void> {
  if (!intake.thread_id || !deps.client.user || messageIds.length === 0) return;
  const thread = await deps.client.channels.fetch(intake.thread_id).catch(() => null);
  if (!thread?.isThread() || thread.id !== intake.thread_id || thread.guildId !== intake.server_id)
    return;
  const botId = deps.client.user.id;
  for (const messageId of new Set(messageIds)) {
    try {
      const message = await thread.messages.fetch({ message: messageId, force: true });
      if (isCurrentReportPrompt(message, messageId, botId, intake))
        await message.edit({ components: [] });
    } catch (error) {
      console.warn(`Failed to retire report confirmation ${messageId}:`, error);
    }
  }
}

export async function createReportReviewThread(
  deps: ThreadDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): Promise<ThreadChannel | null> {
  const channel = await resolveReviewChannel(deps, member);
  if (!channel) return null;

  let setupStage = 'prepare report review thread records';
  let threadWasCreated = false;

  try {
    await prepareThreadMember(deps, member);

    setupStage = 'create report review thread';
    const thread = await channel.threads.create({
      name: `Report review: ${member.user.username}`,
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      reason: `Review-only report thread for user: ${member.user.tag}`,
      type: ChannelType.PrivateThread,
    });
    threadWasCreated = true;

    // Persist the Discord thread before follow-up operations so partial setup
    // failures do not orphan a thread that was already created.
    setupStage = 'store report review thread id';
    await storeThreadId(deps, verificationEvent, thread.id, REPORT_REVIEW_THREAD_TYPE);

    try {
      await thread.setInvitable(false, 'Keep report review thread moderator-only');
    } catch (error) {
      console.warn(
        `Failed to set invitable=false for report review thread ${thread.id} (continuing):`,
        error
      );
    }

    setupStage = 'route case responders to report review thread';
    const routingResult = await deps.addCaseResponderMembers(member.guild, thread, [member.id]);

    await storeThreadId(
      deps,
      verificationEvent,
      thread.id,
      REPORT_REVIEW_THREAD_TYPE,
      buildCaseStaffRoutingMetadata(routingResult)
    );

    setupStage = 'send report review thread prompt';
    await thread.send({
      content: buildReportReviewThreadMessage(member, detectionResult, sourceMessage),
      allowedMentions: {
        parse: [],
        users: [],
        roles: [],
        repliedUser: false,
      },
      components: deps.presentationBuilder.createAdminNotificationActionRows(member.id, {
        guildId: member.guild.id,
        verificationEventId: verificationEvent.id,
        verificationStatus: verificationEvent.status,
        caseKind: verificationEvent.case_kind,
      }),
    });

    return thread;
  } catch (error) {
    console.error('Failed to create report review thread:', error);
    if (threadWasCreated) {
      throw buildThreadSetupError(setupStage, error);
    }
    return null;
  }
}

async function openAttachedEvidenceThread(
  notificationMessage: Message,
  member: GuildMember,
  kind: 'observed' | 'admin'
): Promise<{ thread: ThreadChannel; created: boolean }> {
  const existing = await fetchAttachedThreadFromMessage(notificationMessage);
  if (existing) return { thread: existing, created: false };
  // Attached threads keep the admin notification embed visible at the top;
  // their visibility follows the admin notification channel permissions.
  try {
    const thread = await notificationMessage.startThread({
      name:
        kind === 'observed'
          ? `Observed evidence: ${member.user.username}`
          : `Evidence: ${member.user.username}`,
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      reason:
        kind === 'observed'
          ? `Observed evidence thread for user: ${member.user.tag}`
          : `Admin evidence thread for user: ${member.user.tag}`,
    });
    return { thread, created: true };
  } catch (error) {
    const recovered = await fetchAttachedThreadFromMessage(notificationMessage);
    if (!recovered) throw error;
    return { thread: recovered, created: false };
  }
}

export async function createPrivateEvidenceThread(
  deps: ThreadDependencies,
  member: GuildMember,
  verificationEvent: VerificationEvent,
  detectionResult: DetectionResult,
  notificationMessage: Message,
  sourceMessage?: Message,
  reportedMessage?: MessageReportContext
): Promise<ThreadChannel | null> {
  if (verificationEvent.private_evidence_thread_id) {
    const existing = await fetchThreadById(
      deps,
      verificationEvent.private_evidence_thread_id,
      verificationEvent.server_id
    );
    if (existing) {
      if (reportedMessage) await postReportedMessageEvidence(existing, member, reportedMessage);
      return existing;
    }
  }

  let setupStage = 'prepare admin evidence thread records';
  let threadWasCreated = false;

  try {
    await prepareThreadMember(deps, member);
    setupStage = 'recover existing admin evidence thread from admin notification';
    const { thread, created } = await openAttachedEvidenceThread(
      notificationMessage,
      member,
      'admin'
    );
    threadWasCreated = created;
    setupStage = 'store admin evidence thread id';
    await storePrivateEvidenceThreadId(deps, verificationEvent, thread.id);

    setupStage = 'route case responders to admin evidence thread';
    await deps.addCaseResponderMembers(member.guild, thread, [member.id]);

    setupStage = 'send admin evidence thread prompt';
    await thread.send({
      content: buildPrivateEvidenceThreadMessage(
        member,
        verificationEvent,
        detectionResult,
        sourceMessage
      ),
      allowedMentions: createNoMentionAllowedMentions(),
      components: deps.presentationBuilder.createAdminNotificationActionRows(member.id, {
        guildId: member.guild.id,
        verificationEventId: verificationEvent.id,
        verificationStatus: verificationEvent.status,
        caseKind: verificationEvent.case_kind,
      }),
    });

    if (reportedMessage) await postReportedMessageEvidence(thread, member, reportedMessage);
    return thread;
  } catch (error) {
    console.error('Failed to create admin evidence thread:', error);
    if (threadWasCreated) {
      throw buildThreadSetupError(setupStage, error);
    }
    return null;
  }
}

export async function createObservedEvidenceThread(
  deps: ThreadDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  notificationMessage: Message,
  sourceMessage?: Message,
  reportedMessage?: MessageReportContext
): Promise<ThreadChannel | null> {
  let setupStage = 'prepare observed evidence thread records';
  let threadWasCreated = false;

  try {
    await prepareThreadMember(deps, member);
    setupStage = 'recover existing observed evidence thread from observed notification';
    const { thread, created } = await openAttachedEvidenceThread(
      notificationMessage,
      member,
      'observed'
    );
    threadWasCreated = created;
    setupStage = 'route case responders to observed evidence thread';
    await deps.addCaseResponderMembers(member.guild, thread, [member.id]);

    setupStage = 'send observed evidence thread prompt';
    await thread.send({
      content: buildObservedEvidenceThreadMessage(member, detectionResult, sourceMessage),
      allowedMentions: createNoMentionAllowedMentions(),
    });

    if (reportedMessage) await postReportedMessageEvidence(thread, member, reportedMessage);
    return thread;
  } catch (error) {
    console.error('Failed to create observed evidence thread:', error);
    if (threadWasCreated) {
      throw buildThreadSetupError(setupStage, error);
    }
    return null;
  }
}

export async function createReportIntakeThread(
  channel: TextChannel,
  reporter: GuildMember
): Promise<ThreadChannel | null> {
  try {
    const thread = await channel.threads.create({
      name: `${REPORT_INTAKE_THREAD_NAME_PREFIX} ${reporter.user.username}`,
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      reason: `User-facing report intake thread opened by: ${reporter.user.tag}`,
      type: ChannelType.PrivateThread,
    });

    try {
      await thread.setInvitable(false, 'Keep report intake thread private');
    } catch (error) {
      console.warn(
        `Failed to set invitable=false for report intake thread ${thread.id} (continuing):`,
        error
      );
    }

    return thread;
  } catch (error) {
    console.error('Failed to create report intake thread:', error);
    return null;
  }
}

export async function activateReportIntakeThread(
  deps: ThreadDependencies,
  thread: ThreadChannel,
  reporter: GuildMember,
  reportIntakeId?: string,
  mode?: 'resume' | 'resume_staged'
): Promise<boolean> {
  try {
    const membership = mode
      ? await thread.members.fetch({ member: reporter.id, force: true }).catch(() => null)
      : null;
    if (membership?.id !== reporter.id) await thread.members.add(reporter.id);
    await deps.addCaseResponderMembers(reporter.guild, thread, [reporter.id]);
    // Staged opening cards are durably scheduled before admission.
    if (mode === 'resume_staged') return true;

    if (reportIntakeId && deps.reporterPresentation) {
      try {
        if (await deps.reporterPresentation.reconcile(reportIntakeId)) return true;
      } catch (error) {
        // The opening card is scheduled with the intake, before reporter admission.
        console.warn('Report card delivery deferred:', error);
        return true;
      }
    }
    if (mode === 'resume' && (await hasLegacyReportWelcome(deps, thread))) return true;
    const components = reportIntakeId
      ? [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(buildReportIntakeThreadCloseCustomId(reportIntakeId))
              .setLabel('Close Report')
              .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
              .setCustomId(buildReportIntakeAdminActionsCustomId(reportIntakeId))
              .setLabel('Admin Actions')
              .setStyle(ButtonStyle.Primary)
          ),
        ]
      : [];

    await thread.send({
      content: buildReportIntakeThreadMessage(),
      nonce: thread.id,
      enforceNonce: true,
      ...(components.length ? { components } : {}),
      allowedMentions: {
        parse: [],
        users: [reporter.id],
        roles: [],
        repliedUser: false,
      },
    });

    return true;
  } catch (error) {
    console.error(`Failed to activate report intake thread ${thread.id}:`, error);
    return false;
  }
}

async function hasLegacyReportWelcome(
  deps: ThreadDependencies,
  thread: ThreadChannel
): Promise<boolean> {
  if (!deps.client.user) throw new Error('Report welcome author unavailable');
  const existing = await findAuthoredReportMessage(
    thread,
    deps.client.user.id,
    (message) =>
      message.channelId === thread.id && message.content === buildReportIntakeThreadMessage(),
    new Date(0)
  );
  if (existing) return true;
  // Sending can automatically reopen an archived thread; resume must preserve its closure.
  if ((await thread.fetch(true)).archived) throw new Error('Report intake thread is archived');
  return false;
}
