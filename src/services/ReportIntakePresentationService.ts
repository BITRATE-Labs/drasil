import { IModerationQueueRepository } from '../repositories/ModerationQueueRepository';
import { IConfigService } from '../config/ConfigService';
import { getReportIntakeSettings } from '../utils/reportIntakeSettings';
import {
  findAuthoredReportMessage,
  ReportHistoryRecoveryError,
} from '../utils/reportPresentationDiscord';
import { inject, injectable } from 'inversify';
import {
  Client,
  SnowflakeUtil,
  type Message,
  type ThreadChannel,
  type EmbedBuilder,
  type MessageEditOptions,
  type GuildTextBasedChannel,
  type MessageCreateOptions,
} from 'discord.js';
import { randomBytes } from 'node:crypto';
import { projectReportIntakeState } from '@drasil/application';
import { TYPES } from '../di/symbols';
import { IReportIntakeRepository } from '../repositories/ReportIntakeRepository';
import {
  ownsPresentation,
  presentationMetadata,
  reporterActionRequiresRollout,
} from '../repositories/reportIntakeProcessing';
import {
  ReportIntakeStatus,
  type ReportIntake,
  type ReportPresentationClaim,
} from '../repositories/types';
import {
  buildReportIntakePresentation,
  type ReportIntakePresentationState,
  type ReportPresentationAction,
} from '../utils/reportIntakePresentation';
import {
  readReporterPresentation,
  reportRoot,
  reporterViewKey,
  type ReporterPresentation,
} from '../utils/reportIntakePresentationMetadata';
import {
  buildReportIntakeAdminActionsCustomId,
  buildReportIntakeThreadCloseCustomId,
} from '../utils/reportIntakeAdminActions';
import {
  type ReportCardSlot,
  activeReportCard,
  reportCardTarget,
  matchesReportCard,
  reporterMetadata,
} from './reportPresentationCards';

export interface IReportIntakePresentationService {
  reconcile(intakeId: string): Promise<boolean>;
  presentClaim(claim: ReportPresentationClaim): Promise<void>;
}

@injectable()
export class ReportIntakePresentationService implements IReportIntakePresentationService {
  constructor(
    @inject(TYPES.ReportIntakeRepository) private repository: IReportIntakeRepository,
    @inject(TYPES.DiscordClient) private client: Client,
    @inject(TYPES.ConfigService) private configService: IConfigService,
    @inject(TYPES.ModerationQueueRepository) private queueRepository: IModerationQueueRepository
  ) {}

  async reconcile(intakeId: string): Promise<boolean> {
    const intake = await this.repository.findById(intakeId);
    if (!intake || !projectReportIntakeState(intake).staged) return false;
    if (reporterActionRequiresRollout(intake, new Date())) {
      const config = await this.configService.getServerConfig(intake.server_id, {
        forceRefresh: true,
        failOnReadError: true,
      });
      if (!getReportIntakeSettings(config.settings).stagedEnabled) return true;
    }
    if (!(await this.schedule(intakeId, intake))) return true;
    const claim = await this.repository.claimPendingPresentation(new Date(), intakeId);
    if (!claim) return true;
    try {
      await this.presentClaim(claim);
      await this.repository.completePresentation(claim, { kind: 'published' });
    } catch (error) {
      await this.repository.completePresentation(claim, { kind: 'failed' });
      throw error;
    }
    return true;
  }

  private async schedule(intakeId: string, intake: ReportIntake): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const storedReporter = readReporterPresentation(intake);
      if (storedReporter?.threadMissing) return false;
      if (!storedReporter && reportRoot(intake).reporter_presentation !== undefined)
        throw new Error('Invalid reporter presentation metadata');
      const reporter = storedReporter ?? { nextDueAt: null };
      const saved = await this.repository.updateIfCurrent(intake, {
        metadata: {
          ...reportRoot(intake),
          reporter_presentation: { ...reporter, nextDueAt: new Date().toISOString() },
        },
      });
      if (saved) return true;
      const latest = await this.repository.findById(intakeId);
      if (!latest) throw new Error('Report intake unavailable');
      intake = latest;
    }
    if (readReporterPresentation(intake)?.nextDueAt) return false;
    throw new Error('Report presentation scheduling changed');
  }

  private async current(claim: ReportPresentationClaim): Promise<ReportIntake> {
    const intake = await this.repository.findById(claim.intake.id);
    if (!intake || !ownsPresentation(intake, claim, new Date()))
      throw new Error('Report presentation changed');
    return intake;
  }

  private project(intake: ReportIntake, token: string): ReportIntakePresentationState {
    const { analysis } = presentationMetadata(intake);
    const state = projectReportIntakeState(intake);
    const close = {
      label: 'Close report',
      customId: buildReportIntakeThreadCloseCustomId(intake.id),
    };
    const admin = {
      label: 'Admin actions',
      customId: buildReportIntakeAdminActionsCustomId(intake.id),
    };
    const actions: [ReportPresentationAction, ReportPresentationAction] = [close, admin];
    const reviewed =
      state.status === 'submitted' ||
      state.status === 'actioned' ||
      (analysis.handoff.state !== 'none' && analysis.handoff.state !== 'pending');
    if (this.isClosed(intake)) return { kind: reviewed ? 'closed_review' : 'closed', actions: [] };
    return activeReportCard({ intake, token, analysis, state, actions });
  }

  private async checkRollout(
    state: ReportIntakePresentationState,
    intake: ReportIntake
  ): Promise<void> {
    if (state.kind !== 'confirm' && state.kind !== 'failed') return;
    const config = await this.configService.getServerConfig(intake.server_id, {
      forceRefresh: true,
      failOnReadError: true,
    });
    if (!getReportIntakeSettings(config.settings).stagedEnabled)
      throw new Error('Staged report confirmation disabled');
  }

  async presentClaim(claim: ReportPresentationClaim): Promise<void> {
    const intake = await this.current(claim);
    if (reportRoot(intake).reporter_presentation !== undefined && !readReporterPresentation(intake))
      throw new Error('Invalid reporter presentation metadata');
    if (readReporterPresentation(intake)?.threadMissing) return;
    try {
      await this.presentAvailableClaim(claim);
      if (readReporterPresentation(await this.current(claim))?.deliveryAttention)
        await this.queueRepository.setReportDeliveryFailure(claim, null);
    } catch (error) {
      if (error instanceof ReportHistoryRecoveryError)
        await this.queueRepository.setReportDeliveryFailure(claim, error.reason);
      if ((error as { code?: number }).code !== 10003) throw error;
      const latest = await this.current(claim);
      const reporter = readReporterPresentation(latest);
      if (
        !(await this.repository.updateIfCurrent(latest, {
          metadata: {
            ...reportRoot(latest),
            reporter_presentation: { ...reporter, threadMissing: true, nextDueAt: null },
          },
        }))
      )
        throw new Error('Report presentation changed');
    }
  }

  private async presentationThread(intake: ReportIntake): Promise<ThreadChannel> {
    const channel = intake.thread_id
      ? await this.client.channels.fetch(intake.thread_id, { force: true })
      : null;
    if (!channel) throw Object.assign(new Error('Report thread missing'), { code: 10003 });
    if (
      !channel.isThread() ||
      channel.guildId !== intake.server_id ||
      channel.id !== intake.thread_id
    )
      throw new Error('Report thread mismatch');
    return channel;
  }

  private async presentAvailableClaim(claim: ReportPresentationClaim): Promise<void> {
    let intake = await this.current(claim);
    const channel = await this.presentationThread(intake);
    intake = await this.current(claim);
    const closed = this.isClosed(intake);
    if (!closed && !readReporterPresentation(intake)?.restoreArchive) {
      if (!channel.archived) return this.presentActiveClaim(claim);
      try {
        await this.checkRollout(this.project(intake, ''), intake);
        await this.current(claim);
        await channel.setArchived(false, 'Update report card');
        await this.presentActiveClaim(claim);
      } finally {
        const latest = await this.repository.findById(intake.id);
        if (latest && this.isClosed(latest)) await this.restoreClosedThread(claim, channel);
      }
      return;
    }
    if (!closed) {
      await this.restoreClosedThread(claim, channel);
      return this.presentActiveClaim(claim);
    }
    await this.presentClosedClaim(claim, channel, intake);
  }

  private async presentClosedClaim(
    claim: ReportPresentationClaim,
    channel: ThreadChannel,
    intake: ReportIntake
  ): Promise<void> {
    let reporter = readReporterPresentation(intake);
    if (!channel.archived && !reporter?.restoreArchive) {
      await this.restoreClosedThread(claim, channel);
      intake = await this.current(claim);
      reporter = readReporterPresentation(intake);
    }
    const view = reporterViewKey(intake);
    if (reporter?.closedCardView === view && channel.archived && !reporter.restoreArchive) return;
    if (
      !(await this.repository.updateIfCurrent(intake, {
        metadata: {
          ...reportRoot(intake),
          reporter_presentation: { ...reporter, restoreArchive: true },
        },
      }))
    )
      throw new Error('Report closure changed');
    try {
      if (reporter?.closedCardView !== view) {
        if (channel.archived) await channel.setArchived(false, 'Update closed report card');
        await this.presentActiveClaim(claim);
        intake = await this.current(claim);
        reporter = readReporterPresentation(intake);
        if (
          !(await this.repository.updateIfCurrent(intake, {
            metadata: {
              ...reportRoot(intake),
              reporter_presentation: { ...reporter, closedCardView: view },
            },
          }))
        )
          throw new Error('Report closure changed');
      }
    } finally {
      await this.restoreClosedThread(claim, channel);
    }
  }

  private isClosed(intake: ReportIntake): boolean {
    const metadata = reportRoot(intake);
    return Boolean(
      metadata.thread_closed_at ||
      metadata.observed_action_closed_at ||
      intake.status === ReportIntakeStatus.CLOSED_BY_REPORTER ||
      (intake.closed_at &&
        intake.status !== ReportIntakeStatus.SUBMITTED &&
        intake.status !== ReportIntakeStatus.ACTIONED)
    );
  }

  private async applyArchiveState(channel: ThreadChannel, archived: boolean): Promise<void> {
    try {
      await channel.setArchived(
        archived,
        archived ? 'Report intake closed' : 'Report intake reopened'
      );
    } catch (error) {
      const verified = await channel.fetch(true).catch(() => null);
      if (!verified || verified.archived !== archived) throw error;
    }
  }

  private async restoreClosedThread(
    claim: ReportPresentationClaim,
    channel: ThreadChannel
  ): Promise<void> {
    // An observed-action undo can race the archive call; keep repair durable until intent agrees.
    let settled = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.repository.findById(claim.intake.id);
      if (!before || before.thread_id !== channel.id) throw new Error('Report closure changed');
      const archived = this.isClosed(before);
      if (!archived && !reportRoot(before).observed_action_reopened_at)
        throw new Error('Report closure changed');
      await this.applyArchiveState(channel, archived);
      const after = await this.repository.findById(claim.intake.id);
      if (after && this.isClosed(after) === archived) {
        settled = true;
        break;
      }
    }
    if (!settled) throw new Error('Report closure changed');
    const intake = await this.current(claim);
    const reporter = readReporterPresentation(intake);
    if (
      !(await this.repository.updateIfCurrent(intake, {
        metadata: {
          ...reportRoot(intake),
          reporter_presentation: { ...reporter, restoreArchive: false },
        },
      }))
    )
      throw new Error('Report closure changed');
  }

  private async activeChannel(threadId: string, serverId: string): Promise<GuildTextBasedChannel> {
    const channel = await this.client.channels.fetch(threadId);
    if (!channel) throw Object.assign(new Error('Report thread missing'), { code: 10003 });
    if (
      !('messages' in channel) ||
      !('send' in channel) ||
      !('guildId' in channel) ||
      channel.guildId !== serverId ||
      channel.id !== threadId
    )
      throw new Error('Report thread mismatch');
    return channel;
  }

  private async reconcilePendingSend(
    claim: ReportPresentationClaim,
    intake: ReportIntake,
    channel: GuildTextBasedChannel,
    authorId: string,
    reporter: ReporterPresentation,
    reservation: NonNullable<ReporterPresentation['pendingSend']>
  ): Promise<{ intake: ReportIntake; reporter: ReporterPresentation }> {
    const recovered = await findAuthoredReportMessage(
      channel,
      authorId,
      (candidate) =>
        candidate.channelId === intake.thread_id &&
        (!reservation.afterMessageId ||
          BigInt(candidate.id) > BigInt(reservation.afterMessageId)) &&
        candidate.embeds.some(
          (embed) => embed.author?.name === 'Your report' && embed.title === reservation.title
        ),
      new Date(
        reservation.afterMessageId ? SnowflakeUtil.timestampFrom(reservation.afterMessageId) : 0
      )
    );
    intake = await this.current(claim);
    const resolved = { ...reporter, ...(recovered ? { [reservation.slot]: recovered.id } : {}) };
    delete resolved.pendingSend;
    if (
      !(await this.repository.updateIfCurrent(intake, {
        metadata: { ...reportRoot(intake), reporter_presentation: resolved },
      }))
    )
      throw new Error('Report reservation changed');
    intake = await this.current(claim);
    return { intake, reporter: resolved };
  }

  private async storedMessage(
    channel: GuildTextBasedChannel,
    previousId: string
  ): Promise<Message | null> {
    try {
      return await channel.messages.fetch(previousId);
    } catch (error) {
      if ((error as { code?: number }).code !== 10008) throw error;
      return null;
    }
  }

  private async sendCard(
    claim: ReportPresentationClaim,
    channel: GuildTextBasedChannel,
    state: ReportIntakePresentationState,
    reporter: ReporterPresentation,
    slot: ReportCardSlot,
    previousId: string | undefined,
    payload: MessageCreateOptions
  ): Promise<{ message: Message; reporter: ReporterPresentation }> {
    const intake = await this.current(claim);
    reporter = readReporterPresentation(intake) ?? reporter;
    const title = (payload.embeds?.[0] as EmbedBuilder | undefined)?.data.title;
    if (!title) throw new Error('Report card title missing');
    // Discord's latest message is a recovery boundary independent of our host clock.
    const latestMessage = (await channel.messages.fetch({ limit: 1 })).first();
    const first =
      state.kind === 'confirm' &&
      !previousId &&
      !reporter.pendingSend &&
      !reporter.confirmationMentionReserved;
    const reserved: ReporterPresentation = {
      ...reporter,
      ...(first ? { confirmationMentionReserved: true } : {}),
      pendingSend: {
        slot,
        revision: intake.evidence_revision,
        afterMessageId: latestMessage?.id ?? null,
        title,
      },
    };
    const saved = await this.repository.updateIfCurrent(intake, {
      metadata: { ...reportRoot(intake), reporter_presentation: reserved },
    });
    if (!saved) throw new Error('Report reservation changed');
    await this.current(claim);
    await this.checkRollout(state, intake);
    const message = await channel.send({
      ...payload,
      components: state.kind === 'confirm' || state.kind === 'failed' ? [] : payload.components,
      ...(first
        ? {
            content: `<@${intake.reporter_id}>`,
            allowedMentions: { parse: [], users: [intake.reporter_id] },
          }
        : {}),
    });
    return { message, reporter };
  }

  private async bindCard(
    claim: ReportPresentationClaim,
    reporter: ReporterPresentation,
    state: ReportIntakePresentationState,
    slot: ReportCardSlot,
    token: string,
    message: Message
  ): Promise<string | undefined> {
    const intake = await this.current(claim);
    reporter = readReporterPresentation(intake) ?? reporter;
    const metadata = reporterMetadata(intake, reporter, state, slot, token, message);
    const saved = await this.repository.updateIfCurrent(intake, { metadata });
    if (!saved) throw new Error('Report message changed');
    return reporter.openingMessageId;
  }

  private async rescheduleAfterStaleEdit(intake: ReportIntake, message: Message): Promise<void> {
    await message.edit({ components: [] }).catch(() => undefined);
    const latest = await this.repository.findById(intake.id);
    if (latest) {
      const presentation = readReporterPresentation(latest);
      if (presentation)
        await this.repository.updateIfCurrent(latest, {
          metadata: {
            ...reportRoot(latest),
            reporter_presentation: { ...presentation, nextDueAt: new Date().toISOString() },
          },
        });
    }
  }

  private async editCard(
    claim: ReportPresentationClaim,
    token: string,
    message: Message
  ): Promise<void> {
    const intake = await this.current(claim);
    const state = this.project(intake, token);
    await this.checkRollout(state, intake);
    const edited = buildReportIntakePresentation(state);
    await message.edit({
      content:
        state.kind === 'confirm' && message.content === `<@${intake.reporter_id}>`
          ? message.content
          : edited.content,
      embeds: edited.embeds,
      components: edited.components,
      allowedMentions: { parse: [] },
    } as MessageEditOptions);
    try {
      const current = await this.current(claim);
      await this.checkRollout(this.project(current, token), current);
    } catch (error) {
      await this.rescheduleAfterStaleEdit(intake, message);
      throw error;
    }
  }

  private async retireOpeningCard(opening: Message): Promise<void> {
    const start = buildReportIntakePresentation({ kind: 'start', actions: [] });
    await opening.edit({
      content: start.content,
      embeds: start.embeds,
      components: [],
    } as MessageEditOptions);
  }

  private confirmCardBinding(message: Message, authorId: string, intake: ReportIntake): void {
    if (message.author.id !== authorId || message.channelId !== intake.thread_id)
      throw new Error('Report message mismatch');
  }

  private async presentActiveClaim(claim: ReportPresentationClaim): Promise<void> {
    let intake = await this.current(claim);
    if (!intake.thread_id || !this.client.user) throw new Error('Report thread unavailable');
    const channel = await this.activeChannel(intake.thread_id, intake.server_id);
    const token = randomBytes(5).toString('hex');
    let state = this.project(intake, token);
    await this.checkRollout(state, intake);
    let reporter = readReporterPresentation(intake) ?? { nextDueAt: new Date().toISOString() };
    // Account for an uncertain send before choosing the card for the latest state.
    if (reporter.pendingSend) {
      ({ intake, reporter } = await this.reconcilePendingSend(
        claim,
        intake,
        channel,
        this.client.user.id,
        reporter,
        reporter.pendingSend
      ));
      state = this.project(intake, token);
    }
    const { slot, previousId } = reportCardTarget(reporter, state, intake);
    let message = previousId ? await this.storedMessage(channel, previousId) : null;
    if (message) this.confirmCardBinding(message, this.client.user.id, intake);
    if (!previousId) {
      message = await findAuthoredReportMessage(
        channel,
        this.client.user.id,
        (candidate) => matchesReportCard(candidate, intake, slot),
        intake.created_at ?? new Date(0)
      );
    }
    const payload = buildReportIntakePresentation(state);
    if (!message) {
      ({ message, reporter } = await this.sendCard(
        claim,
        channel,
        state,
        reporter,
        slot,
        previousId,
        payload
      ));
    }
    const openingMessageId = await this.bindCard(claim, reporter, state, slot, token, message);
    await this.editCard(claim, token, message);
    if (slot === 'followupMessageId' && openingMessageId) {
      const opening = await this.storedMessage(channel, openingMessageId);
      if (opening?.author.id === this.client.user.id) await this.retireOpeningCard(opening);
    }
  }
}
