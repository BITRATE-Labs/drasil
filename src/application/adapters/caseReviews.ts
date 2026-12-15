import { createHmac, randomBytes } from 'node:crypto';
import { authorizeAttention, type ActionContext, type AuthorityPort } from '@drasil/application';
import type { IConfigService } from '../../config/ConfigService';
import type { IVerificationEventRepository } from '../../repositories/VerificationEventRepository';
import { CASE_REVIEW_DIGEST_TAKE_PREFIX } from '../../utils/caseReviewDigestCustomIds';
import { getCaseReviewReminderSettings } from '../../utils/caseReviewReminderSettings';
import {
  canTakeReview,
  isReviewable,
  pendingCaseReviews,
  REVIEW_DELAY,
  type CaseReviews,
  type PendingReview,
} from '../../utils/caseReviewQueue';

const PREVIEW_TTL = 10 * 60 * 1000;
interface ReviewOffer {
  readonly customId: string;
  readonly deadline: number;
}

export interface BotCaseReviews {
  load(context: ActionContext, caseId?: string): Promise<CaseReviews | null>;
  offer(actorId: string, review: PendingReview): ReviewOffer | null;
  take(
    context: ActionContext,
    customId: string
  ): Promise<'denied' | 'changed' | { ownerId: string; deadline: number; userId: string }>;
}

export function createBotCaseReviews(
  {
    verificationEventRepository: repository,
    configService,
  }: {
    verificationEventRepository: IVerificationEventRepository;
    configService: IConfigService;
  },
  authority: AuthorityPort
): BotCaseReviews {
  // Only the moderator shown this snapshot may schedule it, and only for that deadline.
  const key = randomBytes(32);
  function control(actorId: string, review: PendingReview, deadline: number): string {
    const signature = createHmac('sha256', key)
      .update(JSON.stringify([actorId, review.item.event, deadline]))
      .digest('base64url')
      .slice(0, 22);
    return `${CASE_REVIEW_DIGEST_TAKE_PREFIX}${review.item.id}:${deadline}:${signature}`;
  }
  async function settingsFor(
    guildId: string
  ): Promise<ReturnType<typeof getCaseReviewReminderSettings>> {
    const server = await configService.getServerConfig(guildId, {
      forceRefresh: true,
      failOnReadError: true,
    });
    return getCaseReviewReminderSettings(server.settings);
  }
  return {
    async load(context, caseId): Promise<CaseReviews | null> {
      if (await authorizeAttention(context, authority)) return null;
      const settings = await settingsFor(context.guildId);
      const cases =
        caseId === undefined
          ? await repository.findReviewablePendingByServer(context.guildId)
          : [await repository.findById(caseId, { includeReviewCheck: true })].filter((event) =>
              isReviewable(event, context.guildId)
            );
      return pendingCaseReviews(context.guildId, cases, settings, Date.now());
    },
    offer(actorId, review): ReviewOffer | null {
      if (!canTakeReview(review)) return null;
      const deadline = Date.now() + REVIEW_DELAY;
      return { customId: control(actorId, review, deadline), deadline };
    },
    async take(context, customId): ReturnType<BotCaseReviews['take']> {
      if (context.actor.kind !== 'user' || (await authorizeAttention(context, authority)))
        return 'denied';
      const ownerId = context.actor.userId;
      const [id, value] = customId.slice(CASE_REVIEW_DIGEST_TAKE_PREFIX.length).split(':');
      const deadline = Number(value);
      const age = Date.now() + REVIEW_DELAY - deadline;
      if (
        !/^[\w-]{1,36}$/.test(id) ||
        !Number.isSafeInteger(deadline) ||
        age < 0 ||
        age > PREVIEW_TTL
      )
        return 'changed';
      const settings = await settingsFor(context.guildId);
      const event = await repository.findById(id, { includeReviewCheck: true });
      if (!isReviewable(event, context.guildId)) return 'changed';
      const { actionable } = pendingCaseReviews(context.guildId, [event], settings, Date.now());
      if (
        !actionable.length ||
        !canTakeReview(actionable[0]) ||
        control(ownerId, actionable[0], deadline) !== customId
      )
        return 'changed';
      const saved = await repository.scheduleCaseReview(event, ownerId, new Date(deadline));
      return saved ? { ownerId, deadline, userId: event.user_id } : 'changed';
    },
  };
}
