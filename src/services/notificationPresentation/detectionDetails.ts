import { metadataToRecord } from '../../utils/metadataRecord';
import { EmbedBuilder, codeBlock, GuildMember, inlineCode, Message } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import {
  DetectionEvent,
  DetectionType,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { isDetectionEventExcludedFromAccounting } from '../../utils/detectionEventAccounting';
import {
  formatGptDiagnosticFieldValue,
  formatReportAiFieldValue,
  findReportAiAnalysis,
} from './analysis';
import {
  formatActorReference,
  EMBED_FIELD_VALUE_MAX_LENGTH,
  formatConfidenceLabel,
  formatConfidencePhrase,
} from './fields';

export function addOptionalAnalysisFields(
  embed: EmbedBuilder,
  detectionResult: DetectionResult,
  detectionEvents: DetectionEvent[]
): void {
  const aiDiagnosticFieldValue = formatGptDiagnosticFieldValue(detectionResult);
  if (aiDiagnosticFieldValue) {
    embed.addFields({ name: 'Risk Analysis', value: aiDiagnosticFieldValue, inline: false });
  }

  const reportAiFieldValue = formatReportAiFieldValue(
    detectionResult.reportAiAnalysis ??
      findReportAiAnalysis(detectionEvents, detectionResult.detectionEventId)
  );
  if (reportAiFieldValue) {
    embed.addFields({ name: 'Report Triage', value: reportAiFieldValue, inline: false });
  }
}

export function formatSuspiciousDetectionHistory(
  detectionEvents: DetectionEvent[],
  guildId: string
): string {
  if (detectionEvents.length === 0) {
    return '';
  }

  const sortedEvents = [...detectionEvents].sort(
    (a, b) => new Date(b.detected_at).getTime() - new Date(a.detected_at).getTime()
  );
  const detectionHistory = sortedEvents
    .slice(0, 5)
    .map((event) => {
      const timestamp = Math.floor(new Date(event.detected_at).getTime() / 1000);
      let entry = `• <t:${timestamp}:R>: ${formatDetectionTypeLabel(event.detection_type)}`;
      if (event.message_id) {
        entry += ` - message: https://discord.com/channels/${guildId}/${event.channel_id}/${event.message_id}`;
      }
      entry += ` (${formatDetectionSignalPhrase(event)})`;
      entry += formatAccountingSuffix(event);
      return entry;
    })
    .join('\n');

  return sortedEvents.length > 5
    ? `${detectionHistory}\n\n*${sortedEvents.length - 5} more events not shown*`
    : detectionHistory;
}

function messageTrigger(
  prefix: string,
  detectionResult: DetectionResult,
  sourceMessage?: Message
): string {
  const safeContent = detectionResult.triggerContent
    ? `\`${detectionResult.triggerContent}\``
    : '`Message content unavailable`';
  const description = prefix + safeContent;
  return sourceMessage ? description + '\nMessage URL: ' + sourceMessage.url : description;
}

function administrativeTrigger(detectionResult: DetectionResult, observed: boolean): string | null {
  const { triggerSource, triggerContent } = detectionResult;
  switch (triggerSource) {
    case DetectionType.ADMIN_CASE:
      return (
        (observed ? 'Observed via admin-opened case: ' : 'Admin-opened case: ') +
        (triggerContent || 'Manual review')
      );
    case DetectionType.ADMIN_FLAG:
      return (
        (observed ? 'Observed via admin flag: ' : 'Admin flag: ') +
        (triggerContent || 'Manual flag')
      );
    case DetectionType.ROLE_INTAKE:
      return (
        (observed ? 'Observed via role intake: ' : 'Role intake: ') +
        (triggerContent || 'Role intake')
      );
    case DetectionType.HONEYPOT_ROLE:
      return (
        (observed ? 'Observed via honeypot role: ' : 'Honeypot role: ') +
        (triggerContent || 'Honeypot role assigned')
      );
    default:
      return null;
  }
}

export function formatObservedDetectionTrigger(
  detectionResult: DetectionResult,
  sourceMessage?: Message
): string {
  if (detectionResult.triggerSource === DetectionType.SUSPICIOUS_CONTENT) {
    return messageTrigger('Observed message: ', detectionResult, sourceMessage);
  }

  if (detectionResult.triggerSource === DetectionType.NEW_ACCOUNT) {
    return 'Observed upon joining server';
  }
  if (detectionResult.triggerSource === DetectionType.REJOIN_AFTER_KICK) {
    return 'Observed on rejoin after prior kick';
  }
  if (detectionResult.triggerSource === DetectionType.USER_REPORT) {
    return `Observed via user report: \`${detectionResult.triggerContent || 'No reason provided'}\``;
  }
  const administrative = administrativeTrigger(detectionResult, true);
  if (administrative) return administrative;
  if (detectionResult.triggerSource === DetectionType.GPT_ANALYSIS) {
    return `Observed via manual review: \`${detectionResult.triggerContent || 'Manual flag'}\``;
  }

  return 'Observed suspicious activity';
}

export function formatSuspiciousDetectionTrigger(
  detectionResult: DetectionResult,
  sourceMessage?: Message
): string {
  if (detectionResult.triggerSource === DetectionType.SUSPICIOUS_CONTENT) {
    return messageTrigger('Flagged for message: ', detectionResult, sourceMessage);
  }
  if (detectionResult.triggerSource === DetectionType.USER_REPORT) {
    const safeContent = detectionResult.triggerContent
      ? `\`${detectionResult.triggerContent}\``
      : '`No report reason provided`';
    return `Flagged via user report: ${safeContent}`;
  }
  const administrative = administrativeTrigger(detectionResult, false);
  if (administrative) return administrative;
  if (detectionResult.triggerSource === DetectionType.GPT_ANALYSIS) {
    const safeContent = detectionResult.triggerContent
      ? `\`${detectionResult.triggerContent}\``
      : '`Manual flag`';
    return `Flagged via manual review: ${safeContent}`;
  }
  if (detectionResult.triggerSource === DetectionType.NEW_ACCOUNT) {
    return 'Flagged upon joining server';
  }
  if (detectionResult.triggerSource === DetectionType.REJOIN_AFTER_KICK) {
    return 'Flagged on rejoin after prior kick';
  }

  return 'Flagged for suspicious activity';
}

export function formatAccountingSuffix(event: DetectionEvent): string {
  return isDetectionEventExcludedFromAccounting(event) ? ' - ignored for future accounting' : '';
}

export function formatDetectionTypeLabel(detectionType: DetectionType): string {
  switch (detectionType) {
    case DetectionType.MESSAGE_FREQUENCY:
      return 'message frequency';
    case DetectionType.SUSPICIOUS_CONTENT:
      return 'suspicious content';
    case DetectionType.GPT_ANALYSIS:
      return 'GPT analysis';
    case DetectionType.NEW_ACCOUNT:
      return 'new account';
    case DetectionType.REJOIN_AFTER_KICK:
      return 'rejoin after kick';
    case DetectionType.PATTERN_MATCH:
      return 'pattern match';
    case DetectionType.USER_REPORT:
      return 'user report';
    case DetectionType.ADMIN_CASE:
      return 'admin-opened case';
    case DetectionType.ADMIN_FLAG:
      return 'admin flag';
    case DetectionType.ROLE_INTAKE:
      return 'role intake';
    case DetectionType.HONEYPOT_ROLE:
      return 'honeypot role';
    default: {
      const exhaustive: never = detectionType;
      return String(exhaustive);
    }
  }
}

export function formatCaseThreadsFieldValue(
  member: GuildMember,
  verificationEvent: VerificationEvent
): string | null {
  const lines: string[] = [];
  const threadStatus =
    verificationEvent.status === VerificationStatus.VERIFIED ||
    verificationEvent.status === VerificationStatus.BANNED ||
    verificationEvent.status === VerificationStatus.KICKED ||
    verificationEvent.status === VerificationStatus.CLOSED_NO_ACTION
      ? `${verificationEvent.status}${
          verificationEvent.resolved_by
            ? ` by ${formatActorReference(verificationEvent.resolved_by)}`
            : ''
        }`
      : 'pending';

  if (verificationEvent.thread_id) {
    lines.push(
      `Verification/review thread: https://discord.com/channels/${member.guild.id}/${verificationEvent.thread_id} status: ${threadStatus}`
    );
  }

  if (verificationEvent.private_evidence_thread_id) {
    lines.push(
      `Admin evidence thread: https://discord.com/channels/${member.guild.id}/${verificationEvent.private_evidence_thread_id}`
    );
  }

  return lines.length > 0 ? lines.join('\n') : null;
}

function reportWithExcerpt(reportLine: string, reason: string): string {
  if (!reason) return reportLine;
  const multiline = /[\r\n]/.test(reason);
  const escapedReason = reason.replace(/[\\`]/g, '\\$&');
  const availableLength =
    EMBED_FIELD_VALUE_MAX_LENGTH - reportLine.length - 1 - (multiline ? 8 : 2);
  const excerpt =
    escapedReason.length <= availableLength
      ? escapedReason
      : `${escapedReason.slice(0, availableLength - 3).replace(/\\+$/, '')}...`;
  return `${reportLine}\n${multiline ? codeBlock(excerpt) : inlineCode(excerpt)}`;
}

export function formatUserReport(
  detectionResult: DetectionResult,
  detectionEvents: DetectionEvent[],
  guildId: string
): string {
  const event = detectionEvents.find(
    (candidate) => candidate.id === detectionResult.detectionEventId
  );
  const metadata = metadataToRecord(event?.metadata);
  const reporterId =
    typeof metadata.reporterId === 'string' && /^\d+$/.test(metadata.reporterId)
      ? metadata.reporterId
      : null;
  let reason =
    typeof metadata.reason === 'string' ? metadata.reason : detectionResult.triggerContent;
  let threadId: string | undefined;
  // Shipped intake events store routing details in the reason, before reporter context.
  if (
    metadata.source === 'report_intake' &&
    reason.startsWith('Report intake target confirmed by ')
  ) {
    const routingDetails = reason.split('\nReporter context: ')[0];
    threadId = routingDetails.match(/^Report thread ID: (\d+)\r?$/m)?.[1];
    reason = reason.match(/(?:^|\n)Reporter context: ([\s\S]*)$/)?.[1] ?? '';
  }
  const reportLine = `Reported by ${reporterId ? `<@${reporterId}>` : 'a user'}${threadId ? ` · [View report](https://discord.com/channels/${guildId}/${threadId})` : ''}`;
  return reportWithExcerpt(reportLine, reason);
}

export function formatSignalField(detectionResult: DetectionResult): {
  name: string;
  value: string;
  inline: true;
} {
  return {
    name: 'Detection Confidence',
    value: formatConfidenceLabel(detectionResult.confidence),
    inline: true,
  };
}

export function formatDetectionSignalPhrase(event: DetectionEvent): string {
  if (event.detection_type === DetectionType.USER_REPORT) {
    return 'report signal';
  }

  return formatConfidencePhrase(event.confidence);
}
