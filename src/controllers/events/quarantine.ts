import { metadataToRecord } from '../../utils/metadataRecord';
import { Message, GuildMember, PartialGuildMember } from 'discord.js';
import { randomUUID } from 'node:crypto';
import {
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationStatus,
  type Server,
  type VerificationEvent,
} from '../../repositories/types';
import { ModerationQueueAttentionResult } from '../../services/ModerationQueueService';
import { getAccountQuarantineSettings } from '../../utils/accountQuarantineSettings';
import { getCaseRoleLockdownSettings } from '../../utils/caseRoleLockdownSettings';
import { CASE_ATTENTION_ATTEMPT_PREFIX } from '../../utils/caseRoleRelease';
import type { EventDependencies } from './dependencies';
import { memberHasRole } from './manualIntake';
import { ensureConfigInitialized } from './lifecycle';

type CaseRepository = NonNullable<EventDependencies['verificationEventRepository']>;

function shouldEnforceRoleChange(
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
  serverConfig: Server,
  verificationEvent: VerificationEvent
): boolean {
  const activeCaseRoleId =
    verificationEvent.case_kind === CaseKind.COMPROMISED_ACCOUNT
      ? (verificationEvent.quarantine_case_role_id ?? serverConfig.case_role_id)
      : serverConfig.case_role_id;
  const compromisedAccountCase = verificationEvent.case_kind === CaseKind.COMPROMISED_ACCOUNT;
  if (!activeCaseRoleId && !compromisedAccountCase) {
    return false;
  }

  const hasCaseRole = activeCaseRoleId ? memberHasRole(newMember, activeCaseRoleId) : false;
  const caseRoleRemoved = activeCaseRoleId
    ? memberHasRole(oldMember, activeCaseRoleId) && !hasCaseRole
    : false;
  const gainedRole = [...newMember.roles.cache.values()].some(
    (role) =>
      role.id !== newMember.guild.id &&
      (!activeCaseRoleId || role.id !== activeCaseRoleId) &&
      !oldMember.roles.cache.has(role.id)
  );
  if (!gainedRole && !caseRoleRemoved) {
    return false;
  }

  if (!hasCaseRole && !compromisedAccountCase) {
    return false;
  }
  return true;
}

async function refreshRegressedCase(
  deps: EventDependencies,
  repository: CaseRepository,
  verificationEvent: VerificationEvent
): Promise<void> {
  const updated = await repository.findById(verificationEvent.id);
  if (
    updated &&
    (updated.attention_state !== CaseAttentionState.PARKED ||
      updated.containment_status !== CaseContainmentStatus.CONTAINED)
  ) {
    await deps.notificationManager
      .updateNotificationButtons(updated, updated.status)
      .catch((error) => {
        console.warn(`Failed to refresh regressed quarantine ${updated.id}:`, error);
      });
    await deps.moderationQueueService?.upsertCaseMirror(updated);
  }
}

export async function enforceActiveCaseRoleQuarantine(
  deps: EventDependencies,
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
  serverConfig: Server
): Promise<void> {
  if (!deps.roleQuarantineService || !deps.verificationEventRepository) {
    return;
  }

  const verificationEvent = await findEnforcedActiveCase(deps, newMember.id, newMember.guild.id);
  if (!verificationEvent) {
    return;
  }
  if (verificationEvent.case_kind === CaseKind.COMPROMISED_ACCOUNT) {
    deps.activeQuarantineCache.noteActive(newMember.guild.id, newMember.id);
  }
  if (!shouldEnforceRoleChange(oldMember, newMember, serverConfig, verificationEvent)) return;
  const result = await deps.roleQuarantineService.enforceActiveCaseRoleUpdate(
    oldMember,
    newMember,
    verificationEvent
  );
  if (result.removedRoleIds.length > 0 || result.failedRemovals.length > 0) {
    console.log(
      `Active-case role quarantine processed ${result.addedRoleIds.length} role(s) for ${newMember.user.tag}: removed ${result.removedRoleIds.length}, failed ${result.failedRemovals.length}.`
    );
  }
  if (
    verificationEvent.case_kind === CaseKind.COMPROMISED_ACCOUNT &&
    (result.containmentRegressed === true ||
      result.skippedRoles.length > 0 ||
      result.failedRemovals.length > 0)
  ) {
    await refreshRegressedCase(deps, deps.verificationEventRepository, verificationEvent);
  }
}

function isAllowedLockdownChannel(cachedConfig: Server, message: Message): boolean {
  const lockdownSettings = getCaseRoleLockdownSettings(cachedConfig.settings);
  const isThread = message.channel.isThread();
  const parentChannelId = isThread ? message.channel.parentId : null;
  const categoryId = isThread
    ? message.channel.parent?.parentId
    : 'parentId' in message.channel
      ? message.channel.parentId
      : null;
  return (
    lockdownSettings.allowedChannelIds.includes(message.channelId) ||
    (parentChannelId !== null && lockdownSettings.allowedChannelIds.includes(parentChannelId)) ||
    (categoryId !== null &&
      categoryId !== undefined &&
      lockdownSettings.allowedCategoryIds.includes(categoryId))
  );
}

async function completeBreachAttention(
  deps: EventDependencies,
  repository: CaseRepository,
  message: Message,
  claimed: VerificationEvent,
  attentionAttemptId: string,
  wasParked: boolean
): Promise<void> {
  let attentionDelivered = false;
  let directDelivered = false;
  try {
    const delivery = await deliverBreachAttention(deps, claimed, message);
    directDelivered = delivery.directDelivered;
    attentionDelivered = delivery.attentionDelivered;
  } finally {
    const shouldRemainParked = attentionDelivered && wasParked;
    const completedAt = new Date().toISOString();
    await repository.updateQuarantineAttempt(claimed.id, attentionAttemptId, {
      attention_state: shouldRemainParked
        ? CaseAttentionState.PARKED
        : CaseAttentionState.REVIEW_REQUIRED,
      containment_status: shouldRemainParked
        ? CaseContainmentStatus.CONTAINED
        : CaseContainmentStatus.INCOMPLETE,
      parked_at: shouldRemainParked ? claimed.parked_at : null,
      parked_by: shouldRemainParked ? claimed.parked_by : null,
      metadata: directDelivered
        ? {
            breach_attention_direct_notified_at: completedAt,
            breach_attention_direct_message_id: message.id,
          }
        : attentionDelivered
          ? undefined
          : {
              breach_attention_delivery_failed_at: completedAt,
              breach_attention_message_id: message.id,
            },
    });
  }
}

async function deliverBreachAttention(
  deps: EventDependencies,
  claimed: VerificationEvent,
  message: Message
): Promise<{ directDelivered: boolean; attentionDelivered: boolean }> {
  let directDelivered = false;
  let queueAttention: ModerationQueueAttentionResult = {
    delivered: false,
    created: false,
  };
  try {
    queueAttention =
      (await deps.moderationQueueService?.recordQuarantineBreachAttention(claimed, message)) ??
      queueAttention;
  } catch (error) {
    console.warn(`Failed to queue quarantine breach attention for case ${claimed.id}:`, error);
  }

  const claimedMetadata = metadataToRecord(claimed.metadata);
  const directAlreadyNotified =
    typeof claimedMetadata.breach_attention_direct_notified_at === 'string';
  if (queueAttention.created || !directAlreadyNotified) {
    try {
      directDelivered = await deps.notificationManager.notifyAccountQuarantineAttention(
        claimed,
        'containment_breach',
        message
      );
    } catch (error) {
      console.warn(
        `Failed to send direct quarantine breach attention for case ${claimed.id}:`,
        error
      );
    }
  }
  const attentionDelivered = queueAttention.delivered || directDelivered || directAlreadyNotified;
  return { directDelivered, attentionDelivered };
}

function mayBeQuarantined(
  cachedConfig: Server,
  message: Message,
  quarantinedUserIds: ReadonlySet<string>
): boolean {
  const quarantineEntryEnabled = getAccountQuarantineSettings(cachedConfig.settings).enabled;
  const hasConfiguredCaseRole = Boolean(
    cachedConfig.case_role_id && message.member?.roles.cache.has(cachedConfig.case_role_id)
  );
  return !(
    !quarantinedUserIds.has(message.author.id) &&
    (!quarantineEntryEnabled || !hasConfiguredCaseRole)
  );
}

export async function recordParkedQuarantineBreach(
  deps: EventDependencies,
  message: Message
): Promise<void> {
  if (!deps.verificationEventRepository || !message.guild) {
    return;
  }

  try {
    await ensureConfigInitialized(deps);
    const cachedConfig = deps.configService.getCachedServerConfig(message.guild.id);
    if (!cachedConfig) {
      return;
    }

    const quarantinedUserIds = await getCachedActiveQuarantineUserIds(deps, message.guild.id);
    if (!mayBeQuarantined(cachedConfig, message, quarantinedUserIds)) return;

    if (isAllowedLockdownChannel(cachedConfig, message)) return;

    const activeCase = await findEnforcedActiveCase(deps, message.author.id, message.guild.id);
    if (
      isEnforcedCompromisedAccountCase(activeCase) &&
      activeCase.quarantine_attempt_id === null &&
      (!activeCase.thread_id || activeCase.thread_id !== message.channelId)
    ) {
      const wasParked =
        activeCase.attention_state === CaseAttentionState.PARKED &&
        activeCase.containment_status === CaseContainmentStatus.CONTAINED;
      const attentionAttemptId = `${CASE_ATTENTION_ATTEMPT_PREFIX}${randomUUID()}`;
      const claimed = await deps.verificationEventRepository.claimAccountQuarantineAttention(
        activeCase.id,
        message.guild.id,
        message.author.id,
        attentionAttemptId
      );
      if (!claimed) {
        return;
      }
      await completeBreachAttention(
        deps,
        deps.verificationEventRepository,
        message,
        claimed,
        attentionAttemptId,
        wasParked
      );
    }
  } catch (error) {
    console.warn('Failed to record parked quarantine breach attention:', error);
  }
}

export async function findEnforcedActiveCase(
  deps: EventDependencies,
  userId: string,
  serverId: string
): Promise<VerificationEvent | null> {
  if (!deps.verificationEventRepository) {
    return null;
  }
  const newestActive = await deps.verificationEventRepository.findActiveByUserAndServer(
    userId,
    serverId
  );
  if (isEnforcedCompromisedAccountCase(newestActive)) {
    return newestActive;
  }
  const compromisedCase = (
    await deps.verificationEventRepository.findByUserAndServer(userId, serverId)
  ).find((event) => isEnforcedCompromisedAccountCase(event));
  return compromisedCase ?? newestActive;
}

function isEnforcedCompromisedAccountCase(
  verificationEvent: VerificationEvent | null | undefined
): verificationEvent is VerificationEvent {
  return Boolean(
    verificationEvent &&
    verificationEvent.status === VerificationStatus.PENDING &&
    verificationEvent.case_kind === CaseKind.COMPROMISED_ACCOUNT &&
    verificationEvent.containment_status !== CaseContainmentStatus.NOT_APPLICABLE
  );
}

async function getCachedActiveQuarantineUserIds(
  deps: EventDependencies,
  serverId: string
): Promise<ReadonlySet<string>> {
  return deps.activeQuarantineCache.getActiveUserIds(
    serverId,
    async () => (await deps.verificationEventRepository?.findPendingByServer(serverId)) ?? []
  );
}
