import {
  readReporterPresentation,
  scheduleReporterChange,
} from '../../utils/reportIntakePresentationMetadata';
import { getReportIntakeSettings } from '../../utils/reportIntakeSettings';
import {
  analysisClaimChange,
  ANALYSIS_CLAIM_SCAN_LIMIT,
  canAnalyze,
  completeAnalysisChange,
  presentationClaimChange,
  reporterActionRequiresRollout,
  completePresentationChange,
  evidenceBatchChange,
  ownsAnalysis,
  reserveAnalysisChange,
} from '../../repositories/reportIntakeProcessing';
import { type ReportAnalysisOutcome } from '@drasil/application';
import { isDeepStrictEqual } from 'util';
import type { IServerRepository } from '../../repositories/ServerRepository';
import {
  isCompletedBanPresentationUpdate,
  type IReportIntakeRepository,
} from '../../repositories/ReportIntakeRepository';
import {
  type ReportEvidenceBatch,
  type ReportAnalysisClaim,
  type ReportPresentationClaim,
  type ReportPresentationResult,
  ReportIntake,
  ReportIntakeCreate,
  ReportIntakeEvidence,
  ReportIntakeEvidenceCreate,
  ReportIntakeStatus,
  ReportIntakeUpdate,
} from '../../repositories/types';

type TargetConfirmation = Parameters<IReportIntakeRepository['confirmTargetIfUnset']>[1];

export class InMemoryReportIntakeRepository implements IReportIntakeRepository {
  constructor(private serverRepository?: IServerRepository) {}

  private intakes: ReportIntake[] = [];
  private evidence: ReportIntakeEvidence[] = [];
  private intakeIdCounter = 0;
  private evidenceIdCounter = 0;
  private nextPresentationSource = 0;

  async recordEvidenceBatch(
    input: ReportEvidenceBatch
  ): Promise<'recorded' | 'duplicate' | 'stale' | 'closed'> {
    const intake = this.intakes.find((item) => item.id === input.intakeId);
    if (!intake) return 'closed';
    const server = await this.serverRepository?.findByGuildId(intake.server_id);
    const result = evidenceBatchChange(intake, input, getReportIntakeSettings(server?.settings));
    if (!result.change) return result.result;
    if (input.operation === 'upsert' && result.appendEvidence)
      for (const evidence of input.evidence)
        this.evidence.push({
          id: this.nextEvidenceId(),
          intake_id: intake.id,
          kind: evidence.kind,
          source_message_id: input.sourceMessageId,
          source_channel_id: input.sourceChannelId,
          attachment_id: evidence.attachmentId ?? null,
          content: evidence.content ?? null,
          created_at: new Date(),
          metadata: {
            ...evidence.metadata,
            sourceVersion: input.sourceVersion,
            sourceFingerprint: input.sourceFingerprint,
            sourceAuthorId: input.sourceAuthorId,
          } as ReportIntakeEvidence['metadata'],
        });
    Object.assign(intake, scheduleReporterChange(intake, result.change));
    return result.result;
  }
  async claimPendingPresentation(
    now: Date,
    intakeId?: string
  ): Promise<ReportPresentationClaim | null> {
    const first = intakeId ? 0 : this.nextPresentationSource;
    if (!intakeId) this.nextPresentationSource = (first + 1) % 3;
    const source = (intake: ReportIntake): number =>
      intake.analysis_failure_code === 'invalid_metadata'
        ? 1
        : readReporterPresentation(intake)?.nextDueAt
          ? 0
          : 2;
    const ordered = [...this.intakes].sort(
      (a, b) => ((source(a) - first + 3) % 3) - ((source(b) - first + 3) % 3)
    );
    for (const intake of ordered) {
      if (intakeId && intake.id !== intakeId) continue;
      if (
        !readReporterPresentation(intake) &&
        intake.status === ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION &&
        !(await this.stagedEnabled(intake.server_id))
      )
        continue;
      const allowReporter =
        !readReporterPresentation(intake) ||
        !reporterActionRequiresRollout(intake, now) ||
        (await this.stagedEnabled(intake.server_id));
      const result = presentationClaimChange(intake, now, allowReporter);
      if (!result) continue;
      Object.assign(intake, scheduleReporterChange(intake, result.change));
      return result.claim;
    }
    return null;
  }
  async completePresentation(
    claim: ReportPresentationClaim,
    result: ReportPresentationResult
  ): Promise<boolean> {
    const intake = this.intakes.find((item) => item.id === claim.intake.id);
    if (!intake) return false;
    const change = completePresentationChange(intake, claim, result, new Date());
    if (!change) return false;
    Object.assign(intake, change);
    return true;
  }

  async claimAnalysis(now: Date, leaseMs: number): Promise<ReportAnalysisClaim | null> {
    const due = this.intakes.filter(
      (intake) =>
        canAnalyze(intake) &&
        intake.analysis_due_at !== null &&
        intake.analysis_due_at <= now &&
        (intake.analysis_lease_until === null || intake.analysis_lease_until <= now) &&
        (intake.evidence_revision > intake.analysis_revision ||
          intake.status === ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION)
    );
    due.sort(
      (a, b) =>
        (a.analysis_due_at?.getTime() ?? Infinity) - (b.analysis_due_at?.getTime() ?? Infinity)
    );
    let scanned = 0;
    for (const intake of due) {
      if (!(await this.stagedEnabled(intake.server_id))) continue;
      if (scanned++ >= ANALYSIS_CLAIM_SCAN_LIMIT) break;
      const result = analysisClaimChange(intake, now, leaseMs);
      if (result) {
        Object.assign(intake, scheduleReporterChange(intake, result.change));
        if (result.claim) return structuredClone(result.claim);
      }
    }
    return null;
  }
  async reserveModelAttempt(claim: ReportAnalysisClaim, now: Date): Promise<boolean> {
    if (!(await this.stagedEnabled(claim.intake.server_id))) return false;
    const intake = this.intakes.find((item) => item.id === claim.intake.id);
    if (!intake) return false;
    const change = reserveAnalysisChange(intake, claim, now);
    if (!change) return false;
    Object.assign(intake, change);
    return true;
  }
  async renewAnalysisLease(
    claim: ReportAnalysisClaim,
    now: Date,
    leaseMs: number
  ): Promise<boolean> {
    if (!Number.isFinite(leaseMs) || leaseMs <= 0)
      throw new Error('Analysis lease must be positive');
    if (!(await this.stagedEnabled(claim.intake.server_id))) return false;
    const intake = this.intakes.find((item) => item.id === claim.intake.id);
    if (!intake || !ownsAnalysis(intake, claim, now)) return false;
    intake.analysis_lease_until = new Date(now.getTime() + leaseMs);
    intake.updated_at = now;
    return true;
  }
  async completeAnalysis(
    claim: ReportAnalysisClaim,
    outcome: ReportAnalysisOutcome,
    now: Date
  ): Promise<boolean> {
    if (!(await this.stagedEnabled(claim.intake.server_id))) return false;
    const intake = this.intakes.find((item) => item.id === claim.intake.id);
    if (!intake) return false;
    const change = completeAnalysisChange(intake, claim, outcome, now);
    if (!change) return false;
    Object.assign(intake, change);
    return true;
  }

  private async stagedEnabled(serverId: string): Promise<boolean> {
    const server = await this.serverRepository?.findByGuildId(serverId);
    return getReportIntakeSettings(server?.settings).stagedEnabled;
  }

  private nextIntakeId(): string {
    this.intakeIdCounter += 1;
    return `intake-${this.intakeIdCounter}`;
  }

  private nextEvidenceId(): string {
    this.evidenceIdCounter += 1;
    return `evidence-${this.evidenceIdCounter}`;
  }

  async claimBan(input: {
    reportId: string;
    serverId: string;
    targetUserId: string;
    detectionEventId: string;
    operationId: string;
  }): Promise<ReportIntake | null> {
    const index = this.intakes.findIndex(
      (item) =>
        item.id === input.reportId &&
        item.server_id === input.serverId &&
        item.confirmed_target_user_id === input.targetUserId &&
        item.status === ReportIntakeStatus.SUBMITTED &&
        !(item.metadata as Record<string, unknown> | null)?.report_ban_operation_id
    );
    if (index < 0) return null;
    this.intakes[index] = {
      ...this.intakes[index],
      metadata: {
        ...(this.intakes[index].metadata as Record<string, unknown>),
        report_ban_operation_id: input.operationId,
      },
    };
    return { ...this.intakes[index] };
  }
  async updateBan(
    reportId: string,
    operationId: string,
    input: { release?: boolean; complete?: boolean; metadata?: Record<string, unknown> }
  ): Promise<ReportIntake | null> {
    const index = this.intakes.findIndex(
      (item) =>
        item.id === reportId &&
        (item.metadata as Record<string, unknown> | null)?.report_ban_operation_id === operationId
    );
    if (index < 0) return null;
    const current = this.intakes[index];
    const metadata = { ...(current.metadata as Record<string, unknown>) };
    if (input.release) delete metadata.report_ban_operation_id;
    Object.assign(metadata, input.metadata);
    const change: Partial<ReportIntake> = {
      metadata: metadata as ReportIntake['metadata'],
      ...(input.complete
        ? { status: ReportIntakeStatus.ACTIONED, closed_at: current.closed_at ?? new Date() }
        : {}),
      updated_at: new Date(),
    };
    this.intakes[index] = {
      ...current,
      ...scheduleReporterChange(current, change),
    };
    return { ...this.intakes[index] };
  }

  async create(data: ReportIntakeCreate): Promise<ReportIntake> {
    const now = new Date();
    const intake: ReportIntake = {
      evidence_revision: 0,
      analysis_revision: 0,
      analysis_due_at: null,
      analysis_started_at: null,
      analysis_deadline_at: null,
      analysis_lease_until: null,
      analysis_lease_token: null,
      analysis_attempts: 0,
      analysis_failure_code: null,
      id: this.nextIntakeId(),
      server_id: data.serverId,
      reporter_id: data.reporterId,
      thread_id: data.threadId ?? null,
      status: data.status ?? ReportIntakeStatus.COLLECTING_EVIDENCE,
      summary: data.summary ?? null,
      confirmed_target_user_id: data.confirmedTargetUserId ?? null,
      created_at: now,
      updated_at: now,
      closed_at: null,
      metadata: (data.metadata ?? {}) as ReportIntake['metadata'],
    };
    this.intakes.push(intake);
    return { ...intake };
  }

  async findById(id: string): Promise<ReportIntake | null> {
    const intake = this.intakes.find((item) => item.id === id);
    return intake ? { ...intake } : null;
  }

  async findByThreadId(threadId: string): Promise<ReportIntake | null> {
    const intake = this.intakes.find((item) => item.thread_id === threadId);
    return intake ? { ...intake } : null;
  }

  async findOpenByThreadId(threadId: string): Promise<ReportIntake | null> {
    const intake = this.intakes.find(
      (item) =>
        item.thread_id === threadId &&
        [
          ReportIntakeStatus.COLLECTING_EVIDENCE,
          ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
          ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
        ].includes(item.status)
    );
    return intake ? { ...intake } : null;
  }

  async findOpenByReporterAndServer(
    serverId: string,
    reporterId: string
  ): Promise<ReportIntake | null> {
    const intake = this.intakes.find(
      (item) =>
        item.server_id === serverId &&
        item.reporter_id === reporterId &&
        !item.closed_at &&
        !(item.metadata as Record<string, unknown> | null)?.thread_closed_at &&
        [
          ReportIntakeStatus.COLLECTING_EVIDENCE,
          ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
          ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
        ].includes(item.status)
    );
    return intake ? { ...intake } : null;
  }

  private saveReporterChange(index: number, updated: ReportIntake): ReportIntake {
    Object.assign(updated, scheduleReporterChange(this.intakes[index], updated));
    this.intakes[index] = updated;
    return { ...updated };
  }

  async update(id: string, data: ReportIntakeUpdate): Promise<ReportIntake | null> {
    const index = this.intakes.findIndex((item) => item.id === id);
    if (index === -1) {
      return null;
    }

    const existing = this.intakes[index];
    if ((existing.metadata as Record<string, unknown> | null)?.report_ban_operation_id) return null;
    const updated: ReportIntake = {
      ...existing,
      status: data.status ?? existing.status,
      summary: data.summary !== undefined ? data.summary : existing.summary,
      confirmed_target_user_id:
        data.confirmedTargetUserId !== undefined
          ? data.confirmedTargetUserId
          : existing.confirmed_target_user_id,
      closed_at: data.closedAt !== undefined ? data.closedAt : existing.closed_at,
      analysis_due_at:
        data.analysisDueAt !== undefined ? data.analysisDueAt : existing.analysis_due_at,
      analysis_lease_token:
        data.analysisLeaseToken !== undefined
          ? data.analysisLeaseToken
          : existing.analysis_lease_token,
      analysis_lease_until:
        data.analysisLeaseUntil !== undefined
          ? data.analysisLeaseUntil
          : existing.analysis_lease_until,
      metadata:
        data.metadata !== undefined
          ? (data.metadata as ReportIntake['metadata'])
          : existing.metadata,
      updated_at: new Date(),
    };
    return this.saveReporterChange(index, updated);
  }

  async updateIfCurrent(
    intake: ReportIntake,
    data: ReportIntakeUpdate
  ): Promise<ReportIntake | null> {
    const current = this.intakes.find((item) => item.id === intake.id);
    if (
      !current ||
      current.status !== intake.status ||
      current.evidence_revision !== intake.evidence_revision ||
      !isDeepStrictEqual(current.closed_at, intake.closed_at) ||
      current.confirmed_target_user_id !== intake.confirmed_target_user_id ||
      !isDeepStrictEqual(current.metadata, intake.metadata)
    )
      return null;
    if (isCompletedBanPresentationUpdate(current, data)) {
      current.metadata = data.metadata as ReportIntake['metadata'];
      current.updated_at = new Date();
      return { ...current };
    }
    return this.update(intake.id, data);
  }

  async confirmTargetIfUnset(id: string, data: TargetConfirmation): Promise<ReportIntake | null> {
    const index = this.intakes.findIndex(
      (item) =>
        item.id === id &&
        item.status === (data.expectedStatus ?? ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION) &&
        item.evidence_revision === (data.expectedEvidenceRevision ?? 0) &&
        !item.closed_at &&
        !(item.metadata as Record<string, unknown> | null)?.report_ban_operation_id &&
        item.confirmed_target_user_id === null &&
        isDeepStrictEqual(item.metadata, data.expectedMetadata)
    );
    if (index === -1) {
      return null;
    }

    const updated: ReportIntake = {
      ...this.intakes[index],
      confirmed_target_user_id: data.targetUserId,
      metadata: data.metadata as ReportIntake['metadata'],
      updated_at: new Date(),
    };
    return this.saveReporterChange(index, updated);
  }

  async addEvidence(data: ReportIntakeEvidenceCreate): Promise<ReportIntakeEvidence> {
    const evidence: ReportIntakeEvidence = {
      id: this.nextEvidenceId(),
      intake_id: data.intakeId,
      kind: data.kind,
      source_message_id: data.sourceMessageId ?? null,
      source_channel_id: data.sourceChannelId ?? null,
      attachment_id: data.attachmentId ?? null,
      content: data.content ?? null,
      metadata: (data.metadata ?? {}) as ReportIntakeEvidence['metadata'],
      created_at: new Date(),
    };
    this.evidence.push(evidence);
    return { ...evidence };
  }

  async listEvidence(intakeId: string): Promise<ReportIntakeEvidence[]> {
    return this.evidence.filter((item) => item.intake_id === intakeId).map((item) => ({ ...item }));
  }
}
