import { GuildMember, Message } from 'discord.js';
import { VerificationEvent } from '../../repositories/types';
import {
  enforceDiscordMessageLimit,
  renderVerificationPromptTemplate,
  resolveVerificationPromptTemplate,
  VERIFICATION_PROMPT_TEMPLATE_SETTING_KEY,
} from '../../utils/verificationPromptTemplate';
import { DetectionResult } from '../DetectionOrchestrator';
import type { ThreadDependencies } from './dependencies';

export async function getInitialVerificationPrompt(
  deps: ThreadDependencies,
  member: GuildMember
): Promise<string> {
  const userMention = `<@${member.id}>`;

  try {
    const serverConfig = await deps.configService.getServerConfig(member.guild.id);
    const template = resolveVerificationPromptTemplate(
      serverConfig.settings[VERIFICATION_PROMPT_TEMPLATE_SETTING_KEY]
    );

    return renderVerificationPromptTemplate(template, {
      userMention,
      serverName: member.guild.name,
    });
  } catch (error) {
    console.warn(
      `Failed to load verification prompt template for guild ${member.guild.id}; using default:`,
      error
    );
    return renderVerificationPromptTemplate(resolveVerificationPromptTemplate(undefined), {
      userMention,
      serverName: member.guild.name,
    });
  }
}

export function buildReportReviewThreadMessage(
  member: GuildMember,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): string {
  const reasonLines = detectionResult.reasons.length
    ? detectionResult.reasons.map((reason) => `- ${reason}`)
    : ['- No reason provided.'];
  const contentLines = [
    `Review-only report opened for ${member.user.tag} (${member.id}).`,
    'No case was opened automatically. Do not add the reported user unless moderators decide to engage them.',
    '',
    'Report details:',
    ...reasonLines,
  ];

  if (detectionResult.triggerContent) {
    contentLines.push('', `Context: ${detectionResult.triggerContent}`);
  }
  if (sourceMessage?.url) {
    contentLines.push(`Source message: ${sourceMessage.url}`);
  }

  return enforceDiscordMessageLimit(contentLines.join('\n'));
}

export function buildPrivateEvidenceThreadMessage(
  member: GuildMember,
  verificationEvent: VerificationEvent,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): string {
  const sourceReportUrl = resolveSourceReportUrl(member.guild.id, detectionResult, sourceMessage);
  const links = [
    verificationEvent.thread_id
      ? `Case thread: https://discord.com/channels/${member.guild.id}/${verificationEvent.thread_id}`
      : null,
    sourceReportUrl ? `Source report: ${sourceReportUrl}` : null,
  ].filter((line): line is string => Boolean(line));

  return enforceDiscordMessageLimit(
    [
      `Admin-only evidence thread for <@${member.id}> (${member.id}).`,
      '',
      'Use this thread for staff notes or evidence that should stay separate from the user-facing case thread.',
      ...links,
    ]
      .filter((line): line is string => Boolean(line))
      .join('\n')
  );
}

export function buildObservedEvidenceThreadMessage(
  member: GuildMember,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): string {
  const sourceReportUrl = resolveSourceReportUrl(member.guild.id, detectionResult, sourceMessage);
  const links = [sourceReportUrl ? `Source report: ${sourceReportUrl}` : null].filter(
    (line): line is string => Boolean(line)
  );

  return enforceDiscordMessageLimit(
    [
      `Admin-only observed evidence thread for <@${member.id}> (${member.id}).`,
      '',
      'Use this thread for staff notes before deciding whether to open a case, restrict, dismiss, or ban.',
      ...links,
    ]
      .filter((line): line is string => Boolean(line))
      .join('\n')
  );
}

export function createNoMentionAllowedMentions(): {
  parse: [];
  users: [];
  roles: [];
  repliedUser: false;
} {
  return {
    parse: [],
    users: [],
    roles: [],
    repliedUser: false,
  };
}

export function buildReportIntakeThreadMessage(): string {
  return (
    'Describe what happened and who you want to report. Add a message link, screenshot, @mention, username, or user ID.\n\n' +
    "You'll confirm the person before submitting. To cancel, choose Close Report."
  );
}

function resolveSourceReportUrl(
  guildId: string,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): string | null {
  const reportThreadId = extractReportThreadId(
    [detectionResult.triggerContent, ...detectionResult.reasons].join('\n')
  );
  if (reportThreadId) {
    return `https://discord.com/channels/${guildId}/${reportThreadId}`;
  }

  return sourceMessage?.url ?? null;
}

function extractReportThreadId(text: string): string | null {
  return text.match(/Report thread ID: (\d{17,20})/)?.[1] ?? null;
}
