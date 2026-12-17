import { EmbedBuilder } from 'discord.js';
import { AdminActionType, VerificationEvent, VerificationStatus } from '../../repositories/types';
import { isTrapCheckResolution } from '../../utils/verificationResolution';
import { upsertPendingMembershipField } from './membership';
import {
  CASE_COLOR_VERIFIED,
  CASE_COLOR_BANNED,
  CASE_COLOR_WARNING,
  CASE_COLOR_CLOSED,
  RESOLUTION_FIELD_NAME,
  CASE_COLOR_PENDING,
  isUserReportEmbed,
  formatActorReference,
  LATEST_ADMIN_ACTION_FIELD_NAME,
} from './fields';
import type { VerificationResolutionPresentation } from './contracts';

export function upsertResolvedCasePresentation(
  embed: EmbedBuilder,
  verificationEvent: VerificationEvent,
  status: VerificationStatus
): void {
  const actionTaken = getResolutionAction(status);
  if (!actionTaken) {
    clearResolvedCasePresentation(embed);
    upsertPendingMembershipField(embed, verificationEvent);
    return;
  }

  if (status === VerificationStatus.VERIFIED) {
    embed.setColor(CASE_COLOR_VERIFIED);
  } else if (status === VerificationStatus.BANNED) {
    embed.setColor(CASE_COLOR_BANNED);
  } else if (status === VerificationStatus.KICKED) {
    embed.setColor(CASE_COLOR_WARNING);
  } else if (status === VerificationStatus.CLOSED_NO_ACTION) {
    embed.setColor(CASE_COLOR_CLOSED);
  }

  const resolvedAt = verificationEvent.resolved_at
    ? Math.floor(verificationEvent.resolved_at.getTime() / 1000)
    : null;
  upsertHandledResolutionField(
    embed,
    actionTaken,
    verificationEvent.resolved_by,
    resolvedAt,
    verificationEvent
  );

  if (verificationEvent.resolved_by && resolvedAt) {
    upsertLatestAdminActionField(embed, actionTaken, verificationEvent.resolved_by, resolvedAt);
  }
}

function clearResolvedCasePresentation(embed: EmbedBuilder): void {
  const fields = embed.data.fields ?? [];
  const hasResolutionField = fields.some((field) => field.name === RESOLUTION_FIELD_NAME);
  const hasHandledTitle = embed.data.title?.startsWith('Case Handled:') ?? false;
  const hasHandledDescription =
    embed.data.description?.includes('No further moderator action is pending.') ?? false;

  if (!hasResolutionField && !hasHandledTitle && !hasHandledDescription) {
    return;
  }

  embed.setColor(CASE_COLOR_PENDING);
  embed.setTitle(getPendingTitleFromExistingEmbed(embed));
  embed.setDescription(getPendingDescriptionFromExistingEmbed(embed));
  embed.setFields(
    ...fields.filter((field) => field.name !== RESOLUTION_FIELD_NAME && field.name !== 'Membership')
  );
}

function getPendingTitleFromExistingEmbed(embed: EmbedBuilder): string {
  if (embed.data.fields?.some((field) => field.name === 'Report')) {
    return 'Moderation Case Opened';
  }
  const trigger = embed.data.fields?.find((field) => field.name === 'Trigger')?.value ?? '';
  if (isUserReportEmbed(embed)) {
    return 'User Report Submitted';
  }

  if (trigger.startsWith('Admin-opened case:')) {
    return 'Admin Review Case Opened';
  }

  return 'Suspicious User Detected';
}

function getPendingDescriptionFromExistingEmbed(embed: EmbedBuilder): string {
  const userId = embed.data.fields?.find((field) => field.name === 'User ID')?.value;
  if (userId) {
    return isUserReportEmbed(embed)
      ? `<@${userId}> has an open case awaiting moderator review.`
      : `<@${userId}> has been flagged as suspicious.`;
  }

  return 'Case is pending moderator review.';
}

function formatAdminActionLabel(actionTaken: AdminActionType): string {
  switch (actionTaken) {
    case AdminActionType.BAN:
      return 'Banned';
    case AdminActionType.KICK:
      return 'Kicked';
    case AdminActionType.CLOSE_NO_ACTION:
      return 'Closed with no action';
    case AdminActionType.VERIFY:
      return 'Verified';
    case AdminActionType.CREATE_THREAD:
      return 'Created verification thread';
    case AdminActionType.REOPEN:
      return 'Reopened verification';
    case AdminActionType.RESTRICT:
      return 'Applied case role';
    case AdminActionType.LIFT_RESTRICTION:
      return 'Removed case role';
    case AdminActionType.OPEN_CASE:
      return 'Opened case';
    case AdminActionType.DISMISS:
      return 'Dismissed alert';
    case AdminActionType.FALSE_POSITIVE:
      return 'Marked false positive';
    case AdminActionType.UNDO_OBSERVED_ACTION:
      return 'Undid observed action';
    case AdminActionType.REJECT:
      return 'Rejected';
    case AdminActionType.QUARANTINE_COMPROMISED_ACCOUNT:
      return 'Quarantined compromised account';
    default:
      return actionTaken;
  }
}

export function formatAdminActionEvent(
  actionTaken: AdminActionType,
  adminId: string,
  timestamp: number
): string {
  return `${formatAdminActionLabel(actionTaken)} by ${formatActorReference(adminId)} at <t:${timestamp}:F>`;
}

export function upsertLatestAdminActionField(
  embed: EmbedBuilder,
  actionTaken: AdminActionType,
  adminId: string,
  timestamp: number
): void {
  const field = {
    name: LATEST_ADMIN_ACTION_FIELD_NAME,
    value: formatAdminActionEvent(actionTaken, adminId, timestamp),
    inline: false,
  };
  const fields = (embed.data.fields ?? []).filter(
    (existingField) => existingField.name !== field.name
  );
  const confidenceIndex = fields.findIndex(
    (existingField) => existingField.name === 'Detection Confidence'
  );
  const insertIndex = confidenceIndex >= 0 ? confidenceIndex + 1 : 0;
  fields.splice(insertIndex, 0, field);
  embed.setFields(...fields);
}

export function upsertLatestResolutionField(
  embed: EmbedBuilder,
  verificationEvent: VerificationEvent
): void {
  if (!verificationEvent.resolved_by || !verificationEvent.resolved_at) {
    return;
  }

  const actionTaken = getResolutionAction(verificationEvent.status);
  if (!actionTaken) {
    return;
  }

  upsertLatestAdminActionField(
    embed,
    actionTaken,
    verificationEvent.resolved_by,
    Math.floor(verificationEvent.resolved_at.getTime() / 1000)
  );
}

export function getVerificationResolutionPresentation(
  verificationEvent: VerificationEvent
): VerificationResolutionPresentation | null {
  const actionTaken = getResolutionAction(verificationEvent.status);
  if (!actionTaken) {
    return null;
  }

  const resolvedAt = verificationEvent.resolved_at
    ? Math.floor(verificationEvent.resolved_at.getTime() / 1000)
    : null;

  return {
    title: formatHandledTitle(actionTaken),
    fieldValue: formatResolutionFieldValue(
      actionTaken,
      verificationEvent.resolved_by,
      resolvedAt,
      isTrapCheckResolution(verificationEvent)
    ),
  };
}

export function formatHandledDescription(userId: string, event: VerificationEvent): string {
  return isTrapCheckResolution(event)
    ? `<@${userId}> completed the security check for this case.`
    : `<@${userId}> has been handled. No further moderator action is pending.`;
}

export function upsertHandledResolutionField(
  embed: EmbedBuilder,
  actionTaken: AdminActionType,
  adminId: string | null,
  timestamp: number | null,
  event?: VerificationEvent
): void {
  if (
    actionTaken !== AdminActionType.VERIFY &&
    actionTaken !== AdminActionType.BAN &&
    actionTaken !== AdminActionType.KICK &&
    actionTaken !== AdminActionType.CLOSE_NO_ACTION
  ) {
    return;
  }

  embed.setTitle(formatHandledTitle(actionTaken));
  const trapReceipt =
    actionTaken === AdminActionType.VERIFY && event && isTrapCheckResolution(event);
  if (trapReceipt) embed.setDescription(formatHandledDescription(event.user_id, event));
  const field = {
    name: RESOLUTION_FIELD_NAME,
    value: formatResolutionFieldValue(actionTaken, adminId, timestamp, trapReceipt),
    inline: false,
  };
  const fields = (embed.data.fields ?? []).filter(
    (existingField) => existingField.name !== field.name
  );
  fields.splice(0, 0, field);
  embed.setFields(...fields);
}

function getResolutionAction(status: VerificationStatus): AdminActionType | null {
  switch (status) {
    case VerificationStatus.BANNED:
      return AdminActionType.BAN;
    case VerificationStatus.KICKED:
      return AdminActionType.KICK;
    case VerificationStatus.VERIFIED:
      return AdminActionType.VERIFY;
    case VerificationStatus.CLOSED_NO_ACTION:
      return AdminActionType.CLOSE_NO_ACTION;
    case VerificationStatus.PENDING:
      return null;
  }
}

function formatHandledTitle(actionTaken: AdminActionType): string {
  return `Case Handled: ${formatAdminActionLabel(actionTaken)}`;
}

function formatResolutionFieldValue(
  actionTaken: AdminActionType,
  adminId: string | null,
  timestamp: number | null,
  trapReceipt = false
): string {
  const actor = adminId ? ` by ${formatActorReference(adminId)}` : '';
  const when = timestamp ? ` at <t:${timestamp}:F>` : '';
  const scope = trapReceipt
    ? 'Other cases and restrictions are unchanged.'
    : 'No further moderator action is pending.';
  return `${formatAdminActionLabel(actionTaken)}${actor}${when}\n${scope}`;
}
