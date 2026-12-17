import { type CaptchaCommand } from '@drasil/application';
import { ButtonInteraction, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { AdminActionType } from '../../repositories/types';
import { type ParsedAdminActionCustomId } from '../../utils/adminActionCustomIds';
import type { InteractionDependencies } from './dependencies';
import {
  getModerationPermissions,
  hasAnyPermission,
  replyPermissionDenied,
  getObservedModerationPermissions,
} from './permissions';
import { showAccountQuarantineModal } from './quarantine';
import {
  handleVerifyButton,
  handleCloseNoActionButton,
  handleRepairThreadButton,
  handleSyncAlreadyBannedButton,
  handleReopenButton,
} from './caseActions';
import { executeCaptchaAction } from './captcha';
import {
  openObservedCase,
  dismissObservedDetection,
  undoObservedDismissal,
} from './observedActions';

interface CaseAction {
  run: typeof handleVerifyButton;
  denial: string;
  requiredPermission?: bigint;
}

const caseActions = new Map<string, CaseAction>([
  [
    'verify',
    { run: handleVerifyButton, denial: 'You need moderation permissions to verify a user.' },
  ],
  [
    'close_no_action',
    { run: handleCloseNoActionButton, denial: 'You need moderation permissions to close a case.' },
  ],
  [
    'thread',
    {
      run: (...args): Promise<void> => handleRepairThreadButton('thread', ...args),
      denial: 'You need moderation permissions to create a verification thread.',
    },
  ],
  [
    'repair',
    {
      run: (...args): Promise<void> => handleRepairThreadButton('repair', ...args),
      denial: 'You need moderation permissions to repair a verification case.',
    },
  ],
  [
    'sync_ban',
    {
      run: handleSyncAlreadyBannedButton,
      requiredPermission: PermissionFlagsBits.BanMembers,
      denial: 'You need Ban Members permission to sync an existing ban.',
    },
  ],
  [
    'reopen',
    { run: handleReopenButton, denial: 'You need moderation permissions to reopen verification.' },
  ],
]);

export async function executeConfirmedAdminAction(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  parsed: ParsedAdminActionCustomId
): Promise<void> {
  const action = parsed.action.slice('confirm_'.length);
  const moderationPermissions = getModerationPermissions();

  if (action === 'quarantine') {
    if (!(await hasAnyPermission(deps, interaction, guildId, moderationPermissions))) {
      await replyPermissionDenied(
        interaction,
        'You need moderation permissions to quarantine a compromised account.'
      );
      return;
    }
    if (!parsed.verificationEventId || !parsed.confirmationFingerprint) {
      await interaction.reply({
        content: 'The live containment preview expired. Return to the active case and retry.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await showAccountQuarantineModal(
      interaction,
      parsed.userId,
      parsed.verificationEventId,
      parsed.confirmationFingerprint
    );
    return;
  }
  const caseAction = caseActions.get(action);
  if (caseAction) {
    const permissions =
      caseAction.requiredPermission === undefined
        ? moderationPermissions
        : [caseAction.requiredPermission];
    if (!(await hasAnyPermission(deps, interaction, guildId, permissions))) {
      await replyPermissionDenied(interaction, caseAction.denial);
      return;
    }
    await caseAction.run(deps, interaction, guildId, parsed.userId);
    return;
  }
  if (action === 'captcha' || action === 'captcha_retry') {
    if (!(await hasAnyPermission(deps, interaction, guildId, moderationPermissions))) {
      await replyPermissionDenied(
        interaction,
        'You need moderation permissions to request a security check.'
      );
      return;
    }

    await requestChallenge(deps, interaction, guildId, parsed, action);
    return;
  }
  await executeObservedConfirmation(deps, interaction, guildId, parsed, action);
}

type ChallengeAction = 'captcha' | 'captcha_retry';

async function requestChallenge(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  parsed: ParsedAdminActionCustomId,
  action: ChallengeAction
): Promise<void> {
  if (
    !deps.captchaChallengeService ||
    (action === 'captcha' && !parsed.verificationEventId) ||
    (action === 'captcha_retry' && (!parsed.captchaChallengeId || !parsed.captchaGeneration))
  ) {
    await interaction.reply({
      content: 'This security check action is no longer available.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferUpdate();
  try {
    const guild = await deps.client.guilds.fetch(guildId);
    const targetMember = await guild.members.fetch(parsed.userId).catch(() => null);
    if (!targetMember) {
      throw new Error('The target is no longer a member of this server.');
    }
    const command = await challengeCommand(deps.captchaChallengeService, guildId, parsed, action);
    const result = await executeCaptchaAction(deps, interaction, command);
    await interaction.followUp({
      content:
        'delivered' in result && result.delivered
          ? 'Security check sent in the case thread.'
          : 'Security check created, but its case-thread link could not be delivered. Repair the public URL or case thread, then retry.',
      flags: MessageFlags.Ephemeral,
    });
  } catch (error) {
    console.error('Failed to request CAPTCHA challenge from Discord:', error);
    await interaction.followUp({
      content: error instanceof Error ? error.message : 'The security check could not be sent.',
      flags: MessageFlags.Ephemeral,
    });
  }
}

async function challengeCommand(
  service: NonNullable<InteractionDependencies['captchaChallengeService']>,
  guildId: string,
  parsed: ParsedAdminActionCustomId,
  action: ChallengeAction
): Promise<CaptchaCommand> {
  const displayedChallenge =
    action === 'captcha_retry' && parsed.captchaChallengeId
      ? await service.findById(parsed.captchaChallengeId)
      : null;
  if (
    action === 'captcha_retry' &&
    (!displayedChallenge ||
      displayedChallenge.server_id !== guildId ||
      displayedChallenge.user_id !== parsed.userId ||
      displayedChallenge.generation !== parsed.captchaGeneration)
  ) {
    throw new Error('The security check changed. Refresh the case and try again.');
  }
  const caseId = displayedChallenge?.verification_event_id ?? parsed.verificationEventId;
  if (!caseId) throw new Error('The bound case is unavailable.');
  return action === 'captcha_retry' && displayedChallenge
    ? {
        kind: 'retry_captcha_challenge',
        caseId,
        targetUserId: parsed.userId,
        expectedChallengeId: displayedChallenge.id,
        expectedGeneration: displayedChallenge.generation,
      }
    : { kind: 'request_captcha_challenge', caseId, targetUserId: parsed.userId };
}

async function executeObservedConfirmation(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  parsed: ParsedAdminActionCustomId,
  action: string
): Promise<void> {
  if (!parsed.detectionEventId) {
    await interaction.reply({
      content: 'This observed action is missing its detection event.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!(await hasAnyPermission(deps, interaction, guildId, getObservedModerationPermissions()))) {
    await replyPermissionDenied(
      interaction,
      'You need moderation permissions to use this observed action.'
    );
    return;
  }

  switch (action) {
    case 'observed_open':
      await interaction.deferUpdate();
      await openObservedCase(deps, interaction, guildId, parsed.userId, parsed.detectionEventId);
      return;
    case 'observed_close_report':
    case 'observed_dismiss':
    case 'observed_false_positive':
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await dismissObservedDetection(
        deps,
        interaction,
        guildId,
        parsed.userId,
        parsed.detectionEventId,
        action === 'observed_false_positive'
          ? AdminActionType.FALSE_POSITIVE
          : AdminActionType.DISMISS,
        action === 'observed_close_report' ? 'report' : 'alert'
      );
      return;
    case 'observed_undo_dismiss':
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await undoObservedDismissal(
        deps,
        interaction,
        guildId,
        parsed.userId,
        parsed.detectionEventId
      );
      return;
    default:
      await interaction.reply({
        content: 'Unknown admin action.',
        flags: MessageFlags.Ephemeral,
      });
  }
}
