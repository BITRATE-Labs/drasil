import {
  ButtonInteraction,
  ButtonBuilder,
  MessageFlags,
  PermissionFlagsBits,
  ButtonStyle,
  StringSelectMenuInteraction,
} from 'discord.js';
import {
  CaseAttentionState,
  CaseKind,
  CaptchaChallengeStatus,
  DetectionType,
  VerificationStatus,
  type VerificationEvent,
} from '../../repositories/types';
import { getCaseResponderSettings } from '../../utils/caseResponderSettings';
import { type ParsedAdminActionCustomId } from '../../utils/adminActionCustomIds';
import { isReviewable, type PendingReview } from '../../utils/caseReviewQueue';
import {
  caseRoleDescription,
  reviewDescription,
  reviewInstruction,
  reviewTime,
  reviewLink,
} from '../../utils/caseReviewPresentation';
import {
  buildAdminCaseDetailUrl,
  buildAdminModerationInboxUrl,
  buildCaseRulesUrl,
} from '../../utils/publicWebLinks';
import { getAccountQuarantineSettings } from '../../utils/accountQuarantineSettings';
import { getCaptchaSettings } from '../../utils/captchaSettings';
import type { InteractionDependencies } from './dependencies';
import {
  webLinkButton,
  createButtonRows,
  respondToReview,
  hasMemberLeft,
  adminActionButton,
  getAdminChannelId,
  resolveUserDisplayLabel,
  formatVerificationCaseLinks,
} from './presentation';
import {
  hasAnyPermission,
  getModerationPermissions,
  replyPermissionDenied,
  isUserBanned,
  canUseModeratorBanAction,
  canUseModeratorKickAction,
} from './permissions';
import { resolveCaseControlBinding } from './applicationActions';

type MenuInteraction = ButtonInteraction | StringSelectMenuInteraction;

interface MenuPermissions {
  hasModerationPermission: boolean;
  hasBanMembersPermission: boolean;
  hasKickMembersPermission: boolean;
}

interface CaseMenuState extends MenuPermissions {
  selectedCase: VerificationEvent;
  activeCase: VerificationEvent | null;
  memberLeft: boolean;
  alreadyBanned: boolean;
  canBan: boolean;
  canKick: boolean;
  accountQuarantineEnabled: boolean;
  captchaSettings: ReturnType<typeof getCaptchaSettings>;
  pendingCases: VerificationEvent[];
}

async function isCaseResponder(
  deps: InteractionDependencies,
  interaction: MenuInteraction,
  guildId: string
): Promise<boolean> {
  // A responder can suggest from the thread they can see. This grants no menu
  // privileges, and the web action independently verifies staff and thread access.
  const config = await deps.configService
    .getServerConfig(guildId, { forceRefresh: true, failOnReadError: true })
    .catch(() => null);
  if (!config) return false;
  const roles = getCaseResponderSettings(config.settings).roleIds.filter((id) => id !== guildId);
  if (!roles.length) return false;
  const guild = await deps.client.guilds.fetch(guildId).catch(() => null);
  if (guild?.id !== guildId) return false;
  const member = await guild.members
    .fetch({ user: interaction.user.id, force: true })
    .catch(() => null);
  if (
    member?.id !== interaction.user.id ||
    member.guild.id !== guildId ||
    !roles.some((id) => member.roles.cache.has(id))
  )
    return false;
  return true;
}

async function responderRulesLink(
  deps: InteractionDependencies,
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  guildId: string,
  parsed: ParsedAdminActionCustomId,
  selectedCase?: VerificationEvent
): Promise<ButtonBuilder | null> {
  if (!(await isCaseResponder(deps, interaction, guildId))) return null;
  const event =
    selectedCase ??
    (parsed.verificationEventId
      ? await deps.verificationEventRepository.findById(parsed.verificationEventId)
      : await deps.verificationEventRepository.findByThreadId(interaction.channelId));
  if (
    !event?.thread_id ||
    event.thread_id !== interaction.channelId ||
    event.server_id !== guildId ||
    event.user_id !== parsed.userId ||
    (parsed.verificationEventId && event.id !== parsed.verificationEventId)
  )
    return null;
  const url = buildCaseRulesUrl(guildId, event.id);
  return url ? webLinkButton('Rules for future cases', url) : null;
}

export async function showAdminActionsMenu(
  deps: InteractionDependencies,
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  guildId: string,
  parsed: ParsedAdminActionCustomId,
  review?: PendingReview
): Promise<void> {
  const hasModerationPermission = await hasAnyPermission(
    deps,
    interaction,
    guildId,
    getModerationPermissions()
  );
  const hasBanMembersPermission = await hasAnyPermission(deps, interaction, guildId, [
    PermissionFlagsBits.BanMembers,
  ]);
  const hasKickMembersPermission = await hasAnyPermission(deps, interaction, guildId, [
    PermissionFlagsBits.KickMembers,
  ]);

  if (!hasModerationPermission && !hasBanMembersPermission && !hasKickMembersPermission) {
    await showResponderAccess(deps, interaction, guildId, parsed, review);
    return;
  }
  const permissions = {
    hasModerationPermission,
    hasBanMembersPermission,
    hasKickMembersPermission,
  };
  if (parsed.surface === 'observed') {
    await showObservedAdminActionsMenu(deps, interaction, guildId, parsed, permissions);
    return;
  }
  const selectedCaseId =
    parsed.verificationEventId ??
    (await resolveCaseControlBinding(deps, interaction, guildId, parsed.userId));
  parsed = { ...parsed, verificationEventId: selectedCaseId };
  // Use a single case and challenge snapshot for the instructions and the control IDs.
  const selectedCase = await deps.verificationEventRepository.findById(selectedCaseId, {
    includeReviewCheck: true,
  });
  if (
    review &&
    (!isReviewable(selectedCase, guildId) ||
      JSON.stringify(selectedCase) !== JSON.stringify(review.item.event))
  ) {
    await respondToReview(interaction, guildId, 'This case changed. Review the current queue.');
    return;
  }
  if (
    !selectedCase ||
    selectedCase.server_id !== guildId ||
    selectedCase.user_id !== parsed.userId
  ) {
    throw new Error('The case menu is no longer bound to a stored case.');
  }
  const state = await loadCaseMenuState(deps, guildId, parsed, selectedCase, permissions);
  const { actionButtons, retryOffered } = buildCaseControls(deps, parsed, state);
  const buttons = [...actionButtons];
  await appendCaseLinks(deps, interaction, guildId, parsed, state, buttons);

  const adminChannelId = await getAdminChannelId(deps, guildId);
  const userLabel = await resolveUserDisplayLabel(deps, guildId, parsed.userId);
  const details = describeCaseMenu(
    deps,
    interaction,
    guildId,
    state,
    userLabel,
    adminChannelId,
    buttons,
    actionButtons.length,
    retryOffered,
    review
  );
  const payload = {
    content: details.join('\n'),
    allowedMentions: { parse: [] },
    components: createButtonRows(buttons),
  };
  if (interaction.deferred) await interaction.editReply(payload);
  else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

async function showResponderAccess(
  deps: InteractionDependencies,
  interaction: MenuInteraction,
  guildId: string,
  parsed: ParsedAdminActionCustomId,
  review?: PendingReview
): Promise<void> {
  if (parsed.surface === 'case' && !review) {
    if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const link = await responderRulesLink(deps, interaction, guildId, parsed);
    if (link) {
      await interaction.editReply({
        content: 'Suggest a rule for administrator review. This case stays unchanged.',
        allowedMentions: { parse: [] },
        components: createButtonRows([link]),
      });
      return;
    }
  }
  await replyPermissionDenied(interaction, 'You need moderation permissions to use admin actions.');
}

async function loadCaseMenuState(
  deps: InteractionDependencies,
  guildId: string,
  parsed: ParsedAdminActionCustomId,
  selectedCase: VerificationEvent,
  permissions: MenuPermissions
): Promise<CaseMenuState> {
  const { hasBanMembersPermission, hasKickMembersPermission } = permissions;
  const activeCase = selectedCase.status === VerificationStatus.PENDING ? selectedCase : null;
  const serverConfig = await deps.configService.getServerConfig(guildId);
  const accountQuarantineEnabled = getAccountQuarantineSettings(serverConfig.settings).enabled;
  const captchaSettings = getCaptchaSettings(serverConfig.settings);
  const history = await deps.verificationEventRepository.findByUserAndServer(
    parsed.userId,
    guildId
  );
  const pendingCases = history.filter((event) => event.status === VerificationStatus.PENDING);
  const alreadyBanned =
    activeCase?.status === VerificationStatus.PENDING && hasBanMembersPermission
      ? await isUserBanned(deps, guildId, parsed.userId)
      : false;
  const memberLeft = activeCase ? hasMemberLeft(activeCase) : false;
  const canBan =
    hasBanMembersPermission && !alreadyBanned && (await canUseModeratorBanAction(deps, guildId));
  const canKick =
    hasKickMembersPermission &&
    !memberLeft &&
    (await canUseModeratorKickAction(deps, guildId, 'case'));
  return {
    ...permissions,
    selectedCase,
    activeCase,
    memberLeft,
    alreadyBanned,
    canBan,
    canKick,
    accountQuarantineEnabled,
    captchaSettings,
    pendingCases,
  };
}

function buildCaseControls(
  deps: InteractionDependencies,
  parsed: ParsedAdminActionCustomId,
  state: CaseMenuState
): { actionButtons: ButtonBuilder[]; retryOffered: boolean } {
  const { hasModerationPermission, activeCase, canKick, canBan, alreadyBanned, memberLeft } = state;
  let retryOffered = false;
  const actionButtons: ButtonBuilder[] = [];
  if (hasModerationPermission) {
    actionButtons.push(adminActionButton(parsed, 'history', 'History', ButtonStyle.Secondary));
  }

  if (!activeCase) {
    if (hasModerationPermission) {
      actionButtons.push(
        adminActionButton(parsed, 'reopen', 'Reopen Verification', ButtonStyle.Primary)
      );
    }
    return { actionButtons, retryOffered };
  }
  if (memberLeft) {
    appendDepartedMemberControls(actionButtons, parsed, state, activeCase);
    return { actionButtons, retryOffered };
  }
  if (hasModerationPermission) {
    retryOffered = appendModeratorControls(deps, actionButtons, parsed, state, activeCase);
  } else if (canKick) {
    actionButtons.push(adminActionButton(parsed, 'kick', 'Kick User', ButtonStyle.Danger));
  }
  if (alreadyBanned) {
    actionButtons.push(
      adminActionButton(parsed, 'sync_ban', 'Sync Existing Ban', ButtonStyle.Danger)
    );
  }
  if (canBan) {
    actionButtons.push(adminActionButton(parsed, 'ban', 'Ban User...', ButtonStyle.Danger));
  }
  return { actionButtons, retryOffered };
}

const appendCloseControl = (
  buttons: ButtonBuilder[],
  parsed: ParsedAdminActionCustomId,
  activeCase: VerificationEvent
): void => {
  if (activeCase.case_kind === CaseKind.COMPROMISED_ACCOUNT) return;
  buttons.push(
    adminActionButton(parsed, 'close_no_action', 'Close No Action', ButtonStyle.Secondary)
  );
};

function appendDepartedMemberControls(
  actionButtons: ButtonBuilder[],
  parsed: ParsedAdminActionCustomId,
  state: CaseMenuState,
  activeCase: VerificationEvent
): void {
  const { hasModerationPermission, hasBanMembersPermission, alreadyBanned, canBan } = state;
  if (hasBanMembersPermission && alreadyBanned) {
    actionButtons.push(
      adminActionButton(parsed, 'sync_ban', 'Sync Existing Ban', ButtonStyle.Danger)
    );
  } else if (canBan) {
    actionButtons.push(adminActionButton(parsed, 'ban', 'Ban by ID...', ButtonStyle.Danger));
  }
  if (hasModerationPermission) appendCloseControl(actionButtons, parsed, activeCase);
}

function appendModeratorControls(
  deps: InteractionDependencies,
  actionButtons: ButtonBuilder[],
  parsed: ParsedAdminActionCustomId,
  state: CaseMenuState,
  activeCase: VerificationEvent
): boolean {
  const { canKick, accountQuarantineEnabled } = state;
  let retryOffered = false;
  actionButtons.push(
    adminActionButton(parsed, 'verify', 'Verify User', ButtonStyle.Success),
    ...(canKick ? [adminActionButton(parsed, 'kick', 'Kick User', ButtonStyle.Danger)] : [])
  );
  if (activeCase.attention_state !== CaseAttentionState.PARKED) {
    appendCloseControl(actionButtons, parsed, activeCase);
    actionButtons.push(
      adminActionButton(parsed, 'repair', 'Repair Active Case', ButtonStyle.Primary)
    );
    if (deps.captchaChallengeService && activeCase.case_kind !== CaseKind.COMPROMISED_ACCOUNT) {
      retryOffered = appendCaptchaControls(actionButtons, parsed, state, activeCase);
    }
  }
  if (
    deps.accountQuarantineService &&
    accountQuarantineEnabled &&
    activeCase.attention_state === CaseAttentionState.REVIEW_REQUIRED
  ) {
    actionButtons.push(
      adminActionButton(
        parsed,
        'quarantine',
        activeCase.case_kind === CaseKind.COMPROMISED_ACCOUNT
          ? 'Retry Account Quarantine'
          : 'Quarantine Compromised Account...',
        ButtonStyle.Danger
      )
    );
  }
  if (!activeCase.thread_id && activeCase.attention_state !== CaseAttentionState.PARKED) {
    actionButtons.push(adminActionButton(parsed, 'thread', 'Create Thread', ButtonStyle.Primary));
  }
  return retryOffered;
}

type CaseChallenge = NonNullable<VerificationEvent['captcha_challenges']>;

const isRetryableChallenge = (captchaChallenge: CaseChallenge): boolean =>
  captchaChallenge.status === CaptchaChallengeStatus.FAILED ||
  captchaChallenge.status === CaptchaChallengeStatus.EXPIRED ||
  captchaChallenge.status === CaptchaChallengeStatus.BYPASSED ||
  captchaChallenge.status === CaptchaChallengeStatus.CANCELLED ||
  (captchaChallenge.status === CaptchaChallengeStatus.PENDING &&
    Boolean(captchaChallenge.delivery_error_code));

const canBypassChallenge = (challenge: CaseChallenge): boolean =>
  challenge.status === CaptchaChallengeStatus.PENDING ||
  challenge.status === CaptchaChallengeStatus.FAILED ||
  challenge.status === CaptchaChallengeStatus.EXPIRED;

function appendCaptchaControls(
  actionButtons: ButtonBuilder[],
  parsed: ParsedAdminActionCustomId,
  state: CaseMenuState,
  activeCase: VerificationEvent
): boolean {
  const { alreadyBanned, captchaSettings } = state;
  let retryOffered = false;
  const captchaChallenge = activeCase.captcha_challenges;
  const captchaParsed = { ...parsed, verificationEventId: activeCase.id };
  if (!alreadyBanned && captchaSettings.method !== 'none' && captchaSettings.mode !== 'off') {
    if (captchaChallenge === null) {
      actionButtons.push(
        adminActionButton(captchaParsed, 'captcha', 'Challenge User', ButtonStyle.Primary)
      );
    } else if (captchaChallenge && isRetryableChallenge(captchaChallenge)) {
      retryOffered = true;
      actionButtons.push(
        adminActionButton(
          {
            ...captchaParsed,
            captchaChallengeId: captchaChallenge.id,
            captchaGeneration: captchaChallenge.generation,
          },
          'captcha_retry',
          'Retry Security Check',
          ButtonStyle.Primary
        )
      );
    }
  }
  if (captchaChallenge && canBypassChallenge(captchaChallenge)) {
    actionButtons.push(
      adminActionButton(
        captchaParsed,
        'captcha_bypass',
        'Continue Without Check...',
        ButtonStyle.Secondary
      )
    );
  }
  return retryOffered;
}

async function appendCaseLinks(
  deps: InteractionDependencies,
  interaction: MenuInteraction,
  guildId: string,
  parsed: ParsedAdminActionCustomId,
  state: CaseMenuState,
  buttons: ButtonBuilder[]
): Promise<void> {
  const { hasModerationPermission, selectedCase } = state;
  const webCaseUrl = buildAdminCaseDetailUrl(guildId, selectedCase.id);
  if (webCaseUrl) {
    buttons.push(webLinkButton('Web Case', webCaseUrl));
    if (hasModerationPermission && selectedCase.thread_id) {
      const url = buildCaseRulesUrl(guildId, selectedCase.id);
      if (url) buttons.push(webLinkButton('Rules for future cases', url));
    } else if (!hasModerationPermission && selectedCase.thread_id === interaction.channelId) {
      const link = await responderRulesLink(deps, interaction, guildId, parsed, selectedCase);
      if (link) buttons.push(link);
    }
  }
}

function describeCaseMenu(
  deps: InteractionDependencies,
  interaction: MenuInteraction,
  guildId: string,
  state: CaseMenuState,
  userLabel: string,
  adminChannelId: string | null,
  buttons: ButtonBuilder[],
  actionCount: number,
  retryOffered: boolean,
  review?: PendingReview
): string[] {
  const { alreadyBanned, pendingCases } = state;
  const details = [`Admin actions for ${userLabel}.`];
  if (review) {
    details.push(reviewDescription(review) + '. ' + reviewInstruction(review, retryOffered));
    const link = reviewLink(review, adminChannelId);
    if (link) details.push(link);
    const offer = deps.application?.caseReviews.offer(interaction.user.id, review);
    if (offer) {
      details.push(
        `Take this review by ${reviewTime(offer.deadline)}. Access and member reminders stay unchanged.`
      );
      buttons.push(
        new ButtonBuilder()
          .setCustomId(offer.customId)
          .setLabel('Review in 24 hours')
          .setStyle(ButtonStyle.Secondary)
      );
    }
  } else {
    appendMembershipDetails(details, state, guildId, adminChannelId);
  }
  if (alreadyBanned) {
    details.push(
      'Discord already shows this user as banned. Use Sync Existing Ban to resolve pending case rows without attempting another ban.'
    );
  }
  if (pendingCases.length > 1) {
    details.push(
      `Warning: ${pendingCases.length} pending cases exist for this user. Terminal actions will resolve all pending case rows.`
    );
    if (!review)
      details.push(
        ...pendingCases.slice(0, 5).map((event) => {
          const links = formatVerificationCaseLinks(guildId, event, adminChannelId);
          return `Pending case ${event.id}${links.length ? ` - ${links.join(' | ')}` : ''}`;
        })
      );
  }
  if (actionCount === 0) {
    details.push('No available actions for your current permissions and this case state.');
  }
  return details;
}

function appendMembershipDetails(
  details: string[],
  state: CaseMenuState,
  guildId: string,
  adminChannelId: string | null
): void {
  const { activeCase, selectedCase, memberLeft } = state;
  if (activeCase?.status === VerificationStatus.PENDING) {
    details.push(
      memberLeft
        ? 'Membership: left or removed. Use Ban by ID if moderation should continue, or Close No Action if no action is needed.'
        : caseRoleDescription(activeCase)
    );
  }
  const latestCaseLinks = formatVerificationCaseLinks(guildId, selectedCase, adminChannelId);
  if (latestCaseLinks.length > 0) {
    details.push(`Links: ${latestCaseLinks.join(' | ')}`);
  }
}

async function showObservedAdminActionsMenu(
  deps: InteractionDependencies,
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  guildId: string,
  parsed: ParsedAdminActionCustomId,
  permissions: MenuPermissions
): Promise<void> {
  if (!parsed.detectionEventId) {
    await interaction.reply({
      content: 'This observed action is missing its detection event.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const canBan =
    permissions.hasBanMembersPermission && (await canUseModeratorBanAction(deps, guildId));
  const canKick =
    permissions.hasKickMembersPermission &&
    (await canUseModeratorKickAction(deps, guildId, 'observed'));
  const observedActionKind = await getObservedActionKind(deps, guildId, parsed);
  const actionButtons = buildObservedControls(
    parsed,
    permissions,
    observedActionKind,
    canBan,
    canKick
  );
  const buttons = [...actionButtons];
  const webQueueUrl = buildAdminModerationInboxUrl(guildId);
  if (webQueueUrl) {
    buttons.push(webLinkButton('Web Queue', webQueueUrl));
  }

  const userLabel = await resolveUserDisplayLabel(deps, guildId, parsed.userId);
  await interaction.reply({
    content:
      `Admin actions for observed alert on ${userLabel}.` +
      (actionButtons.length === 0
        ? '\nNo available actions for your current permissions and this alert state.'
        : ''),
    allowedMentions: { parse: [] },
    components: createButtonRows(buttons),
    flags: MessageFlags.Ephemeral,
  });
}

function buildObservedControls(
  parsed: ParsedAdminActionCustomId,
  permissions: MenuPermissions,
  observedActionKind: 'report' | 'alert',
  canBan: boolean,
  canKick: boolean
): ButtonBuilder[] {
  const actionButtons: ButtonBuilder[] = [];
  const closeAction =
    observedActionKind === 'report' ? 'observed_close_report' : 'observed_dismiss';
  const closeLabel = observedActionKind === 'report' ? 'Close Report' : 'Dismiss Alert';
  if (permissions.hasModerationPermission) {
    actionButtons.push(
      adminActionButton(parsed, 'observed_open', 'Open Case', ButtonStyle.Primary),
      adminActionButton(parsed, closeAction, closeLabel, ButtonStyle.Secondary),
      adminActionButton(parsed, 'observed_false_positive', 'False Positive', ButtonStyle.Success),
      adminActionButton(parsed, 'observed_undo_dismiss', 'Undo Dismissal', ButtonStyle.Primary),
      adminActionButton(parsed, 'history', 'History', ButtonStyle.Secondary)
    );
  }
  const enforcement = [];
  if (canBan)
    enforcement.push(adminActionButton(parsed, 'observed_ban', 'Ban...', ButtonStyle.Danger));
  if (canKick)
    enforcement.push(adminActionButton(parsed, 'observed_kick', 'Kick', ButtonStyle.Danger));
  actionButtons.splice(permissions.hasModerationPermission ? 1 : 0, 0, ...enforcement);
  return actionButtons;
}

async function getObservedActionKind(
  deps: InteractionDependencies,
  guildId: string,
  parsed: ParsedAdminActionCustomId
): Promise<'alert' | 'report'> {
  if (!parsed.detectionEventId || !deps.detectionEventsRepository) {
    return 'alert';
  }

  const detectionEvent = await deps.detectionEventsRepository
    .findById(parsed.detectionEventId)
    .catch(() => null);
  if (
    detectionEvent?.server_id !== guildId ||
    detectionEvent.user_id !== parsed.userId ||
    detectionEvent.detection_type !== DetectionType.USER_REPORT
  ) {
    return 'alert';
  }

  return 'report';
}
