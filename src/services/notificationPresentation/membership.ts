import { metadataToRecord } from '../../utils/metadataRecord';
import { EmbedBuilder } from 'discord.js';
import { AdminActionType, VerificationEvent, VerificationStatus } from '../../repositories/types';
import type { CaseMembershipState, PendingMembershipPresentation } from './contracts';
import {
  CASE_COLOR_WARNING,
  CASE_COLOR_CLOSED,
  CASE_COLOR_VERIFIED,
  CASE_COLOR_BANNED,
  CASE_COLOR_PENDING,
  isUserReportEmbed,
} from './fields';

export function getCaseMembershipState(verificationEvent: VerificationEvent): CaseMembershipState {
  const metadata = metadataToRecord(verificationEvent.metadata);
  return metadata.membership_state === 'left_or_removed' ? 'left_or_removed' : 'in_server';
}

function getPendingMembershipPresentation(
  verificationEvent: VerificationEvent
): PendingMembershipPresentation | null {
  if (verificationEvent.status !== VerificationStatus.PENDING) {
    return null;
  }

  const metadata = metadataToRecord(verificationEvent.metadata);
  if (metadata.membership_state !== 'left_or_removed') {
    return null;
  }

  const memberLeftAt =
    typeof metadata.member_left_at === 'string'
      ? Math.floor(new Date(metadata.member_left_at).getTime() / 1000)
      : null;
  const when = memberLeftAt && Number.isFinite(memberLeftAt) ? ` at <t:${memberLeftAt}:F>` : '';

  return {
    title: 'Member Left Server',
    description: `<@${verificationEvent.user_id}> left or was removed while this case is still pending. They cannot respond in the verification thread.`,
    fieldValue: `Left or removed${when}. Use Ban by ID if moderation should continue, or Close No Action if no action is needed.`,
  };
}

export function upsertPendingMembershipField(
  embed: EmbedBuilder,
  verificationEvent: VerificationEvent
): void {
  const membershipPresentation = getPendingMembershipPresentation(verificationEvent);
  const fields = (embed.data.fields ?? []).filter((field) => field.name !== 'Membership');

  if (!membershipPresentation) {
    embed.setFields(...fields);
    return;
  }

  embed.setColor(CASE_COLOR_WARNING);
  embed.setTitle(membershipPresentation.title);
  embed.setDescription(membershipPresentation.description);
  const triggerIndex = fields.findIndex((field) => field.name === 'Trigger');
  const insertIndex = triggerIndex >= 0 ? triggerIndex : fields.length;
  fields.splice(insertIndex, 0, {
    name: 'Membership',
    value: membershipPresentation.fieldValue,
    inline: false,
  });
  embed.setFields(...fields);
}

export function applyObservedActionPresentation(
  embed: EmbedBuilder,
  actionType: AdminActionType
): void {
  const userId = embed.data.fields?.find((field) => field.name === 'User ID')?.value;
  const userReference = userId ? `<@${userId}>` : 'This user';

  switch (actionType) {
    case AdminActionType.DISMISS:
      embed.setColor(CASE_COLOR_CLOSED);
      embed.setTitle('Observed Alert Dismissed');
      embed.setDescription(
        `${userReference}'s observed alert was dismissed. No further moderator action is pending for this alert.`
      );
      return;
    case AdminActionType.FALSE_POSITIVE:
      embed.setColor(CASE_COLOR_VERIFIED);
      embed.setTitle('Observed Alert Marked False Positive');
      embed.setDescription(
        `${userReference}'s observed alert was marked as a false positive. No further moderator action is pending for this alert.`
      );
      return;
    case AdminActionType.BAN:
      embed.setColor(CASE_COLOR_BANNED);
      embed.setTitle('Observed Alert Handled: Banned');
      embed.setDescription(`${userReference} was banned.`);
      return;
    case AdminActionType.RESTRICT:
      embed.setColor(CASE_COLOR_PENDING);
      embed.setTitle('Moderation Case Opened');
      embed.setDescription(`${userReference} was moved into a moderation case.`);
      return;
    case AdminActionType.OPEN_CASE:
      embed.setColor(CASE_COLOR_PENDING);
      embed.setTitle('Moderation Case Opened');
      embed.setDescription(`${userReference} was moved into a moderation case.`);
      return;
    default:
      return;
  }
}

export function restoreObservedPendingPresentation(embed: EmbedBuilder): void {
  const userId = embed.data.fields?.find((field) => field.name === 'User ID')?.value;
  const userReference = userId ? `<@${userId}>` : 'this user';
  embed.setColor(CASE_COLOR_WARNING);
  embed.setTitle('Suspicious Activity Observed');
  embed.setDescription(
    isUserReportEmbed(embed)
      ? `${userReference} was reported by a user. No case was opened automatically.`
      : `Drasil observed suspicious activity from ${userReference}. No case was opened automatically.`
  );
}
