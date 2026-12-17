import { Message, ThreadChannel } from 'discord.js';
import { VerificationEvent } from '../../repositories/types';
import { getReportAiSettings, type ReportAttachmentMetadata } from '../../utils/reportAiSettings';
import {
  buildSpoilerImageAttachmentFileResult,
  messageAttachmentsToReportMetadata,
  selectEligibleMessageReportImageAttachments,
} from '../../utils/reportAttachments';
import type { NotificationDependencies } from './dependencies';
import type { MirroredThreadImageFileResult } from './contracts';

const DISCORD_MESSAGE_CONTENT_MAX_LENGTH = 2000;

const MIRRORED_THREAD_MESSAGE_CONTENT_MAX_LENGTH = 1200;

const MIRRORED_THREAD_MESSAGE_ATTACHMENT_LIMIT = 5;

const MIRRORED_THREAD_MESSAGE_TRUNCATION_NOTICE =
  '\n\n[Support-check reply mirror truncated to fit Discord message limits.]';

export async function mirrorVerificationThreadMessageToEvidenceThread(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent,
  message: Message
): Promise<boolean> {
  if (!verificationEvent.private_evidence_thread_id) {
    return false;
  }
  if (verificationEvent.private_evidence_thread_id === message.channelId) {
    return false;
  }

  try {
    const channel = await deps.client.channels
      .fetch(verificationEvent.private_evidence_thread_id)
      .catch(() => null);
    const send = (channel as { send?: unknown } | null)?.send;
    if (typeof send !== 'function') {
      return false;
    }

    const imageFiles = await buildMirroredThreadImageFiles(deps, verificationEvent, message);
    await (channel as { send: ThreadChannel['send'] }).send({
      content: formatVerificationThreadMessageMirror(message, imageFiles.copiedAttachmentIds),
      ...(imageFiles.files.length ? { files: imageFiles.files } : {}),
      allowedMentions: deps.presentationBuilder.createAdminAllowedMentions(),
    });
    return true;
  } catch (error) {
    console.warn(
      `Failed to mirror verification thread message ${message.id} to private evidence thread ${verificationEvent.private_evidence_thread_id}:`,
      error
    );
    return false;
  }
}

function formatVerificationThreadMessageMirror(
  message: Message,
  copiedImageIds: Set<string>
): string {
  const authorTag = message.author.tag;
  const lines = [
    `Support-check reply from <@${message.author.id}> (${authorTag}).`,
    `Source: ${message.url}`,
    '',
    formatMirroredMessageContent(message.content),
  ];

  const attachments = messageAttachmentsToReportMetadata(message).slice(
    0,
    MIRRORED_THREAD_MESSAGE_ATTACHMENT_LIMIT
  );
  if (attachments.length > 0) {
    lines.push(
      '',
      'Attachments:',
      ...attachments.map((attachment) => formatMirroredAttachmentLine(attachment, copiedImageIds))
    );
    if (message.attachments.size > attachments.length) {
      lines.push(`- ${message.attachments.size - attachments.length} more attachment(s) omitted.`);
    }
  }

  return enforceMirroredThreadMessageLimit(lines.join('\n'));
}

async function buildMirroredThreadImageFiles(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent,
  message: Message
): Promise<MirroredThreadImageFileResult> {
  if (message.attachments.size === 0) {
    return { files: [], copiedAttachmentIds: new Set() };
  }

  try {
    const serverConfig = await deps.configService.getServerConfig(verificationEvent.server_id);
    const attachments = selectEligibleMessageReportImageAttachments(
      message,
      getReportAiSettings(serverConfig.settings)
    );
    return await buildSpoilerImageAttachmentFileResult(attachments, { logger: console });
  } catch (error) {
    console.warn(
      `Failed to prepare spoilered support-check image attachments for verification event ${verificationEvent.id}:`,
      error
    );
    return { files: [], copiedAttachmentIds: new Set() };
  }
}

function formatMirroredAttachmentLine(
  attachment: ReportAttachmentMetadata,
  copiedImageIds: Set<string>
): string {
  const name = attachment.name ?? attachment.id ?? 'attachment';
  if (attachment.id && copiedImageIds.has(attachment.id)) {
    return `- ${name} (copied below as a spoilered image)`;
  }

  return `- ${name}: ${attachment.url ?? 'no URL available'}`;
}

function formatMirroredMessageContent(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) {
    return '_No text content._';
  }

  const safeContent = truncateMirroredMessageContent(trimmed).replace(/```/g, "''' ");
  return `\`\`\`\n${safeContent}\n\`\`\``;
}

function truncateMirroredMessageContent(content: string): string {
  if (content.length <= MIRRORED_THREAD_MESSAGE_CONTENT_MAX_LENGTH) {
    return content;
  }

  return `${content.slice(0, MIRRORED_THREAD_MESSAGE_CONTENT_MAX_LENGTH - 3)}...`;
}

function enforceMirroredThreadMessageLimit(content: string): string {
  if (content.length <= DISCORD_MESSAGE_CONTENT_MAX_LENGTH) {
    return content;
  }

  const maxPrefixLength =
    DISCORD_MESSAGE_CONTENT_MAX_LENGTH - MIRRORED_THREAD_MESSAGE_TRUNCATION_NOTICE.length;
  if (maxPrefixLength <= 0) {
    return content.slice(0, DISCORD_MESSAGE_CONTENT_MAX_LENGTH);
  }

  return `${content.slice(0, maxPrefixLength)}${MIRRORED_THREAD_MESSAGE_TRUNCATION_NOTICE}`;
}
