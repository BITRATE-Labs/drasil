import { createDiscordActionContext } from '../../application/context';
import {
  ButtonInteraction,
  ButtonBuilder,
  MessageFlags,
  ActionRowBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from 'discord.js';
import {
  buildCaseReviewDigestPageCustomId,
  buildCaseReviewDigestSelectCustomId,
  CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID,
  CASE_REVIEW_DIGEST_NEXT_CUSTOM_ID,
  CASE_REVIEW_DIGEST_TAKE_PREFIX,
  parseCaseReviewDigestPageCustomId,
  parseCaseReviewDigestSelectCustomId,
} from '../../utils/caseReviewDigestCustomIds';
import { reviewOptionDescription, reviewTime } from '../../utils/caseReviewPresentation';
import { buildAdminModerationInboxUrl } from '../../utils/publicWebLinks';
import type { InteractionDependencies } from './dependencies';
import { replyPermissionDenied, hasAnyPermission, getModerationPermissions } from './permissions';
import {
  respondToReview,
  resolveUserDisplayLabels,
  truncateSelectText,
  webLinkButton,
} from './presentation';
import { showAdminActionsMenu } from './caseMenu';

const CASE_REVIEW_DIGEST_PAGE_SIZE = 25;

async function handleCurrentCaseReview(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  customId: string
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const context = createDiscordActionContext({
    guildId,
    userId: interaction.user.id,
    requestId: interaction.id,
  });
  const reviews = deps.application?.caseReviews;
  if (!reviews) {
    await interaction.editReply('Case review is unavailable. Try again shortly.');
    return;
  }
  const denied = 'You need moderation permissions to review open cases.';
  if (customId.startsWith(CASE_REVIEW_DIGEST_TAKE_PREFIX)) {
    const result = await reviews.take(context, customId);
    if (result === 'denied') return replyPermissionDenied(interaction, denied);
    const content =
      result === 'changed'
        ? 'The case changed or this control expired. Review the current queue.'
        : `<@${result.ownerId}> will review <@${result.userId}> by ${reviewTime(result.deadline)}. Access and member reminders stay unchanged.`;
    return respondToReview(interaction, guildId, content);
  }
  const queue = await reviews.load(context);
  if (!queue) return replyPermissionDenied(interaction, denied);
  if (!queue.actionable.length)
    return respondToReview(interaction, guildId, 'No cases need review right now.', false);
  const [next] = queue.actionable;
  await showAdminActionsMenu(
    deps,
    interaction,
    guildId,
    {
      action: 'menu',
      surface: 'case',
      userId: next.item.event.user_id,
      verificationEventId: next.item.id,
    },
    next
  );
}

export async function handleCaseReviewDigestButtonInteraction(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  customId: string
): Promise<void> {
  if (!(await hasAnyPermission(deps, interaction, guildId, getModerationPermissions()))) {
    await replyPermissionDenied(
      interaction,
      'You need moderation permissions to review open cases.'
    );
    return;
  }

  if (
    customId === CASE_REVIEW_DIGEST_NEXT_CUSTOM_ID ||
    customId.startsWith(CASE_REVIEW_DIGEST_TAKE_PREFIX)
  ) {
    await handleCurrentCaseReview(deps, interaction, guildId, customId);
    return;
  }
  const page =
    customId === CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID
      ? 0
      : parseCaseReviewDigestPageCustomId(customId);
  if (page === null) {
    await interaction.reply({
      content: 'Unknown case digest page.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await showCaseReviewDigestSelector(deps, interaction, guildId, page, {
    update: customId !== CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID,
  });
}

export async function handleCaseReviewDigestSelectInteraction(
  deps: InteractionDependencies,
  interaction: StringSelectMenuInteraction,
  guildId: string
): Promise<void> {
  if (parseCaseReviewDigestSelectCustomId(interaction.customId) === null) {
    await interaction.reply({
      content: 'Unknown case digest selection.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!(await hasAnyPermission(deps, interaction, guildId, getModerationPermissions()))) {
    await replyPermissionDenied(
      interaction,
      'You need moderation permissions to review open cases.'
    );
    return;
  }

  const selectedCaseId = interaction.values[0];
  if (!selectedCaseId) {
    await interaction.reply({
      content: 'No case was selected.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const current = await deps.application?.caseReviews.load(
    createDiscordActionContext({
      guildId,
      userId: interaction.user.id,
      requestId: interaction.id,
    }),
    selectedCaseId
  );
  if (!current)
    return replyPermissionDenied(
      interaction,
      'You need moderation permissions to review open cases.'
    );
  if (!current.actionable.length && !current.waiting.length)
    return respondToReview(interaction, guildId, 'That case is no longer pending.');
  const [selected] = current.actionable.length ? current.actionable : current.waiting;
  await showAdminActionsMenu(
    deps,
    interaction,
    guildId,
    {
      action: 'menu',
      surface: 'case',
      userId: selected.item.event.user_id,
      verificationEventId: selected.item.id,
    },
    selected
  );
}

async function showCaseReviewDigestSelector(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  page: number,
  options: { update: boolean }
): Promise<void> {
  if (options.update) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = await deps.application?.caseReviews.load(
    createDiscordActionContext({
      guildId,
      userId: interaction.user.id,
      requestId: interaction.id,
    })
  );
  if (!queue)
    return replyPermissionDenied(
      interaction,
      'You need moderation permissions to review open cases.'
    );
  const sortedCases = [...queue.actionable, ...queue.waiting];
  if (sortedCases.length === 0) {
    await interaction.editReply({
      content: 'There are no pending cases for this server.',
      components: [],
    });
    return;
  }

  const pageCount = Math.ceil(sortedCases.length / CASE_REVIEW_DIGEST_PAGE_SIZE);
  const safePage = Math.min(Math.max(page, 0), pageCount - 1);
  const pageCases = sortedCases.slice(
    safePage * CASE_REVIEW_DIGEST_PAGE_SIZE,
    (safePage + 1) * CASE_REVIEW_DIGEST_PAGE_SIZE
  );
  const userLabels = await resolveUserDisplayLabels(
    deps,
    guildId,
    pageCases.flatMap(({ item }) =>
      item.ownerId ? [item.event.user_id, item.ownerId] : [item.event.user_id]
    )
  );
  const selector = new StringSelectMenuBuilder()
    .setCustomId(buildCaseReviewDigestSelectCustomId(safePage))
    .setPlaceholder('Choose a pending case')
    .addOptions(
      pageCases.map((review) => ({
        label: truncateSelectText(
          `Case for ${userLabels.get(review.item.event.user_id) ?? review.item.event.user_id}`,
          100
        ),
        description: truncateSelectText(reviewOptionDescription(review, userLabels), 100),
        value: review.item.id,
      }))
    );
  const components: Array<
    ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>
  > = [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selector)];

  if (pageCount > 1) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(buildCaseReviewDigestPageCustomId(Math.max(safePage - 1, 0)))
          .setLabel('Previous')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(safePage === 0),
        new ButtonBuilder()
          .setCustomId(buildCaseReviewDigestPageCustomId(Math.min(safePage + 1, pageCount - 1)))
          .setLabel('Next')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(safePage >= pageCount - 1)
      )
    );
  }

  const webQueueUrl = buildAdminModerationInboxUrl(guildId);
  if (webQueueUrl) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        webLinkButton('Open Web Queue', webQueueUrl)
      )
    );
  }

  const response = {
    content: `Open cases for this server (${sortedCases.length} total). Page ${safePage + 1}/${pageCount}.`,
    components,
    allowedMentions: { parse: [] },
  };

  await interaction.editReply(response);
}
