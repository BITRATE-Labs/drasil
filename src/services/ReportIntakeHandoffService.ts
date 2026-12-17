import { readReporterPresentation, reportRoot } from '../utils/reportIntakePresentationMetadata';
import { projectReportIntakeState } from '@drasil/application';
import { IReportIntakePresentationService } from './ReportIntakePresentationService';
import { inject, injectable, optional } from 'inversify';
import { Client, EmbedBuilder, type Channel, type GuildTextBasedChannel } from 'discord.js';
import { TYPES } from '../di/symbols';
import { IReportIntakeRepository } from '../repositories/ReportIntakeRepository';
import { ownsPresentation, presentationMetadata } from '../repositories/reportIntakeProcessing';
import {
  ReportIntakeStatus,
  type ReportIntake,
  type ReportPresentationClaim,
} from '../repositories/types';
import { IModerationQueueService } from './ModerationQueueService';
import { IReportIntakeService, getReportConfirmationMessageIds } from './ReportIntakeService';
import { IThreadManager } from './ThreadManager';
import { findAuthoredReportMessage } from '../utils/reportPresentationDiscord';

export const REPORT_HANDOFF_RECEIPT =
  "Your evidence is saved for moderator review. You don't need to do anything else.";

export interface IReportIntakeHandoffService {
  deliverPending(limit?: number): Promise<number>;
  publishOutcome(intakeId: string): Promise<void>;
}

type IntakeAnalysis = ReturnType<typeof presentationMetadata>['analysis'];
type ReviewOutcome = Extract<NonNullable<IntakeAnalysis['outcome']>, { kind: 'admin_review' }>;

function receiptChannel(
  channel: Channel | null,
  current: ReportIntake
): channel is GuildTextBasedChannel {
  return !(
    !channel ||
    !('send' in channel) ||
    !('messages' in channel) ||
    !('guildId' in channel) ||
    channel.guildId !== current.server_id ||
    channel.id !== current.thread_id
  );
}

@injectable()
export class ReportIntakeHandoffService implements IReportIntakeHandoffService {
  constructor(
    @inject(TYPES.ReportIntakeRepository) private repository: IReportIntakeRepository,
    @inject(TYPES.ModerationQueueService) private queue: IModerationQueueService,
    @inject(TYPES.DiscordClient) private client: Client,
    @inject(TYPES.ReportIntakeService) private intakeService: IReportIntakeService,
    @inject(TYPES.ThreadManager) private threads: IThreadManager,
    @inject(TYPES.ReportIntakePresentationService)
    @optional()
    private reporterPresentation?: IReportIntakePresentationService
  ) {}

  async deliverPending(limit = 5): Promise<number> {
    let delivered = 0;
    for (let index = 0; index < Math.min(5, Math.max(0, Math.floor(limit))); index++) {
      const claim = await this.repository.claimPendingPresentation(new Date());
      if (!claim) break;
      await this.presentClaim(claim);
      delivered++;
    }
    return delivered;
  }

  async publishOutcome(intakeId: string): Promise<void> {
    const claim = await this.repository.claimPendingPresentation(new Date(), intakeId);
    if (!claim) return;
    await this.presentClaim(claim);
  }

  private async presentClaim(claim: ReportPresentationClaim): Promise<void> {
    try {
      await this.deliver(claim);
    } catch {
      await this.repository.completePresentation(claim, { kind: 'failed' });
    }
  }

  private async publishConfirmation(claim: ReportPresentationClaim): Promise<void> {
    const intake = await this.repository.findById(claim.intake.id);
    if (!intake?.thread_id) throw new Error('Report thread is unavailable');
    const { analysis } = presentationMetadata(intake);
    if (analysis.outcome?.kind !== 'confirm') return;
    const channel = await this.client.channels.fetch(intake.thread_id);
    if (!channel || !('messages' in channel)) throw new Error('Report thread is unavailable');
    const sourceId = analysis.outcome.candidate.sourceRefs[0]?.messageId;
    if (!sourceId) throw new Error('Report source is unavailable');
    const message = await channel.messages.fetch(sourceId);
    if (!(await this.intakeService.publishSavedConfirmation(intake.id, message, claim)))
      throw new Error('Report confirmation is not published');
  }

  private async publishReview(
    current: ReportIntake,
    claim: ReportPresentationClaim,
    outcome: ReviewOutcome,
    presentation: IReportIntakePresentationService
  ): Promise<void> {
    let result: Awaited<ReturnType<IModerationQueueService['upsertReportIdentityReview']>>;
    try {
      result = await this.queue.upsertReportIdentityReview({
        intake: current,
        outcome,
        revision: claim.revision,
      });
      if (!result.delivered || !result.channelId || !result.messageId)
        throw new Error('Report review delivery pending');
    } catch (error) {
      const reporter = readReporterPresentation(current);
      if (!claim.reporterPaused && (!reporter || reporter.nextDueAt))
        await presentation.presentClaim(claim);
      throw error;
    }
    if (
      !(await this.repository.completePresentation(claim, {
        kind: 'delivered',
        channelId: result.channelId,
        messageId: result.messageId,
        receipt: 'pending',
      }))
    )
      return;
    const saved = await this.repository.findById(current.id);
    const reporter = saved && readReporterPresentation(saved);
    if (!claim.reporterPaused && (!reporter || reporter.nextDueAt))
      await presentation.reconcile(current.id);
  }

  private async publishStaged(
    current: ReportIntake,
    claim: ReportPresentationClaim,
    analysis: IntakeAnalysis,
    presentation: IReportIntakePresentationService
  ): Promise<void> {
    if (
      analysis.outcome?.kind === 'admin_review' &&
      current.status === 'needs_admin_confirmation' &&
      !current.closed_at
    ) {
      await this.publishReview(current, claim, analysis.outcome, presentation);
    } else {
      await presentation.presentClaim(claim);
      await this.repository.completePresentation(claim, { kind: 'published' });
    }
  }

  private async legacyReceipt(
    current: ReportIntake,
    claim: ReportPresentationClaim,
    analysis: IntakeAnalysis,
    malformedReporter: boolean
  ): Promise<'pending' | 'sent'> {
    let receipt: 'pending' | 'sent' =
      analysis.handoff.state !== 'none' ? analysis.handoff.receipt : 'pending';
    if (
      receipt !== 'sent' &&
      !malformedReporter &&
      !readReporterPresentation(current)?.threadMissing
    ) {
      try {
        if (await this.sendReceipt(claim)) receipt = 'sent';
      } catch {
        /* Receipt delivery and moderator notification recover independently. */
      }
    }
    return receipt;
  }

  private async deliverLegacyReview(
    current: ReportIntake,
    claim: ReportPresentationClaim,
    analysis: IntakeAnalysis,
    outcome: ReviewOutcome,
    malformedReporter: boolean
  ): Promise<void> {
    const receipt = await this.legacyReceipt(current, claim, analysis, malformedReporter);
    if (!malformedReporter)
      await this.threads.retireReportConfirmationPrompts(
        current,
        getReportConfirmationMessageIds(current)
      );
    const result = await this.queue.upsertReportIdentityReview({
      intake: current,
      outcome,
      revision: claim.revision,
    });
    if (!result.delivered || !result.channelId || !result.messageId) {
      await this.repository.completePresentation(claim, { kind: 'failed' });
      return;
    }
    await this.repository.completePresentation(claim, {
      kind: 'delivered',
      channelId: result.channelId,
      messageId: result.messageId,
      receipt,
    });
  }

  private async deliver(claim: ReportPresentationClaim): Promise<void> {
    const current = await this.repository.findById(claim.intake.id);
    if (!current || !ownsPresentation(current, claim, new Date())) return;
    const { analysis } = presentationMetadata(current);
    const malformedReporter =
      reportRoot(current).reporter_presentation !== undefined && !readReporterPresentation(current);
    if (
      this.reporterPresentation &&
      projectReportIntakeState(current).staged &&
      !malformedReporter
    ) {
      return this.publishStaged(current, claim, analysis, this.reporterPresentation);
    }
    if (!analysis.outcome) return;
    if (analysis.outcome.kind === 'confirm') {
      if (malformedReporter) {
        await this.escalateMalformedConfirmation(current);
        return;
      }
      await this.publishConfirmation(claim);
      await this.repository.completePresentation(claim, { kind: 'published' });
      return;
    }
    await this.deliverLegacyReview(current, claim, analysis, analysis.outcome, malformedReporter);
  }

  private async escalateMalformedConfirmation(intake: ReportIntake): Promise<void> {
    const { metadata, analysis } = presentationMetadata(intake);
    if (analysis.outcome?.kind !== 'confirm') return;
    const now = new Date().toISOString();
    analysis.outcome = {
      kind: 'admin_review',
      reason: 'evidence_unavailable',
      candidates: [analysis.outcome.candidate],
      coverage: { kind: 'unavailable', reason: 'invalid_metadata' },
      includedEvidenceIds: analysis.outcome.includedEvidenceIds,
      excludedEvidenceIds: analysis.outcome.excludedEvidenceIds,
    };
    analysis.handoff = {
      state: 'pending',
      reason: 'evidence_unavailable',
      attempts: 0,
      nextDueAt: now,
      receipt: 'pending',
    };
    analysis.presentation = {
      revision: intake.evidence_revision,
      attempts: 0,
      nextDueAt: now,
      lease: null,
    };
    if (
      !(await this.repository.updateIfCurrent(intake, {
        status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
        metadata: { ...metadata, analysis },
      }))
    )
      throw new Error('Report review changed');
  }

  private async markReceiptSent(
    intakeId: string,
    claim: ReportPresentationClaim
  ): Promise<boolean> {
    const latest = await this.repository.findById(intakeId);
    if (!latest || !ownsPresentation(latest, claim, new Date())) return false;
    const saved = presentationMetadata(latest);
    if (saved.analysis.handoff.state === 'none') return false;
    saved.analysis.handoff.receipt = 'sent';
    return Boolean(
      await this.repository.updateIfCurrent(latest, {
        metadata: { ...saved.metadata, analysis: saved.analysis },
      })
    );
  }

  private async sendReceipt(claim: ReportPresentationClaim): Promise<boolean> {
    const current = await this.repository.findById(claim.intake.id);
    if (!current?.thread_id || !ownsPresentation(current, claim, new Date()) || !this.client.user)
      return false;
    const { metadata, analysis } = presentationMetadata(current);
    if (analysis.handoff.state === 'none') return false;
    if (analysis.handoff.receipt === 'sent') return true;
    const channel = await this.client.channels.fetch(current.thread_id);
    if (!receiptChannel(channel, current)) return false;
    const marker = `Report receipt ${current.id}`;
    const recovered =
      analysis.handoff.receipt_reserved === true &&
      (await findAuthoredReportMessage(
        channel,
        this.client.user.id,
        marker,
        current.created_at ?? new Date(0)
      ));
    if (!recovered) {
      analysis.handoff.receipt_reserved = true;
      const reserved = await this.repository.updateIfCurrent(current, {
        metadata: { ...metadata, analysis },
      });
      if (!reserved) return false;
      const fresh = await this.repository.findById(current.id);
      if (!fresh || !ownsPresentation(fresh, claim, new Date())) return false;
      await channel.send({
        content: REPORT_HANDOFF_RECEIPT,
        embeds: [new EmbedBuilder().setFooter({ text: marker })],
        allowedMentions: { parse: [] },
      });
    }
    return this.markReceiptSent(current.id, claim);
  }
}
