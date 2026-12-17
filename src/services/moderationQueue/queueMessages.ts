import { metadataToRecord } from '../../utils/metadataRecord';
import { isAdvertisingReview } from '../../utils/detectionEventAccounting';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, Message } from 'discord.js';
import {
  DetectionEvent,
  DetectionType,
  ModerationQueueItem,
  ServerMember,
  VerificationEvent,
} from '../../repositories/types';
import {
  readAutomaticModerationResponse,
  formatAutomaticModerationResponse,
  formatCaseActionFailures,
  hasAutomaticResponseAttention,
} from '@drasil/application';
import type { QueueDependencies } from './dependencies';
import type { QueueMessagePayload } from './contracts';

export const QUEUE_ACK_CUSTOM_ID_PREFIX = 'queue:ack';

const DISCORD_EMBED_FIELD_MAX_LENGTH = 1024;

const QUEUE_PREVIEW_MAX_LENGTH = 700;

export function buildAcknowledgeCustomId(itemId: string): string {
  return `${QUEUE_ACK_CUSTOM_ID_PREFIX}:${itemId}`;
}

export function buildCaseMirrorPayload(
  deps: QueueDependencies,
  verificationEvent: VerificationEvent,
  includeBanAction: boolean
): QueueMessagePayload {
  const memberLeft =
    metadataToRecord(verificationEvent.metadata).membership_state === 'left_or_removed';
  const embed = new EmbedBuilder()
    .setColor(memberLeft ? 0xffc107 : 0xf97316)
    .setTitle(memberLeft ? 'Pending Case: Member Left Server' : 'Pending Moderation Case')
    .setDescription(
      memberLeft
        ? `<@${verificationEvent.user_id}> left or was removed while this case is still pending.`
        : `<@${verificationEvent.user_id}> has an open case awaiting moderator action.`
    )
    .addFields({
      name: 'Created',
      value: formatTimestamp(verificationEvent.created_at),
      inline: true,
    })
    .setTimestamp();

  const notificationUrl =
    verificationEvent.notification_channel_id && verificationEvent.notification_message_id
      ? `https://discord.com/channels/${verificationEvent.server_id}/${verificationEvent.notification_channel_id}/${verificationEvent.notification_message_id}`
      : null;
  if (notificationUrl) {
    embed.setURL(notificationUrl);
  }
  const actionRows = deps.presentationBuilder.createAdminNotificationActionRows(
    verificationEvent.user_id,
    {
      guildId: verificationEvent.server_id,
      verificationEventId: verificationEvent.id,
      verificationStatus: verificationEvent.status,
      caseKind: verificationEvent.case_kind,
      caseMembershipState: deps.presentationBuilder.getCaseMembershipState(verificationEvent),
      includeBanAction,
    }
  );
  const navigationButtons = [
    ...(
      [
        ['Support thread', verificationEvent.thread_id],
        ['Evidence thread', verificationEvent.private_evidence_thread_id],
      ] as const
    ).flatMap(([label, threadId]) =>
      threadId
        ? [
            new ButtonBuilder()
              .setLabel(label)
              .setStyle(ButtonStyle.Link)
              .setURL(`https://discord.com/channels/${verificationEvent.server_id}/${threadId}`),
          ]
        : []
    ),
    ...actionRows.slice(1).flatMap((row) => row.components),
  ];

  if (memberLeft) {
    embed.addFields({
      name: 'Membership',
      value:
        'Use Ban by ID if moderation should continue, or Close No Action if no action is needed.',
      inline: false,
    });
  }

  const failureSummary = formatCaseActionFailures(verificationEvent.metadata);
  if (failureSummary) embed.addFields({ name: 'Response incomplete', value: failureSummary });

  return {
    allowedMentions: { parse: [] },
    embeds: [embed],
    components: [
      ...(notificationUrl
        ? [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setLabel('View case')
                .setStyle(ButtonStyle.Link)
                .setURL(notificationUrl)
            ),
          ]
        : []),
      ...(navigationButtons.length
        ? [new ActionRowBuilder<ButtonBuilder>().addComponents(...navigationButtons)]
        : []),
      actionRows[0],
    ],
  };
}

function automaticResponsePayload(
  deps: QueueDependencies,
  detectionEvent: DetectionEvent,
  includeBanAction: boolean,
  itemId: string,
  response: NonNullable<ReturnType<typeof readAutomaticModerationResponse>>
): QueueMessagePayload {
  return {
    allowedMentions: { parse: [] },
    embeds: [
      new EmbedBuilder()
        .setColor(0xffc107)
        .setTitle('Automatic Response Needs Review')
        .setDescription(
          `<@${detectionEvent.user_id}>: ${formatAutomaticModerationResponse(response)}`
        )
        .addFields({
          name: 'Failures',
          value:
            response.failures.map((failure) => failure.step).join(', ') ||
            'Response pending confirmation.',
        }),
    ],
    components: [
      ...(response.attention === 'required'
        ? [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setCustomId(buildAcknowledgeCustomId(itemId))
                .setLabel('Acknowledge')
                .setStyle(ButtonStyle.Secondary)
            ),
          ]
        : []),
      ...(response.action === 'kick'
        ? [
            deps.presentationBuilder.createAutomaticResponseCloseRow(
              detectionEvent.user_id,
              detectionEvent.id
            ),
          ]
        : deps.presentationBuilder.createObservedActionRows(
            detectionEvent.user_id,
            detectionEvent.id,
            detectionEvent.server_id ?? undefined,
            { includeBanAction, closeResponse: true }
          )),
    ],
  };
}

export function buildObservedAlertPayload(
  deps: QueueDependencies,
  detectionEvent: DetectionEvent,
  includeBanAction: boolean,
  itemId: string
): QueueMessagePayload {
  const response = readAutomaticModerationResponse(detectionEvent.metadata);
  if (response && hasAutomaticResponseAttention(detectionEvent.metadata)) {
    return automaticResponsePayload(deps, detectionEvent, includeBanAction, itemId, response);
  }
  const detectedAt = new Date(detectionEvent.detected_at);
  const advertising = isAdvertisingReview(detectionEvent);
  const embed = new EmbedBuilder()
    .setColor(0xffc107)
    .setTitle(advertising ? 'Review advertising' : 'Observed Alert Pending Review')
    .setDescription(
      advertising
        ? `Check <@${detectionEvent.user_id}>'s offer against the advertising rule. No case was opened.`
        : `<@${detectionEvent.user_id}> has an un-actioned observed suspicious alert.`
    )
    .addFields(
      {
        name: 'User',
        value: `<@${detectionEvent.user_id}> (\`${detectionEvent.user_id}\`)`,
        inline: false,
      },
      { name: 'Detection', value: `\`${detectionEvent.id}\``, inline: false },
      ...(advertising
        ? []
        : [
            { name: 'Type', value: `\`${detectionEvent.detection_type}\``, inline: true },
            {
              name: 'Confidence',
              value: `${Math.round(detectionEvent.confidence * 100)}%`,
              inline: true,
            },
          ]),
      { name: 'Detected', value: formatTimestamp(detectedAt), inline: true },
      {
        name: 'Reasons',
        value: truncateField(
          detectionEvent.reasons.length
            ? detectionEvent.reasons.map((reason) => `- ${reason}`).join('\n')
            : 'No specific reason provided.'
        ),
        inline: false,
      }
    )
    .setTimestamp();

  const metadata = metadataToRecord(detectionEvent.metadata);
  const observedNotificationLink = formatMessageLink(
    detectionEvent.server_id,
    typeof metadata.observed_notification_channel_id === 'string'
      ? metadata.observed_notification_channel_id
      : null,
    typeof metadata.observed_notification_message_id === 'string'
      ? metadata.observed_notification_message_id
      : null
  );
  if (observedNotificationLink) {
    embed.addFields({
      name: 'Observed Notification',
      value: observedNotificationLink,
      inline: false,
    });
  }

  return {
    allowedMentions: { parse: [] },
    embeds: [embed],
    components: deps.presentationBuilder.createObservedActionRows(
      detectionEvent.user_id,
      detectionEvent.id,
      detectionEvent.server_id ?? undefined,
      {
        includeBanAction,
        kind: detectionEvent.detection_type === DetectionType.USER_REPORT ? 'report' : 'alert',
      }
    ),
  };
}

export function buildAttentionPayload(input: {
  item: ModerationQueueItem;
  content?: string;
  title: string;
  description: string;
  subjectFieldName: string;
  subjectFieldValue: string;
  sourceThreadId: string;
  message: Message;
}): QueueMessagePayload {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(input.title)
    .setDescription(input.description)
    .addFields(
      { name: input.subjectFieldName, value: input.subjectFieldValue, inline: false },
      { name: 'Thread', value: `<#${input.sourceThreadId}>`, inline: false },
      { name: 'Latest Message', value: `[Open message](${input.message.url})`, inline: false },
      {
        name: 'Preview',
        value: truncateField(input.message.content.trim() || '(no text content)'),
        inline: false,
      }
    )
    .setTimestamp();

  return {
    content: input.content,
    allowedMentions: { parse: [], roles: readRoleIdsFromContent(input.content) },
    embeds: [embed],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(buildAcknowledgeCustomId(input.item.id))
          .setLabel('Acknowledge')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setLabel('Open Thread')
          .setStyle(ButtonStyle.Link)
          .setURL(input.message.url)
      ),
    ],
  };
}

export function buildPendingScreeningPayload(
  member: ServerMember,
  thresholdDays: number,
  now: Date
): QueueMessagePayload {
  const pendingSince = member.discord_member_pending_since;
  const pendingDays = pendingSince
    ? Math.floor((now.getTime() - pendingSince.getTime()) / (24 * 60 * 60 * 1000))
    : null;
  const embed = new EmbedBuilder()
    .setColor(0xffc107)
    .setTitle('Long-Pending Discord Screening')
    .setDescription(
      `<@${member.user_id}> has been pending Discord membership screening/onboarding longer than the configured threshold.`
    )
    .addFields(
      {
        name: 'User',
        value: `<@${member.user_id}> (\`${member.user_id}\`)`,
        inline: false,
      },
      {
        name: 'Pending Since',
        value: formatTimestamp(pendingSince),
        inline: true,
      },
      {
        name: 'Age',
        value:
          pendingDays === null ? 'Unknown' : `${pendingDays} day${pendingDays === 1 ? '' : 's'}`,
        inline: true,
      },
      {
        name: 'Threshold',
        value: `${thresholdDays} day${thresholdDays === 1 ? '' : 's'}`,
        inline: true,
      },
      {
        name: 'Recommended Action',
        value:
          'Review Discord membership screening/onboarding state. This item remains until screening clears or the member leaves.',
        inline: false,
      }
    )
    .setTimestamp(now);

  return {
    allowedMentions: { parse: [] },
    embeds: [embed],
    components: [],
  };
}

export function hasObservedAction(detectionEvent: DetectionEvent): boolean {
  const metadata = metadataToRecord(detectionEvent.metadata);
  return typeof metadata.observed_action === 'string';
}

export function hasObservedNotification(detectionEvent: DetectionEvent): boolean {
  const metadata = metadataToRecord(detectionEvent.metadata);
  return (
    typeof metadata.observed_notification_channel_id === 'string' &&
    typeof metadata.observed_notification_message_id === 'string'
  );
}

export function formatAttentionPing(roleId: string | null): string | undefined {
  return roleId ? `<@&${roleId}>` : undefined;
}

function readRoleIdsFromContent(content?: string): string[] {
  if (!content) {
    return [];
  }
  return [...content.matchAll(/<@&(\d+)>/g)].map((match) => match[1]);
}

function formatMessageLink(
  guildId: string | null,
  channelId: string | null,
  messageId: string | null
): string | null {
  if (!guildId || !channelId || !messageId) {
    return null;
  }

  return `[Open message](https://discord.com/channels/${guildId}/${channelId}/${messageId})`;
}

function formatTimestamp(value: Date | string | null): string {
  if (!value) {
    return 'Unknown';
  }

  const timestamp = Math.floor(new Date(value).getTime() / 1000);
  return `<t:${timestamp}:F> (<t:${timestamp}:R>)`;
}

function truncateField(value: string): string {
  const maxLength = Math.min(DISCORD_EMBED_FIELD_MAX_LENGTH, QUEUE_PREVIEW_MAX_LENGTH);
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength - 24)}\n... (truncated)`;
}

export function toJson(value: Record<string, unknown>): ModerationQueueItem['metadata'] {
  return value as ModerationQueueItem['metadata'];
}
