import {
  selectCaseReviews,
  type CaseReview,
  type CaseReviewFacts,
  type CaseReviewReason,
} from '@drasil/application';
import type { ModerationInboxItem, ModerationInboxItemKind } from '@drasil/contracts';
import { unifiedReviewHref } from './inboxLocation';

interface Guild {
  readonly id: string;
  readonly name: string;
  readonly icon?: string | null;
}

interface ServerInbox {
  readonly guild: Guild;
  readonly data: {
    readonly items: readonly ModerationInboxItem[];
    readonly cases: readonly CaseReviewFacts[];
  };
}

export interface ReviewRow {
  readonly guild: Guild;
  readonly href: string;
  readonly subject: string;
  readonly kind: string;
  readonly reason: string;
  readonly urgent: boolean;
  readonly timestamp: string | null;
}

const itemKinds = {
  case: 'Case',
  observed_alert: 'Alert',
  submitted_report: 'Report',
  support_attention: 'Support',
  report_attention: 'Report',
  pending_screening: 'Screening',
} satisfies Record<ModerationInboxItemKind, string>;

const caseReasons = {
  protection: 'Protection failed',
  contact: 'Member contact failed',
  delivery: 'Delivery failed',
  record: 'Case update failed',
  evidence_thread: 'Evidence thread unavailable',
  kick: 'Kick failed',
  restriction_unconfirmed: 'Restriction unconfirmed',
  check_delivery: 'Check delivery failed',
  check_failed: 'Check failed',
  check_expired: 'Check expired',
  trap_alert: 'Trap alert',
  reply: 'Member replied',
  evidence: 'New evidence',
  decision: 'Decision due',
  trap_review: 'Review security check',
  overdue: 'Overdue access review',
  scheduled: 'Review scheduled',
  waiting: 'Waiting for review',
} satisfies Record<CaseReviewReason, string>;

const responseReasons = {
  ...caseReasons,
  acknowledged: 'Acknowledged, response incomplete',
  kick_unknown: 'Kick outcome unknown',
};

function attentionReason(item: ModerationInboxItem): string {
  const metadata = item.sourceMetadata;
  if (metadata?.attentionCleanupPending) return 'Acknowledged, cleanup pending';
  if (metadata?.identityReview) return 'Confirm report target';
  if (metadata?.responseIssue) return responseReasons[metadata.responseIssue];
  switch (item.kind) {
    case 'report_attention':
      return 'Reporter follow-up';
    case 'support_attention':
      return metadata?.subtype === 'quarantine_breach' ? 'Quarantine breach' : 'Support reply';
    case 'pending_screening':
      return 'Screening overdue';
    case 'submitted_report':
      return 'Report submitted';
    default:
      return 'Alert to review';
  }
}

// Non-case inbox items are already due when surfaced. Treat a breach as a protection
// failure and thread activity as a reply, keeping the same ordering as Discord.

function attentionTiming(item: ModerationInboxItem, now: number) {
  const at = Date.parse(item.sourceMetadata?.eventAt ?? item.updatedAt ?? item.createdAt ?? '');
  const dueAt = Number.isFinite(at) ? Math.min(at, now) : now;

  return { dueAt, activityAt: Number.isFinite(at) ? dueAt : undefined };
}

function attentionFacts(item: ModerationInboxItem, now: number): CaseReviewFacts {
  const { dueAt, activityAt } = attentionTiming(item, now);

  const base = { id: item.id, dueAt };
  const metadata = item.sourceMetadata;
  if (metadata?.attentionCleanupPending || metadata?.identityReview) return base;
  const issue = metadata?.responseIssue;
  if (issue && issue !== 'acknowledged')
    return { ...base, failure: issue === 'kick_unknown' ? 'kick' : issue };
  if (metadata?.subtype === 'quarantine_breach') return { ...base, failure: 'protection' };
  if (item.kind === 'support_attention' || item.kind === 'report_attention')
    return { ...base, activity: 'reply', activityAt };
  return base;
}

interface Candidate extends CaseReviewFacts {
  readonly guild: Guild;
  readonly item: ModerationInboxItem;
}

function project(
  { item: candidate, reason, dueAt }: CaseReview<Candidate>,
  start: number
): ReviewRow {
  const { guild, item } = candidate;
  return {
    guild,
    href: unifiedReviewHref(guild.id, item.id, start),
    subject: item.subject.displayLabel,
    kind: itemKinds[item.kind],
    reason: item.kind === 'case' ? caseReasons[reason] : attentionReason(item),
    urgent: Boolean(candidate.failure),
    timestamp:
      reason === 'scheduled' || reason === 'waiting'
        ? new Date(dueAt).toISOString()
        : candidate.activityAt !== undefined
          ? new Date(candidate.activityAt).toISOString()
          : (item.updatedAt ?? item.createdAt),
  };
}

export function rankInboxes(servers: readonly ServerInbox[], now: number, start = 0) {
  const candidates: Candidate[] = [];
  for (const { guild, data } of servers) {
    const cases = new Map(data.cases.map((facts) => [facts.id, facts]));
    for (const item of data.items) {
      if (item.guildId !== guild.id) continue;
      // A concurrent close can leave a mirror after the case stopped being reviewable.
      const facts = item.kind === 'case' ? cases.get(item.sourceId) : attentionFacts(item, now);
      if (!facts) continue;
      candidates.push({ ...facts, id: `${guild.id}/${item.id}`, guild, item });
    }
  }
  const { actionable, waiting } = selectCaseReviews(candidates, now);
  const row = (review: CaseReview<Candidate>) => project(review, start);
  return { actionable: actionable.map(row), waiting: waiting.map(row) };
}
