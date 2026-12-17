import { metadataToRecord } from '../../utils/metadataRecord';
import { formatReportIdentity } from '../../utils/reportIdentityPresentation';
import { buildReportIntakeAdminActionsCustomId } from '../../utils/reportIntakeAdminActions';
import { getCaseResponderSettings } from '../../utils/caseResponderSettings';
import { findAuthoredReportMessage } from '../../utils/reportPresentationDiscord';
import { canPresent, presentationMetadata } from '../../repositories/reportIntakeProcessing';
import {
  ActionRowBuilder,
  PermissionFlagsBits,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  Message,
  type PermissionsBitField,
  type Role,
} from 'discord.js';
import {
  type ModerationQueueItem,
  type ReportPresentationClaim,
  ModerationQueueItemType,
  ReportIntake,
  Server,
} from '../../repositories/types';
import { getModerationQueueSettings } from '../../utils/moderationQueueSettings';
import { projectReportIntakeState, type ReportAnalysisOutcome } from '@drasil/application';
import type { QueueDependencies } from './dependencies';
import type { ModerationQueueAttentionResult, QueueTextChannel } from './contracts';
import { toJson, buildAcknowledgeCustomId, formatAttentionPing } from './queueMessages';
import { isUnknownDiscordResource } from './delivery';

interface ReviewInput {
  intake: ReportIntake;
  outcome: ReportAnalysisOutcome;
  revision: number;
}

interface ReviewDestination {
  existing: ModerationQueueItem | null;
  oldMetadata: Record<string, unknown>;
  identity: Record<string, unknown>;
  marker: string;
  channel: QueueTextChannel | null;
  config: Server;
}

type Handoff = ReturnType<typeof presentationMetadata>['analysis']['handoff'];

interface ReviewDelivery {
  input: ReviewInput;
  claim: ReportPresentationClaim;
  current: ReportIntake;
  destination: ReviewDestination;
  handoff: Handoff;
}

interface ReviewContent {
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder>[];
  acknowledged: boolean;
}

function hasReviewAccess(permissions: Readonly<PermissionsBitField> | null): boolean {
  return !!permissions?.has([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.ReadMessageHistory,
  ]);
}

async function reviewDestination(
  deps: QueueDependencies,
  current: ReportIntake
): Promise<ReviewDestination | null> {
  const config = await deps.configService.getServerConfig(current.server_id, {
    forceRefresh: true,
    failOnReadError: true,
  });
  const existing =
    (await deps.moderationQueueRepository.listByReportIntake(current.id)).at(0) ??
    (current.thread_id
      ? await deps.moderationQueueRepository.findAttentionByThread(
          ModerationQueueItemType.REPORT_THREAD_ATTENTION,
          current.thread_id
        )
      : null);
  const oldMetadata = metadataToRecord(existing?.metadata);
  const identity = metadataToRecord(oldMetadata.identity_review);
  const marker = `Report intake ${current.id}`;
  const preferred =
    typeof identity.delivery_channel_id === 'string'
      ? identity.delivery_channel_id
      : (existing?.queue_channel_id ?? getModerationQueueSettings(config.settings).channelId);
  let channel = preferred ? await staffChannel(deps, preferred, config, 'report') : null;
  // An uncertain send must be reconciled in its original destination before falling back.
  if (!channel && identity.send_reserved === true && !existing?.queue_message_id) return null;
  if (!channel && config.admin_channel_id)
    channel = await staffChannel(deps, config.admin_channel_id, config, 'report');
  return { existing, oldMetadata, identity, marker, channel, config };
}

async function refreshReview(
  deps: QueueDependencies,
  id: string,
  input: ReviewInput
): Promise<ReportIntake | null> {
  const fresh = await deps.intakeRepository?.findById(id);
  if (
    !fresh ||
    !canPresent(fresh) ||
    fresh.evidence_revision !== input.revision ||
    !currentReportPresentation(fresh, input.intake)
  )
    return null;
  return fresh;
}

async function saveIdentityReview(
  deps: QueueDependencies,
  delivery: ReviewDelivery
): Promise<ModerationQueueItem | null> {
  const { input, current, destination, claim, handoff } = delivery;
  const { existing, oldMetadata, identity, marker, channel } = destination;
  const acknowledged = handoff.state === 'acknowledged';
  return deps.moderationQueueRepository.upsertIdentityReview(
    {
      serverId: current.server_id,
      userId: current.reporter_id,
      itemType: ModerationQueueItemType.REPORT_THREAD_ATTENTION,
      reportIntakeId: current.id,
      sourceThreadId: current.thread_id,
      lastSourceMessageId: existing?.last_source_message_id,
      lastNotifiedAt: existing?.last_notified_at,
      metadata: toJson({
        ...oldMetadata,
        reporter_delivery_only: false,
        identity_review: {
          ...identity,
          revision: input.revision,
          marker,
          reason:
            handoff.state === 'none'
              ? input.outcome.kind === 'admin_review'
                ? input.outcome.reason
                : 'ambiguous'
              : handoff.reason,
          outcome: input.outcome,
          acknowledged,
          ...(channel ? { delivery_channel_id: channel.id } : {}),
        },
      }),
    },
    claim
  );
}

async function findReviewMessage(
  clientUser: { id: string },
  channel: QueueTextChannel,
  item: ModerationQueueItem,
  identity: Record<string, unknown>,
  marker: string
): Promise<Message | null> {
  let message: Message | null = null;
  if (item.queue_message_id && item.queue_channel_id === channel.id) {
    try {
      message = await channel.messages.fetch(item.queue_message_id);
    } catch (error) {
      if (!isUnknownDiscordResource(error)) throw error;
    }
  }
  if (!message && identity.send_reserved === true)
    message = await findAuthoredReportMessage(
      channel,
      clientUser.id,
      marker,
      item.created_at ?? new Date(0)
    );
  return message;
}

function buildReviewContent(
  delivery: ReviewDelivery,
  item: ModerationQueueItem,
  fresh: ReportIntake
): ReviewContent {
  const {
    current,
    input,
    destination: { marker },
    handoff,
  } = delivery;
  const acknowledged = presentationMetadata(fresh).analysis.handoff.state === 'acknowledged';
  const embed = new EmbedBuilder()
    .setTitle('Report needs admin review')
    .setFooter({ text: marker })
    .setDescription(
      `Evidence saved. ${acknowledged ? 'Review acknowledged.' : 'Awaiting moderator review.'}`
    )
    .addFields(
      {
        name: 'Reason',
        value: (handoff.state === 'none' ? 'ambiguous' : handoff.reason).replace(/_/g, ' '),
      },
      { name: 'Evidence revision', value: String(input.revision) },
      ...(current.thread_id
        ? [
            {
              name: 'Evidence',
              value: `[Open report thread](https://discord.com/channels/${current.server_id}/${current.thread_id})`,
            },
          ]
        : [])
    );
  const submission = projectReportIntakeState(fresh).submission;
  if (submission)
    embed.addFields({
      name: 'Submission',
      value: `${submission.state.replace('_', ' ')}. Use Admin Actions to reconcile the recorded outcome. The selected target remains fixed.`,
    });
  if (input.outcome.kind === 'admin_review') {
    const candidates = input.outcome.candidates;
    const coverage = input.outcome.coverage;
    embed.addFields({
      name: 'Identity lookup',
      value: `${candidates.length} candidate${candidates.length === 1 ? '' : 's'}; ${coverage.kind.replace('_', ' ')} coverage${'memberCount' in coverage ? ` (${coverage.memberCount} members checked)` : ''}. Showing ${Math.min(5, candidates.length)}.`,
    });
    for (const [index, candidate] of candidates.slice(0, 5).entries())
      embed.addFields({ name: `Candidate ${index + 1}`, value: formatReportIdentity(candidate) });
  }
  const controls = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildReportIntakeAdminActionsCustomId(current.id))
      .setLabel('Admin Actions')
      .setStyle(ButtonStyle.Primary)
  );
  if (!acknowledged)
    controls.addComponents(
      new ButtonBuilder()
        .setCustomId(buildAcknowledgeCustomId(item.id))
        .setLabel('Acknowledge')
        .setStyle(ButtonStyle.Secondary)
    );
  const components = [controls];
  return { embed, components, acknowledged };
}

async function sendReview(
  deps: QueueDependencies,
  delivery: ReviewDelivery,
  channel: QueueTextChannel,
  item: ModerationQueueItem,
  content: ReviewContent
): Promise<Message | null> {
  const {
    input,
    current,
    destination: { existing, identity, config },
    claim,
    handoff,
  } = delivery;
  const { embed, components, acknowledged } = content;
  const ping =
    !existing?.queue_message_id &&
    (handoff.state === 'none' || handoff.state === 'pending') &&
    !acknowledged &&
    identity.send_reserved !== true;
  const reserved = await deps.moderationQueueRepository.upsertIdentityReview(
    {
      serverId: current.server_id,
      userId: current.reporter_id,
      itemType: ModerationQueueItemType.REPORT_THREAD_ATTENTION,
      reportIntakeId: current.id,
      sourceThreadId: current.thread_id,
      metadata: toJson({
        ...metadataToRecord(item.metadata),
        identity_review: {
          ...metadataToRecord(metadataToRecord(item.metadata).identity_review),
          send_reserved: true,
        },
      }),
    },
    claim
  );
  if (!reserved) return null;
  if (!(await refreshReview(deps, current.id, input))) return null;
  return channel.send({
    embeds: [embed],
    components,
    content: ping ? formatAttentionPing(config.admin_notification_role_id) : undefined,
    allowedMentions: {
      parse: [],
      roles: ping && config.admin_notification_role_id ? [config.admin_notification_role_id] : [],
    },
  });
}

async function deliverReview(
  deps: QueueDependencies,
  delivery: ReviewDelivery
): Promise<ModerationQueueAttentionResult> {
  const unavailable = { delivered: false, created: false };
  const {
    input,
    current,
    destination: { channel, existing, identity, marker },
    claim,
  } = delivery;
  const item = await saveIdentityReview(deps, delivery);
  if (!item || !channel || !deps.client.user) return unavailable;
  const existingMessage = await findReviewMessage(
    deps.client.user,
    channel,
    item,
    identity,
    marker
  );
  const fresh = await refreshReview(deps, current.id, input);
  if (!fresh) return unavailable;
  const content = buildReviewContent(delivery, item, fresh);
  const message = existingMessage
    ? await existingMessage.edit({
        embeds: [content.embed],
        components: content.components,
        allowedMentions: { parse: [] },
      })
    : await sendReview(deps, delivery, channel, item, content);
  if (!message) return unavailable;
  const saved = await deps.moderationQueueRepository.updateDiscordMessage(
    item.id,
    message.channelId,
    message.id,
    { ...claim }
  );
  if (!saved) throw new Error('Report review receipt was not saved');
  return {
    delivered: true,
    created: !existing,
    channelId: message.channelId,
    messageId: message.id,
  };
}

export async function upsertReportIdentityReview(
  deps: QueueDependencies,
  input: ReviewInput
): Promise<ModerationQueueAttentionResult> {
  const unavailable = { delivered: false, created: false };
  const lease = presentationMetadata(input.intake).analysis.presentation?.lease;
  if (!lease) return unavailable;
  const claim = { intake: input.intake, revision: input.revision, leaseToken: lease.token };
  const current = await deps.intakeRepository?.findById(input.intake.id);
  if (
    !current ||
    !canPresent(current) ||
    current.evidence_revision !== input.revision ||
    current.status !== 'needs_admin_confirmation' ||
    !currentReportPresentation(current, input.intake)
  )
    return unavailable;
  const destination = await reviewDestination(deps, current);
  if (!destination) return unavailable;
  const beforeSave = await refreshReview(deps, current.id, input);
  if (!beforeSave) return unavailable;
  const handoff = presentationMetadata(beforeSave).analysis.handoff;
  return deliverReview(deps, { input, current: beforeSave, claim, destination, handoff });
}

function currentReportPresentation(current: ReportIntake, expected: ReportIntake): boolean {
  const analysis = presentationMetadata(current).analysis;
  const lease = presentationMetadata(expected).analysis.presentation?.lease;
  return (
    analysis.handoff.state !== 'resolved' &&
    (!lease ||
      (analysis.presentation?.lease?.token === lease.token && new Date(lease.until) > new Date()))
  );
}

function reviewAudience(
  config: Server,
  roles: ReadonlyMap<string, Role>,
  purpose: 'report' | 'screening'
): { audience: (Role | undefined)[]; requireAll: boolean } | null {
  const explicitIds = new Set([
    ...getCaseResponderSettings(config.settings).roleIds,
    ...(config.admin_notification_role_id ? [config.admin_notification_role_id] : []),
  ]);
  if (purpose === 'screening' && !explicitIds.size) return null;
  const audience = explicitIds.size
    ? [...explicitIds].map((id) => roles.get(id))
    : [...roles.values()].filter(
        (role) =>
          role.permissions.has(PermissionFlagsBits.ManageGuild) ||
          role.permissions.has(PermissionFlagsBits.ModerateMembers)
      );
  return { audience, requireAll: explicitIds.size > 0 };
}

export async function staffChannel(
  deps: QueueDependencies,
  id: string,
  config: Server,
  purpose: 'report' | 'screening'
): Promise<QueueTextChannel | null> {
  const channel = await deps.client.channels.fetch(id).catch(() => null);
  if (
    !channel ||
    !('guildId' in channel) ||
    channel.guildId !== config.guild_id ||
    !('permissionsFor' in channel) ||
    !('send' in channel) ||
    !('messages' in channel) ||
    !deps.client.user
  )
    return null;
  const permissions = channel.permissionsFor(deps.client.user);
  if (
    !permissions?.has([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.EmbedLinks,
    ])
  )
    return null;
  const roles = await channel.guild.roles.fetch().catch(() => null);
  if (!roles) return null;
  const selection = reviewAudience(config, roles, purpose);
  if (!selection) return null;
  const { audience, requireAll } = selection;
  const canRead = (role: (typeof audience)[number]): boolean =>
    !!role && hasReviewAccess(channel.permissionsFor(role));
  // Explicit audiences must all be reachable; otherwise require one authorized staff role.
  if (!audience.length || !(requireAll ? audience.every(canRead) : audience.some(canRead)))
    return null;
  return channel as QueueTextChannel;
}
