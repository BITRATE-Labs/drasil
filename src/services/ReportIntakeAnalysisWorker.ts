import { retainModeratorReview, reviewCandidate } from '../utils/reportAnalysisReview';
import { IReportIntakeHandoffService } from './ReportIntakeHandoffService';
import { activeReportEvidence } from '../utils/reportIntakeEvidence';
import { awaitReportLookup } from './ReportMemberDirectory';
import type { ReportAnalysisOutcome } from '@drasil/application';
import { inject, injectable, optional } from 'inversify';
import { IConfigService } from '../config/ConfigService';
import { TYPES } from '../di/symbols';
import { IReportIntakeRepository } from '../repositories/ReportIntakeRepository';
import { processingMetadata } from '../repositories/reportIntakeProcessing';
import { type ReportAnalysisClaim } from '../repositories/types';
import { getReportIntakeSettings } from '../utils/reportIntakeSettings';
import { IReportIntakeAgentService } from './ReportIntakeAgentService';

const POLL_MS = 5_000;
const MAX_CLAIMS = 5;
const LEASE_MS = 30_000;
const HEARTBEAT_MS = 10_000;
const DEADLINE = Symbol('investigation deadline');

export interface IReportIntakeAnalysisWorker {
  start(): void;
  stop(): void;
  processPending(limit?: number): Promise<number>;
}

function confirmationTimeout(
  analysis: ReturnType<typeof processingMetadata>['analysis']
): ReportAnalysisOutcome {
  return {
    kind: 'admin_review',
    reason: 'confirmation_timeout',
    candidates: [],
    coverage: analysis.outcome?.coverage ?? { kind: 'unavailable', reason: 'transport' },
    includedEvidenceIds: analysis.outcome?.includedEvidenceIds ?? [],
    excludedEvidenceIds: analysis.outcome?.excludedEvidenceIds ?? [],
  };
}

@injectable()
export class ReportIntakeAnalysisWorker implements IReportIntakeAnalysisWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private processing: Promise<number> | null = null;
  private owned: AbortController | null = null;
  private stopped = false;
  private presenting: Promise<number> | null = null;

  constructor(
    @inject(TYPES.ReportIntakeRepository) private repository: IReportIntakeRepository,
    @inject(TYPES.ConfigService) private config: IConfigService,
    @inject(TYPES.ReportIntakeAgentService) private agent: IReportIntakeAgentService,
    @inject(TYPES.ReportIntakeHandoffService)
    @optional()
    private handoff?: IReportIntakeHandoffService
  ) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const poll = (): void => {
      void this.processPending().catch(() => console.warn('Report intake analysis unavailable.'));
    };
    poll();
    this.timer = setInterval(poll, POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.owned?.abort();
  }

  async processPending(limit = MAX_CLAIMS): Promise<number> {
    if (this.processing) return this.processing;
    if (this.stopped) return 0;
    if (!this.presenting && this.handoff) {
      this.presenting = this.handoff
        .deliverPending(1)
        .catch(() => 0)
        .finally(() => {
          this.presenting = null;
        });
    }
    const processing = this.drain(Math.min(MAX_CLAIMS, Math.max(0, Math.floor(limit))));
    this.processing = processing;
    try {
      return await processing;
    } finally {
      if (this.processing === processing) this.processing = null;
    }
  }

  private async enabled(claim: ReportAnalysisClaim): Promise<boolean> {
    const config = await this.config.getServerConfig(claim.intake.server_id, {
      forceRefresh: true,
      failOnReadError: true,
    });
    return getReportIntakeSettings(config.settings).stagedEnabled;
  }

  // Stop and abort can change while a repository or configuration read is in flight.
  private running(signal?: AbortSignal): boolean {
    return !signal?.aborted && !this.stopped;
  }

  private async drain(limit: number): Promise<number> {
    let processed = 0;
    while (this.running() && processed < limit) {
      const claim = await this.repository.claimAnalysis(new Date(), LEASE_MS);
      if (!claim || this.stopped) break;
      await this.processClaim(claim);
      processed++;
    }
    return processed;
  }

  private maintainLease(
    claim: ReportAnalysisClaim,
    controller: AbortController
  ): ReturnType<typeof setInterval> {
    let renewing = false;
    const heartbeat = setInterval(() => {
      if (renewing || controller.signal.aborted) return;
      renewing = true;
      void (async (): Promise<void> => {
        if (
          !(await this.enabled(claim)) ||
          !(await this.repository.renewAnalysisLease(claim, new Date(), LEASE_MS))
        )
          controller.abort();
      })()
        .catch(() => controller.abort())
        .finally(() => {
          renewing = false;
        });
    }, HEARTBEAT_MS);
    heartbeat.unref();
    return heartbeat;
  }

  private async analyze(
    claim: ReportAnalysisClaim,
    controller: AbortController
  ): Promise<ReportAnalysisOutcome | null> {
    try {
      if (Date.now() >= claim.deadline.getTime()) controller.abort(DEADLINE);
      controller.signal.throwIfAborted();
      const outcome = await awaitReportLookup(
        this.agent.analyze({
          claim,
          signal: controller.signal,
          reserveModelAttempt: async () => {
            if (!this.running(controller.signal) || !(await this.enabled(claim))) return false;
            if (controller.signal.aborted) return false;
            const reserved = await this.repository.reserveModelAttempt(claim, new Date());
            return reserved && this.running(controller.signal);
          },
        }),
        controller.signal
      );
      if (Date.now() >= claim.deadline.getTime()) controller.abort(DEADLINE);
      controller.signal.throwIfAborted();
      return outcome;
    } catch {
      if (controller.signal.aborted && controller.signal.reason !== DEADLINE) return null;
      return {
        kind: 'admin_review',
        reason: 'provider_failure',
        candidates: [],
        coverage: { kind: 'unavailable', reason: 'transport' },
        includedEvidenceIds: [],
        excludedEvidenceIds: activeReportEvidence(
          claim.intake,
          await this.repository.listEvidence(claim.intake.id)
        ).map((row) => row.id),
      };
    }
  }

  private cancelled(controller: AbortController): boolean {
    return this.stopped || (controller.signal.aborted && controller.signal.reason !== DEADLINE);
  }

  private async processClaim(claim: ReportAnalysisClaim): Promise<void> {
    const controller = new AbortController();
    this.owned = controller;
    const heartbeat = this.maintainLease(claim, controller);
    const deadline =
      claim.kind === 'analyze'
        ? setTimeout(
            () => controller.abort(DEADLINE),
            Math.max(0, claim.deadline.getTime() - Date.now())
          )
        : null;
    try {
      if (!(await this.enabled(claim)) || this.stopped) return;
      const { analysis } = processingMetadata(claim.intake);
      let outcome =
        claim.kind === 'confirmation_timeout'
          ? confirmationTimeout(analysis)
          : await this.analyze(claim, controller);
      if (!outcome) return;
      if (this.cancelled(controller) || !(await this.enabled(claim))) return;
      if (this.cancelled(controller)) return;
      if (
        claim.kind === 'analyze' &&
        outcome.kind === 'confirm' &&
        Date.now() >= claim.deadline.getTime()
      )
        outcome = reviewCandidate(outcome, 'provider_failure');
      outcome = retainModeratorReview(claim.intake, analysis, outcome);
      await this.repository.completeAnalysis(claim, outcome, new Date());
    } finally {
      clearInterval(heartbeat);
      if (deadline) clearTimeout(deadline);
      if (this.owned === controller) this.owned = null;
    }
  }
}
