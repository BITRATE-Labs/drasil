import type { CaseOutcome } from '@drasil/application';
import { CaseActionDeniedError } from '../../application/adapters/cases';
import {
  ButtonInteraction,
  MessageFlags,
  PermissionFlagsBits,
  ModalSubmitInteraction,
} from 'discord.js';
import { CaseAttentionState, CaseKind } from '../../repositories/types';
import { VerificationHistoryFormatter } from '../../utils/VerificationHistoryFormatter';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import {
  OPEN_CASE_CONTEXT_REASON_FIELD_ID,
  OpenCaseMessageContextModalData,
} from '../CaseCommandHandler';
import { RoleGateResolutionResult } from '../../services/RoleGateService';
import type { InteractionDependencies } from './dependencies';
import {
  executeConfirmedCaseAction,
  resolveCaseControlBinding,
  reviewReceipt,
} from './applicationActions';
import { hasAnyPermission, replyPermissionDenied } from './permissions';

type RepairRequest = 'repair' | 'thread';

function repairReceipt(request: RepairRequest, outcome: CaseOutcome, guildId: string): string {
  if (request === 'repair') {
    if (outcome.kind !== 'repair_active_case') throw new Error('Case outcome mismatch.');
    return outcome.result.message;
  }
  if (outcome.kind !== 'repair_active_case' || !outcome.result.threadId)
    throw new Error('Failed to create verification thread');
  return `Created verification thread: https://discord.com/channels/${guildId}/${outcome.result.threadId}`;
}

async function staleQuarantineNotice(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  userId: string,
  error: unknown,
  action: 'close' | 'repair'
): Promise<boolean> {
  if (!(error instanceof CaseActionDeniedError) || error.code !== 'stale_state') return false;
  const current = await deps.verificationEventRepository
    .findActiveByUserAndServer(userId, guildId)
    .catch(() => null);
  if (action === 'repair' && current?.attention_state === CaseAttentionState.PARKED) {
    await interaction.followUp({
      content:
        'A parked account quarantine can only be released with Verify User, Kick User, or Ban User.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }
  if (action === 'close' && current?.case_kind === CaseKind.COMPROMISED_ACCOUNT) {
    await interaction.followUp({
      content:
        'An account quarantine can only be released with Verify User, Kick User, or Ban User.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }
  return false;
}

export async function handleRepairThreadButton(
  request: RepairRequest,
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  userId: string
): Promise<void> {
  await interaction.deferUpdate();

  try {
    const outcome = await executeConfirmedCaseAction(deps, interaction, {
      kind: 'repair_active_case',
      intent: 'moderator_repair',
      mode: 'repair_thread',
      caseId: await resolveCaseControlBinding(deps, interaction, guildId, userId),
      targetUserId: userId,
    });
    await interaction.followUp({
      content: repairReceipt(request, outcome, guildId),
      flags: MessageFlags.Ephemeral,
    });
  } catch (error) {
    if (request === 'thread') {
      console.error('Error creating verification thread:', error);
      await interaction.followUp({
        content: 'An error occurred while creating the verification thread.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (await staleQuarantineNotice(deps, interaction, guildId, userId, error, 'repair')) return;
    console.error('Error repairing active case:', error);
    const message = error instanceof Error && error.message ? error.message : 'Unknown error';
    await interaction.followUp({
      content: `An error occurred while repairing the active case: ${message}`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

export async function handleSyncAlreadyBannedButton(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  userId: string
): Promise<void> {
  await interaction.deferUpdate();

  try {
    const outcome = await executeConfirmedCaseAction(deps, interaction, {
      kind: 'sync_existing_ban',
      caseId: await resolveCaseControlBinding(deps, interaction, guildId, userId),
      targetUserId: userId,
    });
    if (outcome.kind !== 'sync_existing_ban') throw new Error('Case outcome mismatch.');
    const syncedCount = outcome.count;

    const caseWord = syncedCount === 1 ? 'case' : 'cases';
    await interaction.followUp({
      ...reviewReceipt(interaction, guildId),
      content:
        syncedCount === 0
          ? `No pending verification cases remain for <@${userId}>.`
          : `Synced ${syncedCount} pending verification ${caseWord} for <@${userId}> to banned because Discord already has an existing ban.`,
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  } catch (error) {
    console.error('Error syncing already-banned user:', error);
    await interaction.followUp({
      content:
        'Could not sync the existing ban. Confirm the user is still banned and Drasil can view server bans.',
      flags: MessageFlags.Ephemeral,
    });
  }
}

export async function handleCloseNoActionButton(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  userId: string
): Promise<void> {
  await interaction.deferUpdate();

  try {
    const outcome = await executeConfirmedCaseAction(deps, interaction, {
      kind: 'close_case_no_action',
      caseId: await resolveCaseControlBinding(deps, interaction, guildId, userId),
      targetUserId: userId,
    });
    if (outcome.kind !== 'close_case_no_action') throw new Error('Case outcome mismatch.');
    const closedCount = outcome.count;
    const roleGateResult = outcome.roleGateResult;

    const caseWord = closedCount === 1 ? 'case' : 'cases';
    await interaction.followUp({
      ...reviewReceipt(interaction, guildId),
      content:
        closedCount === 0
          ? `No pending verification cases remain for <@${userId}>.`
          : `Closed ${closedCount} pending verification ${caseWord} for <@${userId}> with no action.${formatRoleGateResolutionResult(roleGateResult)}`,
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  } catch (error) {
    if (await staleQuarantineNotice(deps, interaction, guildId, userId, error, 'close')) return;
    console.error('Error closing case with no action:', error);
    await interaction.followUp({
      content:
        'Could not close the case with no action. If the user has the case role, confirm Drasil can remove it and try again.',
      flags: MessageFlags.Ephemeral,
    });
  }
}

export async function handleVerifyButton(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  userId: string
): Promise<void> {
  await interaction.deferUpdate();

  try {
    const outcome = await executeConfirmedCaseAction(deps, interaction, {
      kind: 'verify_case_user',
      caseId: await resolveCaseControlBinding(deps, interaction, guildId, userId),
      targetUserId: userId,
    });
    if (outcome.kind !== 'verify_case_user' || !outcome.succeeded)
      throw new Error('Verification did not complete.');
    const roleGateResult = outcome.roleGateResult;

    await interaction.followUp({
      content: `User <@${userId}> has been verified and can now access the server.${formatRoleGateResolutionResult(roleGateResult)}`,
      ...reviewReceipt(interaction, guildId),
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
  } catch (error) {
    console.error('Error verifying user:', error);
    await interaction.followUp({
      content: 'An error occurred while verifying the user.',
      flags: MessageFlags.Ephemeral,
    });
  }
}

function formatRoleGateResolutionResult(result?: RoleGateResolutionResult): string {
  if (!result?.applied) {
    return '';
  }

  const lines = [
    ...result.summaryLines,
    ...result.warnings.map((warning) => `Role gate warning: ${warning}`),
  ];
  return lines.length > 0 ? `\n\n${lines.join('\n')}` : '';
}

export async function handleHistoryButton(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  userId: string
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    // Get verification history with actions using the member object
    const history = await deps.verificationEventRepository.findByUserAndServer(userId, guildId);

    // TODO: This is part of the reason why we don't put repositories in handlers, this is strictly a service concern
    const historyWithActions = await Promise.all(
      history.map(async (event) => ({
        ...event,
        actions: await deps.adminActionRepository.findByVerificationEvent(event.id),
      }))
    );

    // Format history using our formatter
    const formattedHistory = VerificationHistoryFormatter.formatForDiscord(
      historyWithActions,
      userId
    );

    // Send as a text file if it's too long
    if (formattedHistory.length > 2000) {
      const plainTextHistory = VerificationHistoryFormatter.formatForFile(
        historyWithActions,
        userId
      );
      const buffer = Buffer.from(plainTextHistory, 'utf-8');
      await interaction.editReply({
        content: 'Here is the complete verification history:',
        files: [
          {
            attachment: buffer,
            name: `verification-history-${userId}.txt`,
          },
        ],
      });
    } else {
      await interaction.editReply({
        content: formattedHistory,
      });
    }
  } catch (error) {
    console.error('Error fetching verification history:', error);
    await interaction.editReply({
      content: 'An error occurred while fetching the verification history.',
    });
  }
}

export async function handleReopenButton(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  userId: string
): Promise<void> {
  await interaction.deferUpdate();

  try {
    await executeConfirmedCaseAction(deps, interaction, {
      kind: 'reopen_case',
      caseId: await resolveCaseControlBinding(deps, interaction, guildId, userId),
      targetUserId: userId,
    });

    await interaction.followUp({
      content: `Verification for <@${userId}> has been reopened. The case role has been reapplied.`,
      flags: MessageFlags.Ephemeral,
    });
  } catch (error) {
    console.error('Error reopening verification:', error);
    await interaction.followUp({
      content: 'An error occurred while reopening the verification.',
      flags: MessageFlags.Ephemeral,
    });
  }
}

export async function handleOpenCaseContextModalSubmit(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction,
  input: { targetUserId: string } | OpenCaseMessageContextModalData
): Promise<void> {
  const { targetUserId } = input;
  if (!interaction.guildId) {
    await interaction.reply({
      content: 'This action can only be performed in a server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (targetUserId === interaction.user.id) {
    await interaction.reply({
      content: 'You cannot open a case for yourself.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (
    !(await hasAnyPermission(deps, interaction, interaction.guildId, [
      PermissionFlagsBits.ModerateMembers,
    ]))
  ) {
    await replyPermissionDenied(
      interaction,
      'You need Moderate Members permission to open a case.'
    );
    return;
  }

  const reason =
    interaction.fields.getTextInputValue(OPEN_CASE_CONTEXT_REASON_FIELD_ID).trim() || undefined;
  const serverConfig = await deps.configService.getServerConfig(interaction.guildId);
  const settings = getDetectionResponseSettings(serverConfig.settings);
  if (settings.adminCaseOpenRequiresReason && !reason) {
    await interaction.reply({
      content: 'A case reason is required.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const guild = await deps.client.guilds.fetch(interaction.guildId);
    const targetMember = await guild.members.fetch(targetUserId).catch(() => null);
    if (!targetMember) {
      await interaction.editReply({
        content: `Could not find user <@${targetUserId}> in this server.`,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const outcome = await executeConfirmedCaseAction(deps, interaction, {
      kind: 'open_admin_case',
      intent: 'native_case_open',
      targetUserId,
      reason: reason ?? null,
      detectionEventId: null,
      selectedMessage:
        'sourceChannelId' in input
          ? { channelId: input.sourceChannelId, messageId: input.sourceMessageId }
          : null,
    });
    if (outcome.kind !== 'open_admin_case') throw new Error('Case outcome mismatch.');
    const result = outcome.result;
    if (!result.opened) {
      throw new Error('Case flow returned false');
    }

    const content = result.caseRoleActive
      ? `Opened a case for ${targetMember.user.tag} and applied the case role.`
      : `Opened a case for ${targetMember.user.tag}, but I could not apply the case role. Check bot permissions and role hierarchy.`;
    await interaction.editReply({
      content,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('Failed to open case from native user action:', error);
    await interaction.editReply({
      content: `Failed to open a case for <@${targetUserId}>. Please try again later.`,
      allowedMentions: { parse: [] },
    });
  }
}
