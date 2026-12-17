import { metadataToRecord } from '../../utils/metadataRecord';
import {
  readAutomaticModerationResponse,
  formatAutomaticModerationResponse,
} from '@drasil/application';
import { EmbedBuilder, GuildMember, Message, ThreadChannel } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import {
  CaptchaChallenge,
  DetectionEvent,
  DetectionType,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import {
  isAdvertisingReview,
  isDetectionEventExcludedFromAccounting,
} from '../../utils/detectionEventAccounting';
import { formatDiscordUserIdentity } from '../../utils/discordUserIdentity';
import {
  formatSignalField,
  formatSuspiciousDetectionHistory,
  formatUserReport,
  formatSuspiciousDetectionTrigger,
  addOptionalAnalysisFields,
  formatCaseThreadsFieldValue,
  formatDetectionTypeLabel,
  formatDetectionSignalPhrase,
  formatAccountingSuffix,
  formatObservedDetectionTrigger,
} from './detectionDetails';
import {
  CASE_COLOR_PENDING,
  CASE_COLOR_VERIFIED,
  CASE_COLOR_BANNED,
  CASE_COLOR_WARNING,
  CASE_COLOR_CLOSED,
  RESOLUTION_FIELD_NAME,
  MODERATION_ACTION_WARNING_FIELD_NAME,
  THREAD_ANALYSIS_FIELD_NAME,
  truncateEmbedFieldValue,
} from './fields';
import {
  getVerificationResolutionPresentation,
  formatHandledDescription,
  upsertLatestResolutionField,
} from './resolution';
import { upsertPendingMembershipField } from './membership';
import {
  formatVerificationActionFailureFieldValue,
  formatRoleQuarantineFieldValue,
  formatCaseStaffRoutingWarningFieldValue,
} from './failureDetails';
import { getThreadAnalysisMetadata, formatThreadAnalysisFieldValue } from './analysis';
import { upsertCaptchaChallengePresentation } from './updates';

function caseColor(verificationEvent: VerificationEvent): number {
  let embedColor = CASE_COLOR_PENDING;
  if (verificationEvent.status === VerificationStatus.VERIFIED) {
    embedColor = CASE_COLOR_VERIFIED;
  } else if (verificationEvent.status === VerificationStatus.BANNED) {
    embedColor = CASE_COLOR_BANNED;
  } else if (verificationEvent.status === VerificationStatus.KICKED) {
    embedColor = CASE_COLOR_WARNING;
  } else if (verificationEvent.status === VerificationStatus.CLOSED_NO_ACTION) {
    embedColor = CASE_COLOR_CLOSED;
  }
  return embedColor;
}

function addCaseDetails(
  embed: EmbedBuilder,
  member: GuildMember,
  verificationEvent: VerificationEvent
): void {
  const actionFailureFieldValue = formatVerificationActionFailureFieldValue(
    verificationEvent.metadata
  );
  if (actionFailureFieldValue) {
    embed.addFields({
      name: MODERATION_ACTION_WARNING_FIELD_NAME,
      value: actionFailureFieldValue,
      inline: false,
    });
  }

  const roleQuarantineFieldValue = formatRoleQuarantineFieldValue(verificationEvent.metadata);
  if (roleQuarantineFieldValue) {
    embed.addFields({
      name: 'Role Quarantine',
      value: roleQuarantineFieldValue,
      inline: false,
    });
  }

  const caseStaffWarningFieldValue = formatCaseStaffRoutingWarningFieldValue(
    verificationEvent.metadata
  );
  if (caseStaffWarningFieldValue) {
    embed.addFields({
      name: 'Case Staff Routing Warning',
      value: caseStaffWarningFieldValue,
      inline: false,
    });
  }

  const caseThreadsFieldValue = formatCaseThreadsFieldValue(member, verificationEvent);
  if (caseThreadsFieldValue) {
    embed.addFields({
      name: 'Case Threads',
      value: caseThreadsFieldValue,
      inline: false,
    });
  }
}

function caseDescription(
  member: GuildMember,
  verificationEvent: VerificationEvent,
  resolved: boolean,
  isUserReport: boolean,
  countedDetectionEvents: DetectionEvent[]
): string {
  return resolved
    ? formatHandledDescription(member.id, verificationEvent)
    : isUserReport
      ? `<@${member.id}> has an open case awaiting moderator review.`
      : countedDetectionEvents.length > 1
        ? `<@${member.id}> has been flagged as suspicious ${countedDetectionEvents.length} times.`
        : `<@${member.id}> has been flagged as suspicious.`;
}

export function createSuspiciousUserEmbed(
  member: GuildMember,
  detectionResult: DetectionResult,
  verificationEvent: VerificationEvent,
  detectionEvents: DetectionEvent[],
  sourceMessage?: Message,
  captchaChallenge?: CaptchaChallenge | null
): EmbedBuilder {
  const accountCreatedAt = new Date(member.user.createdTimestamp);
  const joinedServerAt = member.joinedAt;
  const accountCreatedTimestamp = Math.floor(accountCreatedAt.getTime() / 1000);
  const joinedServerTimestamp = joinedServerAt ? Math.floor(joinedServerAt.getTime() / 1000) : 0;
  const accountCreatedFormatted = `<t:${accountCreatedTimestamp}:F> (<t:${accountCreatedTimestamp}:R>)`;
  const joinedServerFormatted = joinedServerAt
    ? `<t:${joinedServerTimestamp}:F> (<t:${joinedServerTimestamp}:R>)`
    : 'Unknown';

  const isUserReport = detectionResult.triggerSource === DetectionType.USER_REPORT;
  const signalField = formatSignalField(detectionResult);

  const reasonsFormatted = detectionResult.reasons.map((reason) => `• ${reason}`).join('\n');
  const countedDetectionEvents = detectionEvents.filter(
    (event) => !isDetectionEventExcludedFromAccounting(event)
  );
  const detectionEventsNewestFirst = [...detectionEvents].sort(
    (a, b) => new Date(b.detected_at).getTime() - new Date(a.detected_at).getTime()
  );
  const detectionHistory = formatSuspiciousDetectionHistory(detectionEvents, member.guild.id);

  const embedColor = caseColor(verificationEvent);
  const resolutionPresentation = getVerificationResolutionPresentation(verificationEvent);
  const embed = new EmbedBuilder()
    .setColor(embedColor)
    .setTitle(
      resolutionPresentation?.title ?? getPendingCaseTitle(detectionResult, verificationEvent)
    )
    .setDescription(
      caseDescription(
        member,
        verificationEvent,
        Boolean(resolutionPresentation),
        isUserReport,
        countedDetectionEvents
      )
    )
    .setThumbnail(member.user.displayAvatarURL())
    .addFields(
      ...(resolutionPresentation
        ? [
            {
              name: RESOLUTION_FIELD_NAME,
              value: resolutionPresentation.fieldValue,
              inline: false,
            },
          ]
        : []),
      {
        name: 'User',
        value: formatDiscordUserIdentity(member, { includeSnowflake: false }),
        inline: false,
      },
      { name: 'User ID', value: member.id, inline: true },
      { name: 'Account Created', value: accountCreatedFormatted, inline: false },
      { name: 'Joined Server', value: joinedServerFormatted, inline: false },
      ...(isUserReport
        ? [
            {
              name: 'Report',
              value: formatUserReport(detectionResult, detectionEvents, member.guild.id),
              inline: false,
            },
          ]
        : [
            signalField,
            {
              name: 'Trigger',
              value: formatSuspiciousDetectionTrigger(detectionResult, sourceMessage),
              inline: false,
            },
            {
              name: 'Reasons',
              value: reasonsFormatted || 'No specific reason provided',
              inline: false,
            },
          ])
    )
    .setTimestamp();

  upsertPendingMembershipField(embed, verificationEvent);
  upsertLatestResolutionField(embed, verificationEvent);
  addOptionalAnalysisFields(embed, detectionResult, detectionEventsNewestFirst);

  addCaseDetails(embed, member, verificationEvent);
  if (detectionHistory && (!isUserReport || detectionEvents.length > 1)) {
    embed.addFields({ name: 'Detection History', value: detectionHistory, inline: false });
  }

  const persistedThreadAnalysis = getThreadAnalysisMetadata(verificationEvent.metadata);
  if (persistedThreadAnalysis?.latestAnalysis) {
    embed.addFields({
      name: THREAD_ANALYSIS_FIELD_NAME,
      value: formatThreadAnalysisFieldValue(persistedThreadAnalysis.latestAnalysis),
      inline: false,
    });
  }

  if (captchaChallenge !== undefined) {
    upsertCaptchaChallengePresentation(embed, captchaChallenge);
  }

  return embed;
}

function observedDescription(
  member: GuildMember,
  reviewOnly: boolean,
  isUserReport: boolean
): string {
  return reviewOnly
    ? `Check <@${member.id}>'s offer against the advertising rule. No case was opened.`
    : isUserReport
      ? `<@${member.id}> was reported by a user. No case was opened automatically.`
      : `Drasil observed suspicious activity from <@${member.id}>. No case was opened automatically.`;
}

export function createObservedDetectionEmbed(
  member: GuildMember,
  detectionResult: DetectionResult,
  detectionEvents: DetectionEvent[],
  sourceMessage?: Message
): EmbedBuilder {
  const accountCreatedAt = new Date(member.user.createdTimestamp);
  const accountCreatedTimestamp = Math.floor(accountCreatedAt.getTime() / 1000);
  const joinedServerTimestamp = member.joinedAt
    ? Math.floor(member.joinedAt.getTime() / 1000)
    : null;
  const isUserReport = detectionResult.triggerSource === DetectionType.USER_REPORT;
  const signalField = formatSignalField(detectionResult);
  const reasonsFormatted = detectionResult.reasons.map((reason) => `• ${reason}`).join('\n');
  const currentEvent = detectionEvents.find(
    (event) => event.id === detectionResult.detectionEventId
  );
  const reviewOnly = !!currentEvent && isAdvertisingReview(currentEvent);
  const recentEvents = detectionEvents.filter((event) => !isAdvertisingReview(event)).slice(0, 5);
  const detectionHistory = recentEvents
    .map((event) => {
      const timestamp = Math.floor(new Date(event.detected_at).getTime() / 1000);
      return `• <t:${timestamp}:R>: ${formatDetectionTypeLabel(event.detection_type)} (${formatDetectionSignalPhrase(event)})${formatAccountingSuffix(event)}`;
    })
    .join('\n');

  const embed = new EmbedBuilder()
    .setColor(0xffc107)
    .setTitle(reviewOnly ? 'Review advertising' : 'Suspicious Activity Observed')
    .setDescription(observedDescription(member, reviewOnly, isUserReport))
    .setThumbnail(member.user.displayAvatarURL())
    .addFields(
      {
        name: 'User',
        value: formatDiscordUserIdentity(member, { includeSnowflake: false }),
        inline: false,
      },
      { name: 'User ID', value: member.id, inline: true },
      {
        name: 'Account Created',
        value: `<t:${accountCreatedTimestamp}:F> (<t:${accountCreatedTimestamp}:R>)`,
        inline: false,
      },
      {
        name: 'Joined Server',
        value: joinedServerTimestamp
          ? `<t:${joinedServerTimestamp}:F> (<t:${joinedServerTimestamp}:R>)`
          : 'Unknown',
        inline: false,
      },
      ...(isUserReport
        ? [
            {
              name: 'Report',
              value: formatUserReport(detectionResult, detectionEvents, member.guild.id),
            },
          ]
        : [
            ...(reviewOnly ? [] : [signalField]),
            {
              name: 'Trigger',
              value: truncateEmbedFieldValue(
                formatObservedDetectionTrigger(detectionResult, sourceMessage)
              ),
            },
            {
              name: 'Reasons',
              value: truncateEmbedFieldValue(reasonsFormatted || 'No specific reason provided'),
            },
          ])
    )
    .setTimestamp();

  const response = readAutomaticModerationResponse(currentEvent?.metadata);
  if (response) {
    embed.setTitle('Automatic Response Needs Review');
    embed.setDescription(formatAutomaticModerationResponse(response));
  }
  if (!reviewOnly) addOptionalAnalysisFields(embed, detectionResult, detectionEvents);

  if (detectionHistory && (!isUserReport || detectionEvents.length > 1)) {
    embed.addFields({
      name: 'Recent Detection History',
      value: truncateEmbedFieldValue(detectionHistory),
    });
  }

  return embed;
}

function getPendingCaseTitle(
  detectionResult: DetectionResult,
  verificationEvent?: VerificationEvent
): string {
  const metadata = metadataToRecord(verificationEvent?.metadata);
  if (metadata.case_origin === 'observed_alert') {
    return 'Moderation Case Opened';
  }

  if (detectionResult.triggerSource === DetectionType.USER_REPORT) {
    return 'Moderation Case Opened';
  }

  if (detectionResult.triggerSource === DetectionType.ADMIN_CASE) {
    return 'Admin Review Case Opened';
  }

  return 'Suspicious User Detected';
}

export function createReportIntakeStartedEmbed(
  reporter: GuildMember,
  thread: ThreadChannel
): EmbedBuilder {
  const accountCreatedTimestamp = Math.floor(reporter.user.createdTimestamp / 1000);
  const joinedServerTimestamp = reporter.joinedAt
    ? Math.floor(reporter.joinedAt.getTime() / 1000)
    : null;
  const avatarUrl =
    typeof reporter.user.displayAvatarURL === 'function'
      ? reporter.user.displayAvatarURL()
      : typeof reporter.displayAvatarURL === 'function'
        ? reporter.displayAvatarURL()
        : null;

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('Report thread opened')
    .setDescription(
      `<@${reporter.id}> opened a private report thread. No report was submitted when the thread opened.`
    )
    .addFields(
      {
        name: 'Reporter',
        value: formatDiscordUserIdentity(reporter, { includeSnowflake: false }),
        inline: false,
      },
      {
        name: 'Report Thread',
        value: `[Open thread](${thread.url}) (${thread.id})`,
        inline: false,
      },
      {
        name: 'Reporter Account Created',
        value: `<t:${accountCreatedTimestamp}:F> (<t:${accountCreatedTimestamp}:R>)`,
        inline: false,
      },
      {
        name: 'Reporter Joined Server',
        value: joinedServerTimestamp
          ? `<t:${joinedServerTimestamp}:F> (<t:${joinedServerTimestamp}:R>)`
          : 'Unknown',
        inline: false,
      }
    )
    .setTimestamp();

  if (avatarUrl) {
    embed.setThumbnail(avatarUrl);
  }

  return embed;
}
