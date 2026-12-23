import {
  MAX_REPORT_ATTEMPTS,
  UNSETTLED_OUTCOMES,
  type CaseAutoDismissal,
  type CaseAutoDismissalClaim,
  type CaseAutoDismissalOutcome,
  type ICaseAutoDismissalRepository,
  type PendingCaseActivityFacts,
  type UnreportedCaseAutoDismissal,
} from '../../repositories/CaseAutoDismissalRepository';
import { VerificationStatus, type VerificationEvent } from '../../repositories/types';
import { InMemoryVerificationEventRepository } from './inMemoryVerifications';
import { lastActivityAt, readStaleWarning } from '../../services/staleCaseDismissal/policy';

type MutableDismissal = { -readonly [K in keyof CaseAutoDismissal]: CaseAutoDismissal[K] };

export class SeededVerificationEvents extends InMemoryVerificationEventRepository {
  seed(...events: VerificationEvent[]): void {
    this.events.push(...events.map((event) => ({ ...event })));
  }

  replace(id: string, patch: Partial<VerificationEvent>): void {
    const index = this.events.findIndex((event) => event.id === id);
    this.events[index] = { ...this.events[index], ...patch };
  }

  all(): VerificationEvent[] {
    return this.events.map((event) => ({ ...event }));
  }
}

const NO_FACTS: Omit<PendingCaseActivityFacts, 'attemptInFlight' | 'latestAttemptActivityAt'> = {
  latestHumanActionAt: null,
  latestDetectionAt: null,
  activeActionRequest: false,
  activeMessageDeletion: false,
  pendingChallenge: false,
  compromisedSnapshot: false,
};

/** Mirrors the Postgres claim: one row per case epoch, never repeated, never concurrent. */
export class InMemoryCaseAutoDismissalRepository implements ICaseAutoDismissalRepository {
  readonly records: MutableDismissal[] = [];
  readonly facts = new Map<string, Partial<PendingCaseActivityFacts>>();
  private idCounter = 0;

  constructor(private readonly cases: SeededVerificationEvents) {}

  async findPendingCaseFacts(
    serverId: string,
    _now: Date,
    userId?: string
  ): Promise<Map<string, PendingCaseActivityFacts>> {
    const pending = this.cases
      .all()
      .filter(
        (event) =>
          event.server_id === serverId &&
          event.status === VerificationStatus.PENDING &&
          (userId === undefined || event.user_id === userId)
      );
    return new Map(
      pending.map((event) => {
        const attempts = this.records.filter(
          (record) =>
            record.verification_event_id === event.id &&
            record.case_revision === event.case_revision
        );
        const latest = Math.max(...attempts.map((record) => record.last_activity_at.getTime()));
        return [
          event.id,
          {
            ...NO_FACTS,
            attemptInFlight: attempts.some((record) => record.status === 'started'),
            latestAttemptActivityAt: attempts.length ? new Date(latest) : null,
            ...this.facts.get(event.id),
          },
        ];
      })
    );
  }

  private blockingWork(caseId: string): boolean {
    const facts = this.facts.get(caseId);
    return Boolean(
      facts?.activeActionRequest ||
      facts?.activeMessageDeletion ||
      facts?.pendingChallenge ||
      facts?.compromisedSnapshot
    );
  }

  async claim(input: CaseAutoDismissalClaim): Promise<CaseAutoDismissal[] | null> {
    const pending = this.cases
      .all()
      .filter(
        (event) =>
          event.server_id === input.serverId &&
          event.user_id === input.userId &&
          event.status === VerificationStatus.PENDING
      );
    const blocked = input.cases.some((entry) => {
      const current = pending.find((event) => event.id === entry.id);
      return (
        current?.case_revision !== entry.revision ||
        this.activityChanged(current, entry) ||
        this.blockingWork(entry.id) ||
        this.records.some(
          (record) =>
            record.verification_event_id === entry.id &&
            record.case_revision === entry.revision &&
            (record.status === 'started' ||
              record.last_activity_at.getTime() >= entry.lastActivityAt.getTime())
        )
      );
    });
    if (blocked || pending.length !== input.cases.length) return null;
    const created = input.cases.map((entry) => ({
      id: `dismissal-${++this.idCounter}`,
      server_id: input.serverId,
      user_id: input.userId,
      verification_event_id: entry.id,
      case_revision: entry.revision,
      last_activity_at: entry.lastActivityAt,
      warned_at: entry.warnedAt,
      warning_exception: entry.warningException,
      status: 'started' as const,
      outcome: null,
      detail: {},
      started_at: input.startedAt,
      completed_at: null,
      reported_at: null,
      report_attempts: 0,
    }));
    this.records.push(...created);
    return created.map((record) => ({ ...record }));
  }

  // Mirrors the claim lock: activity that bypasses the revision still voids the claim.
  private activityChanged(
    event: VerificationEvent,
    entry: CaseAutoDismissalClaim['cases'][number]
  ): boolean {
    const activity = lastActivityAt(event, {
      ...NO_FACTS,
      attemptInFlight: false,
      latestAttemptActivityAt: null,
      ...this.facts.get(event.id),
    });
    const warning = readStaleWarning(event);
    if (activity.getTime() > entry.lastActivityAt.getTime()) return true;
    if (warning?.activityAt.getTime() !== entry.lastActivityAt.getTime())
      return entry.warnedAt !== null;
    // An unwarned claim is void once a warning for this activity exists.
    return warning.warnedAt.getTime() !== entry.warnedAt?.getTime();
  }

  async complete(
    ids: readonly string[],
    outcome: CaseAutoDismissalOutcome,
    detail: Record<string, unknown>,
    completedAt: Date
  ): Promise<void> {
    for (const record of this.records)
      if (ids.includes(record.id) && record.status === 'started')
        Object.assign(record, { status: 'completed', outcome, detail, completed_at: completedAt });
  }

  async release(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      const index = this.records.findIndex(
        (record) => record.id === id && record.status === 'started'
      );
      if (index >= 0) this.records.splice(index, 1);
    }
  }

  async expireInterrupted(
    serverId: string,
    startedBefore: Date,
    completedAt: Date
  ): Promise<number> {
    const expired = this.records.filter(
      (record) =>
        record.server_id === serverId &&
        record.status === 'started' &&
        record.started_at.getTime() <= startedBefore.getTime()
    );
    for (const record of expired)
      Object.assign(record, {
        status: 'completed',
        outcome: 'unknown',
        detail: { interrupted: true },
        completed_at: completedAt,
      });
    return expired.length;
  }

  async findUnreported(serverId: string): Promise<UnreportedCaseAutoDismissal[]> {
    const cases = this.cases.all();
    return this.records
      .filter(
        (record) =>
          record.server_id === serverId &&
          record.reported_at === null &&
          (record.report_attempts < MAX_REPORT_ATTEMPTS ||
            UNSETTLED_OUTCOMES.some((outcome) => outcome === record.outcome)) &&
          record.status === 'completed'
      )
      .map((record) => ({
        ...record,
        verification_events: cases.find(
          (event) => event.id === record.verification_event_id
        ) as VerificationEvent,
      }));
  }

  async beginReport(ids: readonly string[]): Promise<void> {
    this.adjustReportAttempts(ids, 1);
  }

  async releaseReport(ids: readonly string[]): Promise<void> {
    this.adjustReportAttempts(ids, -1);
  }

  private adjustReportAttempts(ids: readonly string[], change: number): void {
    for (const record of this.records)
      if (ids.includes(record.id) && record.reported_at === null) record.report_attempts += change;
  }

  async markReported(ids: readonly string[], reportedAt: Date): Promise<void> {
    for (const record of this.records)
      if (ids.includes(record.id) && record.reported_at === null) record.reported_at = reportedAt;
  }
}
