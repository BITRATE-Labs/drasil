import { metadataToRecord } from '../../utils/metadataRecord';
import {
  ActionDeniedError,
  MODERATION_REASON_MAX_LENGTH,
  encodeQueuedAction,
  type CaseCommand,
  type ExpectedCaseRevision,
} from '@drasil/application';
import { createDiscordActionContext } from '../../application/context';
import { isReportIntakeActionChannel } from '../../utils/reportIntakeAdminActions';
import {
  ButtonInteraction,
  MessageFlags,
  type Guild,
  PermissionFlagsBits,
  ModalSubmitInteraction,
} from 'discord.js';
import {
  ModerationActionRequestType,
  VerificationStatus,
  type DetectionEvent,
} from '../../repositories/types';
import { BanTargetError, KickExecutionError } from '../../services/UserModerationService';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import {
  MODERATION_ACTION_REASON_FIELD_ID,
  type ModerationBinding,
  type ModeratorUserAction,
  type ObservedModerationSource,
} from '../../utils/moderationReasonForms';
import { DISCORD_UNKNOWN_MEMBER_ERROR_CODE, getDiscordErrorCode } from '../../utils/discordErrors';
import type { InteractionDependencies } from './dependencies';
import { readString } from './presentation';
import { replyPermissionDenied, hasAnyPermission } from './permissions';
import {
  resolveCaseControlBinding,
  reviewReceipt,
  executeConfirmedCaseAction,
  executeDetectionAction,
} from './applicationActions';

export const EXPIRED_MODERATION_FORM =
  'That confirmation expired. Start the action again if you still want to continue.';

type ModerationOrigin =
  | { readonly kind: 'case' }
  | { readonly kind: 'observed'; readonly detectionEventId: string }
  | { readonly kind: 'report'; readonly detectionEventId: string; readonly reportId: string };

async function readObservedModerationSource(
  deps: InteractionDependencies,
  guildId: string,
  targetUserId: string,
  detectionEventId: string
): Promise<ObservedModerationSource | null> {
  const detection = await deps.detectionEventsRepository?.findById(detectionEventId);
  if (
    !detection ||
    detection.id !== detectionEventId ||
    detection.server_id !== guildId ||
    detection.user_id !== targetUserId ||
    detection.metadata?.observed_action
  )
    return null;
  return {
    kind: 'observed',
    detectionEventId,
    reportId: readString(detection.metadata?.reportIntakeId),
  };
}

async function bindModerationSource(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  targetUserId: string,
  origin: ModerationOrigin
): Promise<ModerationBinding['source'] | null> {
  if (origin.kind === 'case') {
    const caseId = await resolveCaseControlBinding(deps, interaction, guildId, targetUserId);
    const event = await deps.verificationEventRepository.findById(caseId);
    if (
      !event ||
      event.server_id !== guildId ||
      event.user_id !== targetUserId ||
      event.status !== VerificationStatus.PENDING
    ) {
      await interaction.reply({
        content: 'This case changed. Refresh it before acting.',
        flags: MessageFlags.Ephemeral,
      });
      return null;
    }
    return { kind: 'case', caseId, revision: event.case_revision };
  }
  if (origin.kind === 'report') return origin;
  const observed = await readObservedModerationSource(
    deps,
    guildId,
    targetUserId,
    origin.detectionEventId
  );
  if (!observed) {
    await interaction.reply({
      content: 'This alert changed. Refresh it before acting.',
      flags: MessageFlags.Ephemeral,
    });
    return null;
  }
  return observed;
}

export async function showModerationForm(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  guildId: string,
  targetUserId: string,
  action: ModeratorUserAction,
  origin: ModerationOrigin
): Promise<void> {
  const requirements = await moderationRequirements(
    deps,
    interaction,
    guildId,
    action,
    origin.kind,
    'open'
  );
  if (typeof requirements === 'string') {
    await replyPermissionDenied(interaction, requirements);
    return;
  }
  const { guild, reasonRequired } = requirements;
  const source = await bindModerationSource(deps, interaction, guildId, targetUserId, origin);
  if (!source) return;

  const member = await guild.members
    .fetch(targetUserId)
    .catch((error: unknown) =>
      getDiscordErrorCode(error) === DISCORD_UNKNOWN_MEMBER_ERROR_CODE ? null : undefined
    );
  if (action === 'kick' && !member) {
    await interaction.reply({
      content: 'Could not find this member in the server. No kick was attempted.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const account =
    origin.kind === 'report' || !member?.user
      ? await deps.client.users.fetch(targetUserId).catch(() => null)
      : member.user;
  if (!deps.application) throw new Error('Case application is unavailable.');
  await deps.application.moderationForms.show(
    interaction,
    { guildId, targetUserId, action, source },
    {
      guildName: guild.name,
      targetName: account?.tag ?? account?.username,
      departed: member === null,
      reasonRequired,
    }
  );
}

function moderationPolicy(
  isBan: boolean,
  source: ModerationBinding['source']['kind'],
  settings: ReturnType<typeof getDetectionResponseSettings>
): { enabled: boolean; label: string; reasonRequired: boolean } {
  if (isBan)
    return {
      enabled: settings.moderatorBanActionEnabled,
      label: 'ban',
      reasonRequired: settings.moderatorBanActionRequiresReason,
    };
  return {
    enabled:
      source === 'observed'
        ? settings.observedActionKickEnabled
        : settings.moderatorKickActionEnabled,
    label: source === 'observed' ? 'observed alert kick' : source === 'case' ? 'case kick' : 'kick',
    reasonRequired: settings.moderatorKickActionRequiresReason,
  };
}

async function moderationRequirements(
  deps: InteractionDependencies,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  guildId: string,
  action: ModeratorUserAction,
  source: ModerationBinding['source']['kind'],
  phase: 'open' | 'submit'
): Promise<{ guild: Guild; reasonRequired: boolean } | string> {
  const isBan = action === 'ban';
  const permission = isBan ? PermissionFlagsBits.BanMembers : PermissionFlagsBits.KickMembers;
  const permissionName = isBan ? 'Ban Members' : 'Kick Members';
  const allowed = interaction.memberPermissions
    ? interaction.memberPermissions.has(PermissionFlagsBits.Administrator) ||
      interaction.memberPermissions.has(permission)
    : await hasAnyPermission(deps, interaction, guildId, [permission]);
  if (!allowed) return `You need ${permissionName} permission to ${action} a user.`;

  const guild = interaction.guild ?? (await deps.client.guilds.fetch(guildId));
  const config = await deps.configService.getServerConfig(
    guildId,
    phase === 'submit' ? { forceRefresh: true, failOnReadError: true } : undefined
  );
  const settings = getDetectionResponseSettings(config.settings);
  const { enabled, label, reasonRequired } = moderationPolicy(isBan, source, settings);
  const bot =
    phase === 'submit' || !guild.members.me
      ? await guild.members.fetchMe({ force: true }).catch(() => null)
      : guild.members.me;
  if (!enabled || !bot?.permissions.has(permission)) {
    return `Drasil ${label} actions are disabled for this server or the bot lacks ${permissionName} permission.`;
  }
  return { guild, reasonRequired };
}

export async function handleModerationActionConfirmationModalSubmit(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction
): Promise<void> {
  const binding = deps.application?.moderationForms.claim(interaction);
  if (!binding) {
    await interaction.reply({ content: EXPIRED_MODERATION_FORM, flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const content = await executeModerationForm(deps, interaction, binding).catch((error: unknown) =>
    moderationFailureMessage(error, binding.action, binding.targetUserId)
  );
  await interaction.editReply({
    content,
    allowedMentions: { parse: [] },
    ...(binding.source.kind === 'case' ? reviewReceipt(interaction, binding.guildId) : {}),
  });
}

async function executeModerationForm(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction,
  binding: ModerationBinding
): Promise<string> {
  const { action, guildId, source, targetUserId } = binding;
  const requirements = await moderationRequirements(
    deps,
    interaction,
    guildId,
    action,
    source.kind,
    'submit'
  ).catch(() => 'Could not verify permissions and server settings. No action was taken.');
  if (typeof requirements === 'string') return requirements;
  const { guild, reasonRequired } = requirements;
  if (
    targetUserId === interaction.user.id ||
    targetUserId === guild.ownerId ||
    targetUserId === deps.client.user?.id
  )
    return `You cannot ${action} yourself, the server owner or Drasil.`;
  const reason = interaction.fields.getTextInputValue(MODERATION_ACTION_REASON_FIELD_ID).trim();
  if (reasonRequired && !reason) return `A ${action} reason is required.`;
  if (reason.length > MODERATION_REASON_MAX_LENGTH)
    return `Use a reason of ${MODERATION_REASON_MAX_LENGTH} characters or fewer.`;

  return dispatchModerationForm(deps, interaction, binding, guild, reason);
}

async function dispatchModerationForm(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction,
  binding: ModerationBinding,
  guild: Guild,
  reason: string
): Promise<string> {
  const { action, guildId, source, targetUserId } = binding;
  switch (source.kind) {
    case 'report':
    case 'observed': {
      const observed = await readObservedModerationSource(
        deps,
        guildId,
        targetUserId,
        source.detectionEventId
      );
      if (!observed || observed.reportId !== source.reportId)
        return 'This alert changed. Refresh it before acting.';
      return action === 'ban'
        ? handleObservedBanModalSubmit(deps, interaction, binding, source, reason)
        : handleObservedKickModalSubmit(
            deps,
            interaction,
            targetUserId,
            source.detectionEventId,
            reason
          );
    }
    case 'case': {
      const current = await deps.verificationEventRepository.findById(source.caseId);
      if (!current || current.case_revision !== source.revision)
        return 'This case changed. Refresh it before acting.';
      const expectedCase = { caseId: source.caseId, revision: source.revision };
      return action === 'ban'
        ? handleVerificationBanModalSubmit(
            deps,
            interaction,
            guild,
            expectedCase,
            targetUserId,
            reason
          )
        : handleVerificationKickModalSubmit(deps, interaction, expectedCase, targetUserId, reason);
    }
    case 'native': {
      return executeNativeAction(deps, interaction, action, source, targetUserId, reason);
    }
  }
}

async function executeNativeAction(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction,
  action: ModeratorUserAction,
  source: Extract<ModerationBinding['source'], { kind: 'native' }>,
  targetUserId: string,
  reason: string
): Promise<string> {
  const subject = {
    targetUserId,
    selectedMessage: source.selectedMessage,
    reason: reason || null,
  };
  const command: CaseCommand =
    action === 'ban'
      ? { kind: 'ban_user', intent: source.intent, ...subject }
      : { kind: 'kick_user', ...subject };
  const outcome = await executeConfirmedCaseAction(deps, interaction, command);
  if (outcome.kind !== command.kind || !outcome.succeeded)
    throw new Error('Action did not complete.');
  return `${action === 'ban' ? 'Banned' : 'Kicked'} <@${targetUserId}> from this server.`;
}

function explainDenial(error: ActionDeniedError, action: ModeratorUserAction): string {
  if (error.code === 'stale_state') return 'This case changed. Refresh it before acting.';
  if (error.code === 'binding_mismatch')
    return 'The selected account, case or message changed. No action was taken.';
  if (error.code === 'reason_required') return `A ${action} reason is required.`;
  return `Permission or server settings no longer allow this ${action}. No action was taken.`;
}

function moderationFailureMessage(
  error: unknown,
  action: ModeratorUserAction,
  targetUserId: string
): string {
  if (error instanceof ActionDeniedError) return explainDenial(error, action);
  if (error instanceof BanTargetError) return error.message;
  if (error instanceof KickExecutionError) {
    if (error.outcome === 'kicked') {
      const followUp =
        error.step === 'notification' ? 'deliver all notifications' : 'save all moderation updates';
      return `Kicked <@${targetUserId}>. Drasil could not ${followUp}.`;
    }
    if (error.outcome === 'failed')
      return error.step === 'kick'
        ? `Discord rejected the kick for <@${targetUserId}>. Check permissions and role hierarchy.`
        : `Drasil could not prepare the kick for <@${targetUserId}>. No kick was sent.`;
  }
  if (getDiscordErrorCode(error) === 50013)
    return `Discord denied the ${action}. Check Drasil permissions and role hierarchy.`;
  if (getDiscordErrorCode(error) === 10013) return 'No Discord user exists with that ID.';
  return `The ${action} outcome for <@${targetUserId}> could not be confirmed. Check the member and audit log before trying again.`;
}

async function handleVerificationBanModalSubmit(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction,
  guild: Guild,
  expectedCase: ExpectedCaseRevision,
  targetUserId: string,
  reason: string
): Promise<string> {
  // Only a known departure allows the by-ID route. A transient lookup failure cannot authorize it.
  const member = await guild.members
    .fetch({ user: targetUserId, force: true })
    .catch((error: unknown) => {
      if (getDiscordErrorCode(error) === DISCORD_UNKNOWN_MEMBER_ERROR_CODE) return null;
      throw error;
    });
  const kind = member ? 'ban_case_user' : 'ban_case_user_by_id';
  const outcome = await executeConfirmedCaseAction(
    deps,
    interaction,
    {
      kind,
      caseId: expectedCase.caseId,
      targetUserId,
      reason: reason || null,
      detectionEventId: null,
    },
    expectedCase
  );
  if (outcome.kind !== kind || !outcome.succeeded) throw new Error('Case ban did not complete.');
  return `Banned <@${targetUserId}> from this server.`;
}

async function handleVerificationKickModalSubmit(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction,
  expectedCase: ExpectedCaseRevision,
  targetUserId: string,
  reason: string
): Promise<string> {
  const outcome = await executeConfirmedCaseAction(
    deps,
    interaction,
    {
      kind: 'kick_case_user',
      caseId: expectedCase.caseId,
      targetUserId,
      reason: reason || null,
      detectionEventId: null,
    },
    expectedCase
  );
  if (outcome.kind !== 'kick_case_user' || !outcome.succeeded)
    throw new Error('Case kick did not complete.');
  return `Kicked <@${targetUserId}> and resolved pending verification cases as kicked.`;
}

async function handleObservedKickModalSubmit(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction,
  targetUserId: string,
  detectionEventId: string,
  reason: string
): Promise<string> {
  const outcome = await executeDetectionAction(deps, interaction, {
    kind: 'kick_observed_detection',
    targetUserId,
    detectionEventId,
    reason: reason || null,
  });
  if (outcome.kind !== 'kick_observed_detection') throw new Error('Detection outcome mismatch.');
  return outcome.succeeded
    ? `Kicked <@${targetUserId}> from the observed alert.`
    : `This observed alert for <@${targetUserId}> was already actioned.`;
}

function matchesSubmittedDetection(
  detection: DetectionEvent | null | undefined,
  guildId: string,
  userId: string,
  reportId: string
): detection is DetectionEvent {
  return Boolean(
    detection &&
    detection.server_id === guildId &&
    detection.user_id === userId &&
    detection.metadata?.reportIntakeId === reportId &&
    !detection.metadata.observed_action
  );
}

export async function showReportBanModal(
  deps: InteractionDependencies,
  interaction: ButtonInteraction,
  reportId: string
): Promise<void> {
  const report = await deps.reportIntakes?.findById(reportId);
  const detection = await deps.detectionEventsRepository?.findByReportIntakeId(reportId);
  if (
    !interaction.guildId ||
    !report ||
    report.server_id !== interaction.guildId ||
    report.status !== 'submitted' ||
    !report.confirmed_target_user_id ||
    metadataToRecord(report.metadata).report_ban_operation_id ||
    !matchesSubmittedDetection(
      detection,
      interaction.guildId,
      report.confirmed_target_user_id,
      reportId
    ) ||
    !(await isReportIntakeActionChannel(
      deps.configService,
      interaction.guildId,
      interaction.channelId,
      report.thread_id
    ))
  ) {
    await interaction.reply({
      content: 'This report is no longer available for a ban. Refresh the report.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await showModerationForm(
    deps,
    interaction,
    interaction.guildId,
    report.confirmed_target_user_id,
    'ban',
    {
      kind: 'report',
      detectionEventId: detection.id,
      reportId: report.id,
    }
  );
}

async function assertReportBanAvailable(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction,
  guildId: string,
  targetUserId: string,
  source: ObservedModerationSource,
  reportId: string
): Promise<void> {
  const report = await deps.reportIntakes?.findById(reportId);
  if (
    !report ||
    report.server_id !== guildId ||
    report.status !== 'submitted' ||
    report.confirmed_target_user_id !== targetUserId ||
    metadataToRecord(report.metadata).report_ban_operation_id ||
    (source.kind === 'report' &&
      !(await isReportIntakeActionChannel(
        deps.configService,
        guildId,
        interaction.channelId,
        report.thread_id
      )))
  )
    throw new Error('Report is no longer available for this ban.');
}

async function handleObservedBanModalSubmit(
  deps: InteractionDependencies,
  interaction: ModalSubmitInteraction,
  { guildId, targetUserId }: ModerationBinding,
  source: ObservedModerationSource,
  reason: string
): Promise<string> {
  const { reportId, detectionEventId } = source;
  try {
    if (!deps.actionRequests || !deps.detectionEventsRepository)
      throw new Error('Moderation request queue is unavailable.');
    if (source.kind === 'report') {
      const currentDetection = await deps.detectionEventsRepository.findByReportIntakeId(
        source.reportId
      );
      if (!currentDetection || currentDetection.id !== detectionEventId)
        throw new Error('Report detection changed.');
    }
    if (reportId)
      await assertReportBanAvailable(deps, interaction, guildId, targetUserId, source, reportId);
    const command = {
      kind: 'ban_observed_detection' as const,
      targetUserId,
      detectionEventId,
      reason,
      subject: reportId ? { kind: 'report' as const, reportId } : { kind: 'observed' as const },
    };
    const encoded = encodeQueuedAction(
      createDiscordActionContext({
        guildId,
        userId: interaction.user.id,
        requestId: interaction.id,
      }),
      command
    );
    const request = await deps.actionRequests.enqueue({
      ...encoded,
      actionType: ModerationActionRequestType.BAN_OBSERVED_DETECTION,
    });
    return `Ban queued for <@${targetUserId}>. Operation: ${request.id}. If the outcome remains uncertain, use /review-report-ban with this operation ID.`;
  } catch (error) {
    console.error('Could not queue an observed ban.', {
      requestId: interaction.id,
      code: getDiscordErrorCode(error),
    });
    return 'Could not queue this ban. Refresh the report or alert before trying again.';
  }
}
