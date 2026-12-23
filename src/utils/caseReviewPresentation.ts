import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { CaseReviewReason } from '@drasil/application';
import type { VerificationEvent } from '../repositories/types';
import {
  CASE_REVIEW_DIGEST_NEXT_CUSTOM_ID,
  CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID,
} from './caseReviewDigestCustomIds';
import { trapReview, type CaseReviews, type PendingReview } from './caseReviewQueue';
import { buildAdminCaseDetailUrl, buildAdminModerationInboxUrl } from './publicWebLinks';

const MAX_VISIBLE_CASES = 3;
export const MESSAGE_LIMIT = 1900;

const TRAP_REVIEW_INSTRUCTION = 'Review the trap role and linked evidence before deciding access.';
const reviewCopy: Record<CaseReviewReason, [string, string]> = {
  restriction_unconfirmed: [
    'Restriction unconfirmed',
    'Check current access now and reapply restrictions if needed.',
  ],
  check_failed: [
    'Security check failed',
    'Review the failed attempts and the case before deciding access.',
  ],
  check_expired: [
    'Security check expired',
    'Review the case and decide whether to retry before restoring access.',
  ],
  check_delivery: [
    'Security check delivery failed',
    'Check delivery status and review the case before deciding access.',
  ],
  trap_alert: ['Trap-role check needs staff · Staff alert failed', TRAP_REVIEW_INSTRUCTION],
  trap_review: ['Trap-role check needs staff', TRAP_REVIEW_INSTRUCTION],
  protection: [
    'Restriction incomplete',
    'Check permissions and repair the case to protect the server.',
  ],
  contact: ['Case thread failed', 'Repair the thread so the member can reply.'],
  delivery: ['Notification failed', 'Refresh the case to notify staff.'],
  evidence_thread: ['Evidence thread failed', 'Check staff channel access and retry delivery.'],
  record: ['Case update failed', 'Check the case and logs before acting.'],
  kick: ['Kick needs review', 'Check membership and the audit log before retrying.'],
  reply: ['Member replied', 'Read the reply before deciding whether to restore access.'],
  evidence: ['Evidence received', 'Check the new evidence before deciding access.'],
  decision: ['Decision due', 'Check the evidence and decide whether to lift the restriction.'],
  overdue: ['Access review due', 'Decide whether the restriction is still needed.'],
  scheduled: ['Review scheduled', 'Access and member reminders stay unchanged.'],
  waiting: ['Waiting', 'Review after the deadline or when new evidence arrives.'],
};

export function reviewTime(ms: number): string {
  return `<t:${Math.floor(ms / 1000)}:f>`;
}

export function reviewDescription(review: PendingReview): string {
  const { item, reason, dueAt } = review;
  const label = reviewCopy[reason][0];
  if (item.reviewAfter !== undefined) {
    const owner = item.ownerId ? `<@${item.ownerId}> · ` : '';
    return `${label} · ${owner}due ${reviewTime(dueAt)}`;
  }
  // An evidence ID establishes that a message exists, not when it arrived.
  if (item.failure || reason === 'evidence' || reason === 'trap_review') return label;
  return `${label} · ${reviewTime(item.activityAt ?? dueAt)}`;
}

// Select option descriptions are plain text. Mentions and Discord timestamps render only in messages.
export function reviewOptionDescription(
  review: PendingReview,
  labels: Map<string, string>
): string {
  const owner = review.item.ownerId;
  const date = review.item.reviewAfter ?? review.item.activityAt ?? review.dueAt;
  const when = new Date(date).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  return [
    reviewCopy[review.reason][0],
    (review.item.failure || review.reason === 'evidence' || review.reason === 'trap_review') &&
    !review.item.reviewAfter
      ? undefined
      : when,
    owner ? (labels.get(owner) ?? owner) : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function caseRoleDescription(event: VerificationEvent): string {
  return trapReview(event) === 'restriction_unconfirmed'
    ? reviewCopy.restriction_unconfirmed.join('. ')
    : 'Case role: applied while this case is open.';
}

export function reviewInstruction(review: PendingReview, retryOffered = false): string {
  if (review.item.departed)
    return 'Member left or was removed. Check the evidence and decide whether to close the case.';
  if (review.reason === 'check_delivery' && retryOffered)
    return 'Check the case thread and retry the security check when ready.';
  return reviewCopy[review.reason][1];
}

function discordUrl(guildId: string, ...ids: (string | null)[]): string | null {
  if (!ids.every((id) => id && /^[\w-]+$/.test(id))) return null;
  return 'https://discord.com/channels/' + [guildId, ...ids].join('/');
}

interface ReviewDestination {
  readonly url: string | null;
  readonly kind: 'reply' | 'evidence' | 'case' | 'fallback';
}

/** The staff notification first, then a case thread, then the web case page. */
function caseDestination(
  event: VerificationEvent,
  adminChannelId: string | null
): ReviewDestination {
  const guild = event.server_id;
  const admin = discordUrl(
    guild,
    event.notification_channel_id ?? adminChannelId,
    event.notification_message_id
  );
  const fallback =
    discordUrl(guild, event.private_evidence_thread_id) ?? discordUrl(guild, event.thread_id);
  if (admin) return { url: admin, kind: 'case' };
  if (fallback) return { url: fallback, kind: 'fallback' };
  return { url: buildAdminCaseDetailUrl(guild, event.id), kind: 'case' };
}

export function caseLink(event: VerificationEvent, adminChannelId: string | null): string | null {
  const { url } = caseDestination(event, adminChannelId);
  return url ? `[Open case](<${url}>)` : null;
}

function reviewDestination(
  review: PendingReview,
  adminChannelId: string | null
): ReviewDestination {
  const event: VerificationEvent = review.item.event;
  const thread = discordUrl(event.server_id, event.thread_id);
  const evidence = discordUrl(event.server_id, event.private_evidence_thread_id);
  if (review.reason === 'reply' && thread) return { url: thread, kind: 'reply' };
  if (review.reason === 'evidence' && evidence) return { url: evidence, kind: 'evidence' };
  return caseDestination(event, adminChannelId);
}

export function reviewLink(review: PendingReview, adminChannelId: string | null): string | null {
  const { url } = reviewDestination(review, adminChannelId);
  return url ? `[Open case](<${url}>)` : null;
}

const reviewLinkLabel = (kind: ReviewDestination['kind'], review: PendingReview): string => {
  const { item, reason } = review;
  let label = 'Open case';
  if (kind === 'reply') label = 'Read reply';
  else if (kind === 'evidence') label = 'Review new evidence';
  else if (kind === 'case' && !item.departed && (reason === 'decision' || reason === 'overdue'))
    label = 'Review access';
  return label;
};

const digestTiming = ({ item, reason, dueAt }: PendingReview): string | undefined => {
  if (item.reviewAfter !== undefined) return 'Due ' + reviewTime(dueAt);
  if (reason === 'evidence' || reason === 'reply') {
    return item.activityAt !== undefined ? reviewTime(item.activityAt) : undefined;
  }
  return !item.failure && reason !== 'trap_review' ? reviewTime(dueAt) : undefined;
};

function digestRow(review: PendingReview, adminChannelId: string): string {
  const { item, reason } = review;
  const { url, kind } = reviewDestination(review, adminChannelId);
  const parts = [`- <@${item.event.user_id}>`];
  if (kind !== 'evidence' || item.reviewAfter !== undefined) parts.push(reviewCopy[reason][0]);
  if (item.departed) parts.push('Left or removed');
  if (url) {
    const label = reviewLinkLabel(kind, review);
    parts.push(`[${label}](<${url}>)`);
  }
  if (item.ownerId) parts.push(`Owner <@${item.ownerId}>`);
  const timing = digestTiming(review);
  if (timing !== undefined) parts.push(timing);
  return parts.join(' · ');
}

function caseSummary(actionable: PendingReview[], waiting: number): string {
  const count = actionable.length;
  const older = actionable.filter(
    ({ reason, item }) => reason === 'overdue' && !item.ownerId
  ).length;
  const assigned = actionable.filter(
    ({ item, reason }) => item.ownerId && (reason === 'overdue' || reason === 'decision')
  ).length;
  const breakdown = [];
  if (older) breakdown.push(`${older} overdue access review${older === 1 ? '' : 's'}`);
  if (assigned) breakdown.push(`${assigned} assigned review${assigned === 1 ? '' : 's'} due`);
  return (
    `${count} ${count === 1 ? 'needs' : 'need'} review` +
    (breakdown.length ? ` (${breakdown.join(', ')})` : '') +
    (waiting ? ` · ${waiting} waiting` : '')
  );
}

function screeningLines(
  screeningIds: string[],
  thresholdDays: number,
  queueChannelId?: string
): string[] {
  const lines: string[] = [];
  const screeningCount = screeningIds.length;
  if (screeningCount) {
    const link =
      screeningCount > MAX_VISIBLE_CASES && queueChannelId ? ` · <#${queueChannelId}>` : '';
    lines.push(
      `Membership screening · ${screeningCount} member${screeningCount === 1 ? '' : 's'} pending for ${thresholdDays} day${thresholdDays === 1 ? '' : 's'} or more${link}`
    );
    if (!link) lines.push(screeningIds.map((id) => `<@${id}>`).join(' '));
  }
  return lines;
}

export function digestContent(input: {
  queueChannelId?: string;
  heading: string;
  reviews: CaseReviews;
  adminChannelId: string;
  screeningIds: string[];
  thresholdDays: number;
}): string {
  const {
    heading,
    reviews: { actionable, waiting },
    adminChannelId,
    screeningIds,
    thresholdDays,
  } = input;
  const lines = [heading, ...screeningLines(screeningIds, thresholdDays, input.queueChannelId)];
  if (actionable.length) {
    lines.splice(1, 0, caseSummary(actionable, waiting.length));
    let visible = 0;
    for (const review of actionable.slice(0, MAX_VISIBLE_CASES)) {
      const line = digestRow(review, adminChannelId);
      if (lines.join('\n').length + 1 + line.length > MESSAGE_LIMIT) break;
      lines.splice(2 + visible++, 0, line);
    }
  }
  return lines.join('\n');
}

/** Reserve the case lines and the screening fallback before fitting responder mentions. */
export function withDigestRoles(
  content: string,
  configured: string[]
): { content: string; roleIds: string[] } {
  const roleIds: string[] = [];
  let mentions = '';
  for (const id of configured) {
    const mention = ` <@&${id}>`;
    if (content.length + mentions.length + mention.length > MESSAGE_LIMIT) break;
    mentions += mention;
    roleIds.push(id);
  }
  const [heading, ...lines] = content.split('\n');
  return { content: [heading + mentions, ...lines].join('\n'), roleIds };
}

export function reviewButtons(
  guildId: string,
  hasActionable = true,
  hasCases = true
): ButtonBuilder[] {
  const buttons: ButtonBuilder[] = [];
  if (hasActionable)
    buttons.push(
      new ButtonBuilder()
        .setCustomId(CASE_REVIEW_DIGEST_NEXT_CUSTOM_ID)
        .setLabel('Review next')
        .setStyle(ButtonStyle.Primary)
    );
  if (hasCases)
    buttons.push(
      new ButtonBuilder()
        .setCustomId(CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID)
        .setLabel('Open queue')
        .setStyle(ButtonStyle.Secondary)
    );
  const url = buildAdminModerationInboxUrl(guildId);
  if (url)
    buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web Queue').setURL(url));
  return buttons;
}

export function reviewComponents(
  guildId: string,
  hasActionable = true,
  hasCases = true
): ActionRowBuilder<ButtonBuilder>[] {
  const buttons = reviewButtons(guildId, hasActionable, hasCases);
  return buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)] : [];
}
