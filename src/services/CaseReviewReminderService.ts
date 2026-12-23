import { Client, TextChannel, ThreadChannel } from 'discord.js';
import { inject, injectable, optional } from 'inversify';
import { IConfigService } from '../config/ConfigService';
import { TYPES } from '../di/symbols';
import { IServerRepository } from '../repositories/ServerRepository';
import { IServerMemberRepository } from '../repositories/ServerMemberRepository';
import { IVerificationEventRepository } from '../repositories/VerificationEventRepository';
import { Server, ServerMember, VerificationEvent, VerificationStatus } from '../repositories/types';
import { pendingCaseReviews, type CaseReviews } from '../utils/caseReviewQueue';
import { digestContent, reviewComponents, withDigestRoles } from '../utils/caseReviewPresentation';
import {
  ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY,
  CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY,
  getCaseReviewReminderSettings,
} from '../utils/caseReviewReminderSettings';
import {
  buildCaseReminderPlan,
  renderSupportThreadReminder,
} from '../utils/caseReviewReminderSchedule';
import {
  markSupportThreadReminderSent,
  SUPPORT_THREAD_REMINDER_METADATA_KEY,
} from '../utils/supportThreadReminderState';
import { getPendingScreeningSettings } from '../utils/pendingScreeningSettings';
import { IModerationQueueService } from './ModerationQueueService';
import { NotificationPresentationBuilder } from './NotificationPresentationBuilder';
import type { IStaleCaseDismissalService, StaleCaseDigest } from './StaleCaseDismissalService';
import {
  packDigest,
  staleCaseLines,
  staleCasesNeedStaff,
  type DigestMessage,
} from '../utils/staleCaseDigest';
import { CASE_AUTO_DISMISS_REPORT_LAST_SENT_AT_SETTING_KEY } from './staleCaseDismissal/policy';
import { REPORT_REVIEW_THREAD_TYPE, VERIFICATION_THREAD_TYPE_METADATA_KEY } from './ThreadManager';

const CASE_REVIEW_REMINDER_INTERVAL_MS = 15 * 60 * 1000;
const PENDING_SCREENING_DIGEST_MAX_MEMBERS = 25;
const PENDING_SCREENING_QUEUE_SYNC_MAX_MEMBERS = 100;
const DIGEST_HEADING = 'Daily moderation reminder';
const DIGEST_CONTINUED_HEADING = `${DIGEST_HEADING} (continued)`;
const NO_STALE_CASES: StaleCaseDigest = { warnings: [], dismissals: [] };

interface PendingScreeningDigest {
  readonly members: ServerMember[];
  readonly queueChannelId?: string;
  readonly thresholdDays: number;
}

export interface ICaseReviewReminderService {
  start(): void;
  stop(): void;
  runOnce(now?: Date): Promise<void>;
}

@injectable()
export class CaseReviewReminderService implements ICaseReviewReminderService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** Closures this process delivered but could not mark reported; the mark is retried, not the send. */
  private readonly deliveredUnrecorded = new Set<string>();
  private readonly presentationBuilder = new NotificationPresentationBuilder();

  constructor(
    @inject(TYPES.ServerRepository) private readonly serverRepository: IServerRepository,
    @inject(TYPES.VerificationEventRepository)
    private readonly verificationEventRepository: IVerificationEventRepository,
    @inject(TYPES.ConfigService) private readonly configService: IConfigService,
    @inject(TYPES.DiscordClient) private readonly client: Client,
    @inject(TYPES.ServerMemberRepository)
    @optional()
    private readonly serverMemberRepository?: IServerMemberRepository,
    @inject(TYPES.ModerationQueueService)
    @optional()
    private readonly moderationQueueService?: IModerationQueueService,
    @inject(TYPES.StaleCaseDismissalService)
    @optional()
    private readonly staleCaseDismissalService?: IStaleCaseDismissalService
  ) {}

  public start(): void {
    if (this.timer) {
      return;
    }

    void this.runOnce();
    this.timer = setInterval(() => {
      void this.runOnce();
    }, CASE_REVIEW_REMINDER_INTERVAL_MS);
  }

  public stop(): void {
    if (!this.timer) {
      return;
    }

    clearInterval(this.timer);
    this.timer = null;
  }

  public async runOnce(now = new Date()): Promise<void> {
    if (this.running) {
      return;
    }

    this.running = true;
    try {
      const servers = await this.serverRepository.findAllActive();
      for (const server of servers) {
        await this.processServer(server, now).catch((error) => {
          console.error(
            `Failed to process case review reminders for guild ${server.guild_id}:`,
            error
          );
        });
      }
    } finally {
      this.running = false;
    }
  }

  private async processServer(server: Server, now: Date): Promise<void> {
    // Closures run on every pass; only their report follows the digest cadence.
    const stale = await this.collectStaleCases(server, now);
    const pendingScreeningDigest = await this.collectLongPendingScreeningMembers(server, now);
    const settings = getCaseReviewReminderSettings(server.settings);
    const pendingCases = settings.enabled
      ? await this.verificationEventRepository.findReviewablePendingByServer(server.guild_id)
      : [];
    const lastCaseReviewDigestAt = this.parseDate(
      server.settings[CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY]
    );
    const lastAdminDigestAt =
      this.parseDate(server.settings[ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY]) ??
      lastCaseReviewDigestAt;
    const reviews = pendingCaseReviews(server.guild_id, pendingCases, settings, now.getTime());
    const reviewDue =
      (reviews.actionable.length > 0 || pendingScreeningDigest.members.length > 0) &&
      this.shouldSendDigest(lastAdminDigestAt, now, settings.repeatHours);
    const sent = await this.sendDueDigest(
      server,
      { reviews, screening: pendingScreeningDigest, stale, reviewDue },
      settings.repeatHours,
      now
    );
    const adminDigestSentAt = sent && reviewDue && reviews.actionable.length ? now : null;

    if (settings.enabled) {
      await this.processUserThreadReminders(
        pendingCases,
        settings,
        now,
        adminDigestSentAt ?? lastCaseReviewDigestAt
      );
    }
  }

  /** Returns whether a digest went out; inactivity content keeps its own cadence. */
  private async sendDueDigest(
    server: Server,
    content: {
      readonly reviews: CaseReviews;
      readonly screening: PendingScreeningDigest;
      readonly stale: StaleCaseDigest;
      readonly reviewDue: boolean;
    },
    repeatHours: number,
    now: Date
  ): Promise<boolean> {
    const { reviews, screening, stale, reviewDue } = content;
    const lastStaleReportAt = this.parseDate(
      server.settings[CASE_AUTO_DISMISS_REPORT_LAST_SENT_AT_SETTING_KEY]
    );
    const staleDue =
      (stale.warnings.length > 0 || stale.dismissals.length > 0) &&
      this.shouldSendDigest(lastStaleReportAt, now, repeatHours);
    if (!reviewDue && !staleDue) {
      await this.sendStaleCarryOver(server, stale, lastStaleReportAt, now);
      return false;
    }
    const sent = await this.sendAdminDigest(
      server,
      reviewDue ? reviews : { actionable: [], waiting: reviews.waiting },
      reviewDue ? screening : { ...screening, members: [] },
      stale,
      now,
      reviewDue
    ).catch((error) => {
      console.warn(`Failed to send admin reminder digest for guild ${server.guild_id}:`, error);
      return false;
    });
    if (sent && reviewDue && screening.members.length)
      await this.markPendingScreeningDigestSent(server, screening.members, now);
    return sent;
  }

  private async collectStaleCases(server: Server, now: Date): Promise<StaleCaseDigest> {
    const service = this.staleCaseDismissalService;
    if (!service) return NO_STALE_CASES;
    const stale = await service.sweep(server, now).catch((error) => {
      console.error(`Failed to run inactivity closures for guild ${server.guild_id}:`, error);
      return NO_STALE_CASES;
    });
    const delivered = stale.dismissals
      .map((dismissal) => dismissal.id)
      .filter((id) => this.deliveredUnrecorded.has(id));
    if (!delivered.length) return stale;
    if (await service.markReported(delivered, now))
      delivered.forEach((id) => this.deliveredUnrecorded.delete(id));
    return {
      ...stale,
      dismissals: stale.dismissals.filter((dismissal) => !delivered.includes(dismissal.id)),
    };
  }

  /** Commits closures to this send beforehand; false means nothing may be sent. */
  private async beginStaleReport(message: DigestMessage): Promise<boolean> {
    const service = this.staleCaseDismissalService;
    return !service || !message.dismissalIds.length || service.beginReport(message.dismissalIds);
  }

  private async releaseStaleReport(message: DigestMessage): Promise<void> {
    if (message.dismissalIds.length)
      await this.staleCaseDismissalService?.releaseReport(message.dismissalIds);
  }

  /** Re-sends closures that a failed earlier digest left unreported, without review content. */
  private async sendStaleCarryOver(
    server: Server,
    stale: StaleCaseDigest,
    lastStaleReportAt: Date | null,
    now: Date
  ): Promise<void> {
    const leftovers = stale.dismissals.filter(
      (dismissal) =>
        lastStaleReportAt !== null &&
        (dismissal.completed_at ?? dismissal.started_at).getTime() <= lastStaleReportAt.getTime()
    );
    if (!leftovers.length) return;
    const channel = await this.configService
      .getAdminChannel(server.guild_id)
      .catch(() => undefined);
    if (!channel) return;
    const lines = staleCaseLines({
      warnings: [],
      dismissals: leftovers,
      adminChannelId: channel.id,
    });
    // Leftovers that need a staff decision ping as they would have in the report they missed.
    const { content, roleIds } = withDigestRoles(
      DIGEST_CONTINUED_HEADING,
      staleCasesNeedStaff({ warnings: [], dismissals: leftovers })
        ? this.presentationBuilder.getCaseNotificationRoleIds(server)
        : []
    );
    await this.continueDigest(
      channel,
      packDigest(content, DIGEST_CONTINUED_HEADING, lines),
      now,
      0,
      roleIds
    );
  }

  /** Sends the remaining messages, recording delivery after each one so nothing repeats. */
  private async continueDigest(
    channel: TextChannel,
    messages: readonly DigestMessage[],
    now: Date,
    from: number,
    firstRoleIds: string[] = []
  ): Promise<void> {
    let roleIds = firstRoleIds;
    for (const message of messages.slice(from)) {
      if (!(await this.beginStaleReport(message))) return;
      try {
        await channel.send({
          content: message.content,
          allowedMentions: this.presentationBuilder.createAdminAllowedMentions(roleIds),
        });
        roleIds = [];
      } catch (error) {
        console.warn(`Failed to send admin digest continuation in ${channel.id}:`, error);
        await this.releaseStaleReport(message);
        return;
      }
      if (!(await this.recordStaleDelivery(message, now))) return;
    }
  }

  /** False when delivery was not persisted; further messages would risk repeats, so stop. */
  private async recordStaleDelivery(message: DigestMessage, now: Date): Promise<boolean> {
    const service = this.staleCaseDismissalService;
    if (!service) return true;
    const warned = message.warnings.length
      ? await service.recordWarnings(message.warnings, now)
      : true;
    const reported = message.dismissalIds.length
      ? await service.markReported(message.dismissalIds, now)
      : true;
    if (!reported) message.dismissalIds.forEach((id) => this.deliveredUnrecorded.add(id));
    return warned && reported;
  }

  private async collectLongPendingScreeningMembers(
    server: Server,
    now: Date
  ): Promise<PendingScreeningDigest> {
    const settings = getPendingScreeningSettings(server.settings);
    if (!this.serverMemberRepository) {
      return { members: [], thresholdDays: settings.longPendingDays };
    }

    if (!settings.enabled) {
      return { members: [], thresholdDays: settings.longPendingDays };
    }

    const thresholdAt = new Date(now.getTime() - settings.longPendingDays * 24 * 60 * 60 * 1000);
    const longPendingMembers = await this.serverMemberRepository.findLongPendingDiscordMembers(
      server.guild_id,
      thresholdAt,
      PENDING_SCREENING_QUEUE_SYNC_MAX_MEMBERS
    );

    const mirror = await this.moderationQueueService
      ?.upsertPendingScreeningMembers(
        server.guild_id,
        longPendingMembers,
        settings.longPendingDays,
        now
      )
      .catch((error) => {
        console.warn(
          `Failed to mirror long-pending screening members for guild ${server.guild_id} to the moderation queue:`,
          error
        );
        return null;
      });

    const digestMembers =
      await this.serverMemberRepository.findLongPendingDiscordMembersNeedingDigest(
        server.guild_id,
        thresholdAt,
        PENDING_SCREENING_DIGEST_MAX_MEMBERS
      );

    // Queue sync and digest queries have different limits. Require the same pending episode for every member.
    const fullyMirrored =
      mirror &&
      digestMembers.every(
        (member) =>
          member.discord_member_pending_since &&
          mirror.episodes.get(member.user_id) === member.discord_member_pending_since.getTime()
      );
    return {
      members: digestMembers,
      thresholdDays: settings.longPendingDays,
      queueChannelId: fullyMirrored ? mirror.channelId : undefined,
    };
  }

  private async markPendingScreeningDigestSent(
    server: Server,
    members: ServerMember[],
    now: Date
  ): Promise<void> {
    if (!this.serverMemberRepository) {
      return;
    }

    await this.serverMemberRepository
      .markDiscordMemberPendingDigestSent(
        server.guild_id,
        members.flatMap((member) =>
          member.discord_member_pending_since
            ? [{ userId: member.user_id, pendingSince: member.discord_member_pending_since }]
            : []
        ),
        now
      )
      .catch((error) => {
        console.warn(
          `Failed to mark pending screening digest as sent for guild ${server.guild_id}:`,
          error
        );
      });
  }

  private shouldSendDigest(lastSentAt: Date | null, now: Date, repeatHours: number): boolean {
    if (!lastSentAt) {
      return true;
    }

    return now.getTime() - lastSentAt.getTime() >= repeatHours * 60 * 60 * 1000;
  }

  private async sendAdminDigest(
    server: Server,
    reviews: CaseReviews,
    screening: PendingScreeningDigest,
    stale: StaleCaseDigest,
    now: Date,
    includesReview: boolean
  ): Promise<boolean> {
    const channel = await this.configService.getAdminChannel(server.guild_id);
    if (!channel) return false;
    const includeCases = reviews.actionable.length > 0;
    const digest = digestContent({
      heading: DIGEST_HEADING,
      reviews,
      adminChannelId: channel.id,
      screeningIds: screening.members.map((member) => member.user_id),
      queueChannelId: screening.queueChannelId,
      thresholdDays: screening.thresholdDays,
    });
    // A report of settled closures alone is a record, so it does not ping staff roles.
    const { content, roleIds } = withDigestRoles(
      digest,
      includesReview || staleCasesNeedStaff(stale)
        ? this.presentationBuilder.getCaseNotificationRoleIds(server)
        : []
    );
    const messages = packDigest(
      content,
      DIGEST_CONTINUED_HEADING,
      staleCaseLines({ ...stale, adminChannelId: channel.id })
    );
    if (!(await this.beginStaleReport(messages[0]))) {
      // Closures wait for a later run; the rest of the reminder must not wait with them.
      if (!includesReview && !stale.warnings.length) return false;
      return this.sendAdminDigest(
        server,
        reviews,
        screening,
        { ...stale, dismissals: [] },
        now,
        includesReview
      );
    }
    try {
      await channel.send({
        content: messages[0].content,
        allowedMentions: this.presentationBuilder.createAdminAllowedMentions(roleIds),
        components: reviewComponents(
          server.guild_id,
          includeCases,
          includeCases || reviews.waiting.length > 0
        ),
      });
    } catch (error) {
      await this.releaseStaleReport(messages[0]);
      throw error;
    }
    await this.stampAdminDigestSent(server.guild_id, now, {
      includesReview,
      includesCaseReview: includeCases,
      includesInactivity: stale.warnings.length > 0 || stale.dismissals.length > 0,
    });
    if (await this.recordStaleDelivery(messages[0], now))
      await this.continueDigest(channel, messages, now, 1);
    return true;
  }

  // Each window advances only for content the message carried, so later content is not delayed.
  private async stampAdminDigestSent(
    guildId: string,
    now: Date,
    sent: {
      readonly includesReview: boolean;
      readonly includesCaseReview: boolean;
      readonly includesInactivity: boolean;
    }
  ): Promise<void> {
    try {
      const sentAt = now.toISOString();
      await this.configService.updateServerSettings(guildId, {
        ...(sent.includesReview
          ? { [ADMIN_REMINDER_DIGEST_LAST_SENT_AT_SETTING_KEY]: sentAt }
          : {}),
        ...(sent.includesCaseReview
          ? { [CASE_REVIEW_DIGEST_LAST_SENT_AT_SETTING_KEY]: sentAt }
          : {}),
        ...(sent.includesInactivity
          ? { [CASE_AUTO_DISMISS_REPORT_LAST_SENT_AT_SETTING_KEY]: sentAt }
          : {}),
      });
    } catch (error) {
      console.error(`Failed to stamp admin reminder digest metadata for ${guildId}:`, error);
    }
  }

  private async processUserThreadReminders(
    pendingCases: VerificationEvent[],
    settings: ReturnType<typeof getCaseReviewReminderSettings>,
    now: Date,
    lastAdminDigestAt: Date | null
  ): Promise<void> {
    for (const verificationEvent of pendingCases) {
      await this.processUserThreadReminder(
        verificationEvent,
        settings,
        now,
        lastAdminDigestAt
      ).catch((error) => {
        console.warn(
          `Failed to process support-thread reminder for case ${verificationEvent.id}:`,
          error
        );
      });
    }
  }

  private async processUserThreadReminder(
    verificationEvent: VerificationEvent,
    settings: ReturnType<typeof getCaseReviewReminderSettings>,
    now: Date,
    lastAdminDigestAt: Date | null
  ): Promise<void> {
    if (!this.isUserFacingSupportCase(verificationEvent)) {
      return;
    }

    const plan = buildCaseReminderPlan(verificationEvent, settings, now, {
      lastAdminDigestAt,
      supportsUserReminder: true,
    });
    if (!plan.nextUserReminderAt || plan.nextUserReminderAt.getTime() > now.getTime()) {
      return;
    }

    const thread = await this.fetchSupportThread(verificationEvent);
    if (!thread) {
      return;
    }

    // Recheck after channel lookup, which can overlap departure or resolution.
    const latest = await this.verificationEventRepository.findById(verificationEvent.id);
    if (!latest || !this.isUserFacingSupportCase(latest)) return;
    const member = await this.serverMemberRepository?.findByServerAndUser(
      latest.server_id,
      latest.user_id
    );
    if (member && member.verification_status !== VerificationStatus.PENDING) return;
    const latestPlan = buildCaseReminderPlan(latest, settings, now, {
      lastAdminDigestAt,
      supportsUserReminder: true,
    });
    if (!latestPlan.nextUserReminderAt || latestPlan.nextUserReminderAt > now) return;

    await thread.send({
      content: renderSupportThreadReminder(latest, now),
      allowedMentions: {
        parse: [],
        users: [verificationEvent.user_id],
        roles: [],
        repliedUser: false,
      },
    });

    const reminderPatch = markSupportThreadReminderSent(latest.metadata, now);
    await this.verificationEventRepository.patchMetadata(
      latest.id,
      {
        [SUPPORT_THREAD_REMINDER_METADATA_KEY]: reminderPatch[SUPPORT_THREAD_REMINDER_METADATA_KEY],
      },
      { touchUpdatedAt: false }
    );
  }

  private isUserFacingSupportCase(verificationEvent: VerificationEvent): boolean {
    if (verificationEvent.status !== VerificationStatus.PENDING || !verificationEvent.thread_id) {
      return false;
    }

    const metadata = this.metadataToRecord(verificationEvent.metadata);
    return (
      metadata.membership_state !== 'left_or_removed' &&
      metadata[VERIFICATION_THREAD_TYPE_METADATA_KEY] !== REPORT_REVIEW_THREAD_TYPE
    );
  }

  private async fetchSupportThread(
    verificationEvent: VerificationEvent
  ): Promise<ThreadChannel | null> {
    if (!verificationEvent.thread_id) {
      return null;
    }

    const channel = await this.client.channels.fetch(verificationEvent.thread_id).catch(() => null);
    return channel?.isThread() ? channel : null;
  }

  private metadataToRecord(metadata: unknown): Record<string, unknown> {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      return {};
    }

    return { ...(metadata as Record<string, unknown>) };
  }

  private parseDate(value: unknown): Date | null {
    if (typeof value !== 'string') {
      return null;
    }

    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
}
