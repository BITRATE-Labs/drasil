import { handleCaptchaImageInteraction } from '../captchaImageInteractions';
import { createBotCaptchaImageActions } from '../../application/adapters/captchaImage';
import { McpCommandHandler } from '../McpCommandHandler';
import { createDiscordActionContext } from '../../application/context';
import { ButtonInteraction, MessageFlags, StringSelectMenuInteraction } from 'discord.js';
import {
  ADMIN_ACTION_CUSTOM_ID_PREFIX,
  parseAdminActionCustomId,
  type ParsedAdminActionCustomId,
} from '../../utils/adminActionCustomIds';
import {
  CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID,
  CASE_REVIEW_DIGEST_NEXT_CUSTOM_ID,
  CASE_REVIEW_DIGEST_TAKE_PREFIX,
  CASE_REVIEW_DIGEST_PAGE_CUSTOM_ID_PREFIX,
  CASE_REVIEW_DIGEST_SELECT_CUSTOM_ID_PREFIX,
} from '../../utils/caseReviewDigestCustomIds';
import { REPORT_USER_INITIATE_CUSTOM_ID } from '../ReportInteractionHandler';
import {
  handleSlashCommandConfirmationButton,
  isSlashCommandConfirmationCustomId,
} from '../../utils/slashCommandConfirmations';
import { ModerationQueueService } from '../../services/ModerationQueueService';
import type { InteractionDependencies } from './dependencies';
import { EXPIRED_MODERATION_FORM, showModerationForm } from './moderationForms';
import {
  handleCaseReviewDigestButtonInteraction,
  handleCaseReviewDigestSelectInteraction,
} from './caseReviews';
import { handleObservedButtonInteraction } from './observedActions';
import { hasAnyPermission, getModerationPermissions, replyPermissionDenied } from './permissions';
import {
  showLegacyAdminActionConfirmation,
  getAdminActionConfirmation,
  showAdminActionConfirmation,
} from './confirmations';
import { handleHistoryButton } from './caseActions';
import { showAdminActionsMenu } from './caseMenu';
import { showCaptchaBypassModal } from './captcha';
import { executeConfirmedAdminAction } from './confirmedActions';

export async function handleButtonInteraction(
  deps: InteractionDependencies,
  interaction: ButtonInteraction
): Promise<void> {
  if (
    await handleCaptchaImageInteraction(
      interaction,
      deps.application?.captchaImage ?? createBotCaptchaImageActions(null)
    )
  )
    return;
  const customId = interaction.customId;
  if (customId.startsWith('mcp:')) {
    await new McpCommandHandler(deps.application?.mcp).handleButtonInteraction(interaction);
    return;
  }

  if (!interaction.guildId) {
    await interaction.reply({
      content: 'This button can only be used in a server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const guildId = interaction.guildId;

  try {
    await routeGuildButton(deps, interaction, guildId, customId);
  } catch (error) {
    console.error('Error handling button interaction:', error);
    const response = {
      content: 'An error occurred while processing your request.',
      flags: MessageFlags.Ephemeral,
    } as const;
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(response);
    } else {
      await interaction.reply(response);
    }
  }
}

async function routeGuildButton(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  customId: string
): Promise<void> {
  // Exact-match IDs must be routed before parsing action/user IDs.
  if (customId === REPORT_USER_INITIATE_CUSTOM_ID) {
    await deps.reportInteractionHandler.handleReportUserInitiate(interaction);
    return;
  }

  if (deps.reportInteractionHandler.isReportIntakeConfirmCustomId(customId)) {
    await deps.reportInteractionHandler.handleReportIntakeConfirm(interaction, customId);
    return;
  }

  if (deps.reportInteractionHandler.isReportIntakeAdminActionCustomId(customId)) {
    await deps.reportInteractionHandler.handleReportIntakeAdminAction(interaction, customId);
    return;
  }

  if (isSlashCommandConfirmationCustomId(customId)) {
    await handleSlashCommandConfirmationButton(interaction);
    return;
  }

  if (customId.startsWith('moderation_action_confirm:')) {
    // The previous native flow stored its confirmation in the old process.
    await interaction.reply({
      content: EXPIRED_MODERATION_FORM,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const queueAcknowledgeItemId = ModerationQueueService.parseAcknowledgeCustomId(customId);
  if (queueAcknowledgeItemId) {
    await handleQueueAcknowledgeButtonInteraction(
      deps,
      interaction,
      guildId,
      queueAcknowledgeItemId
    );
    return;
  }

  if (
    customId === CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID ||
    customId === CASE_REVIEW_DIGEST_NEXT_CUSTOM_ID ||
    customId.startsWith(CASE_REVIEW_DIGEST_TAKE_PREFIX) ||
    customId.startsWith(`${CASE_REVIEW_DIGEST_PAGE_CUSTOM_ID_PREFIX}:`)
  ) {
    await handleCaseReviewDigestButtonInteraction(deps, interaction, guildId, customId);
    return;
  }

  if (customId.startsWith(`${ADMIN_ACTION_CUSTOM_ID_PREFIX}:`)) {
    await handleAdminActionsButtonInteraction(deps, interaction, guildId, customId);
    return;
  }

  if (customId.startsWith('observed:')) {
    await handleObservedButtonInteraction(deps, interaction, guildId, customId);
    return;
  }

  await handleLegacyCaseButton(deps, interaction, guildId, customId);
}

// These case buttons predate the prefixed admin IDs. Keep each action's original denial message.
const legacyCaseActions = new Map<string, { action: string; denial: string }>([
  ['verify', { action: 'verify', denial: 'You need moderation permissions to verify a user.' }],
  ['restrict', { action: 'repair', denial: 'You need moderation permissions to repair a case.' }],
  [
    'close',
    { action: 'close_no_action', denial: 'You need moderation permissions to close a case.' },
  ],
  [
    'thread',
    {
      action: 'thread',
      denial: 'You need moderation permissions to create a verification thread.',
    },
  ],
  ['history', { action: 'history', denial: 'You need moderation permissions to view history.' }],
  [
    'reopen',
    { action: 'reopen', denial: 'You need moderation permissions to reopen verification.' },
  ],
]);

async function handleLegacyCaseButton(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  customId: string
): Promise<void> {
  const [action, targetUserId] = customId.split('_');
  const target = legacyCaseActions.get(action);
  if (!targetUserId || (!target && action !== 'ban')) {
    await interaction.reply({
      content: 'Unknown button action',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!target) {
    await showModerationForm(deps, interaction, guildId, targetUserId, 'ban', {
      kind: 'case',
    });
    return;
  }
  if (!(await hasAnyPermission(deps, interaction, guildId, getModerationPermissions()))) {
    await replyPermissionDenied(interaction, target.denial);
    return;
  }
  if (target.action === 'history') {
    await handleHistoryButton(deps, interaction, guildId, targetUserId);
    return;
  }
  await showLegacyAdminActionConfirmation(deps, interaction, {
    action: target.action,
    surface: 'case',
    userId: targetUserId,
  });
}

async function handleQueueAcknowledgeButtonInteraction(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  itemId: string
): Promise<void> {
  if (!deps.application) {
    await interaction.reply({
      content: 'Live moderation queue support is unavailable in this process.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await deps.application.attention.acknowledge(
    createDiscordActionContext({
      guildId,
      userId: interaction.user.id,
      requestId: interaction.id,
    }),
    { itemId }
  );
  if (result.kind === 'denied') {
    await replyPermissionDenied(
      interaction,
      'You need moderation permissions to acknowledge queue reminders.'
    );
    return;
  }
  await interaction.editReply(
    result.outcome.status === 'acknowledged'
      ? 'Queue reminder acknowledged.'
      : 'That queue reminder was already handled.'
  );
}

export async function handleStringSelectMenuInteraction(
  deps: InteractionDependencies,
  interaction: StringSelectMenuInteraction
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply({
      content: 'This menu can only be used in a server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (interaction.customId.startsWith(`${CASE_REVIEW_DIGEST_SELECT_CUSTOM_ID_PREFIX}:`)) {
    await handleCaseReviewDigestSelectInteraction(deps, interaction, interaction.guildId);
    return;
  }

  await interaction.reply({
    content: 'Unknown selection.',
    flags: MessageFlags.Ephemeral,
  });
}

async function handleAdminActionsButtonInteraction(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  customId: string
): Promise<void> {
  const parsed = parseAdminActionCustomId(customId);
  if (!parsed) {
    await interaction.reply({
      content: 'Unknown admin action.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const normalizedParsed = normalizeLegacyAdminAction(parsed);

  if (normalizedParsed.action === 'cancel') {
    await interaction.update({ content: 'Cancelled.', components: [] });
    return;
  }

  if (normalizedParsed.action === 'menu') {
    await showAdminActionsMenu(deps, interaction, guildId, normalizedParsed);
    return;
  }

  if (normalizedParsed.action === 'history') {
    if (!(await hasAnyPermission(deps, interaction, guildId, getModerationPermissions()))) {
      await replyPermissionDenied(interaction, 'You need moderation permissions to view history.');
      return;
    }
    if (normalizedParsed.surface === 'observed') {
      await deps.notificationManager.handleHistoryButtonClick(interaction, normalizedParsed.userId);
    } else {
      await handleHistoryButton(deps, interaction, guildId, normalizedParsed.userId);
    }
    return;
  }

  // Already-shipped kick confirmation buttons still open a form, never enforce on click.
  if (
    [
      'ban',
      'kick',
      'confirm_kick',
      'observed_ban',
      'observed_kick',
      'confirm_observed_kick',
    ].includes(normalizedParsed.action)
  ) {
    await openEnforcementForm(deps, interaction, guildId, normalizedParsed);
    return;
  }

  if (normalizedParsed.action === 'captcha_bypass') {
    await showCaptchaBypassModal(deps, interaction, guildId, normalizedParsed);
    return;
  }

  if (normalizedParsed.action.startsWith('confirm_')) {
    await executeConfirmedAdminAction(deps, interaction, guildId, normalizedParsed);
    return;
  }

  const confirmation = getAdminActionConfirmation(normalizedParsed);
  if (!confirmation) {
    await interaction.reply({
      content: 'Unknown admin action.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await showAdminActionConfirmation(deps, interaction, normalizedParsed, confirmation);
}

async function openEnforcementForm(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  normalizedParsed: ParsedAdminActionCustomId
): Promise<void> {
  const { action, surface, userId, detectionEventId } = normalizedParsed;
  if (
    action.includes('observed_') !== (surface === 'observed') ||
    (surface === 'observed' && !detectionEventId)
  ) {
    await interaction.reply({
      content:
        'This action no longer matches the selected case or alert. Refresh it before acting.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await showModerationForm(
    deps,
    interaction,
    guildId,
    userId,
    action.endsWith('kick') ? 'kick' : 'ban',
    surface === 'observed' && detectionEventId
      ? { kind: 'observed', detectionEventId }
      : { kind: 'case' }
  );
}

function normalizeLegacyAdminAction(parsed: ParsedAdminActionCustomId): ParsedAdminActionCustomId {
  switch (parsed.action) {
    case 'restrict_user':
      return { ...parsed, action: 'repair' };
    case 'lift_restriction':
      return { ...parsed, action: 'close_no_action' };
    case 'confirm_restrict_user':
      return { ...parsed, action: 'confirm_repair' };
    case 'confirm_lift_restriction':
      return { ...parsed, action: 'confirm_close_no_action' };
    default:
      return parsed;
  }
}
