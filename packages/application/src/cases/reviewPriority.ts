export type CaseReviewFailure =
  | 'protection'
  | 'contact'
  | 'delivery'
  | 'record'
  | 'evidence_thread'
  | 'kick'
  | 'restriction_unconfirmed'
  | 'check_delivery'
  | 'check_failed'
  | 'check_expired'
  | 'trap_alert';

/** Times are UTC milliseconds. Callers supply only pending, reviewable cases. */
export interface CaseReviewFacts {
  readonly id: string;
  readonly dueAt: number;
  readonly failure?: CaseReviewFailure;
  readonly needsTrapReview?: boolean;
  readonly activity?: 'reply' | 'evidence';
  readonly activityAt?: number;
  readonly olderRestriction?: boolean;
  readonly reviewAfter?: number;
  readonly ownerId?: string;
}

export type CaseReviewReason =
  | CaseReviewFailure
  | 'reply'
  | 'evidence'
  | 'decision'
  | 'trap_review'
  | 'overdue'
  | 'scheduled'
  | 'waiting';

export interface CaseReview<T extends CaseReviewFacts = CaseReviewFacts> {
  readonly item: T;
  readonly reason: CaseReviewReason;
  readonly dueAt: number;
}

function reviewReason(item: CaseReviewFacts, dueAt: number, now: number): CaseReviewReason {
  if (item.failure) return item.failure;
  if (item.activity) return item.activity;
  if (item.needsTrapReview) return 'trap_review';
  if (dueAt > now) return item.reviewAfter === undefined ? 'waiting' : 'scheduled';
  return item.olderRestriction ? 'overdue' : 'decision';
}

function priority({ item, reason }: CaseReview): number {
  if (item.failure) return 0;
  if (item.activity) return 1;
  if (reason === 'decision' || reason === 'trap_review' || item.reviewAfter !== undefined) return 2;
  return 3;
}

function byDeadline(a: CaseReview, b: CaseReview): number {
  return a.dueAt - b.dueAt || a.item.id.localeCompare(b.item.id);
}

function byPriority(a: CaseReview, b: CaseReview): number {
  const rank = priority(a);
  return (
    rank - priority(b) ||
    (rank === 1 ? (b.item.activityAt ?? 0) - (a.item.activityAt ?? 0) : 0) ||
    byDeadline(a, b)
  );
}

/** A scheduled review can move a deadline, never suppress a failure or new evidence. */
export function selectCaseReviews<T extends CaseReviewFacts>(
  cases: readonly T[],
  now: number
): { actionable: CaseReview<T>[]; waiting: CaseReview<T>[] } {
  const actionable: CaseReview<T>[] = [];
  const waiting: CaseReview<T>[] = [];
  for (const item of cases) {
    const dueAt = item.reviewAfter ?? item.dueAt;
    const reason = reviewReason(item, dueAt, now);
    const group = reason === 'scheduled' || reason === 'waiting' ? waiting : actionable;
    group.push({ item, reason, dueAt });
  }
  actionable.sort(byPriority);
  waiting.sort(byDeadline);
  return { actionable, waiting };
}
