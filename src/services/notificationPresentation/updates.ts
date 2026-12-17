import { metadataToRecord } from '../../utils/metadataRecord';
import { EmbedBuilder } from 'discord.js';
import type { VerificationThreadAnalysisResult } from '../GPTService';
import {
  AdminActionType,
  CaptchaChallenge,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { applyObservedActionPresentation, restoreObservedPendingPresentation } from './membership';
import {
  formatActorReference,
  LATEST_ADMIN_ACTION_FIELD_NAME,
  upsertField,
  EMBED_FIELD_VALUE_MAX_LENGTH,
  truncateEmbedFieldValue,
  THREAD_ANALYSIS_FIELD_NAME,
  MODERATION_ACTION_WARNING_FIELD_NAME,
  ACCOUNT_QUARANTINE_FIELD_NAME,
  CASE_COLOR_WARNING,
  CAPTCHA_FIELD_NAME,
} from './fields';
import {
  upsertLatestAdminActionField,
  upsertHandledResolutionField,
  formatAdminActionEvent,
} from './resolution';
import { formatThreadAnalysisFieldValue } from './analysis';
import { formatVerificationActionFailureFieldValue } from './failureDetails';

export function addObservedActionTakenField(
  embed: EmbedBuilder,
  actionDescription: string,
  adminId: string,
  timestamp: number,
  actionType?: AdminActionType
): void {
  if (actionType) {
    applyObservedActionPresentation(embed, actionType);
  }

  const field = {
    name: 'Action Taken',
    value: `${formatActorReference(adminId)} ${actionDescription} <t:${timestamp}:R>`,
    inline: false,
  };
  const existingFields =
    embed.data.fields?.filter(
      (existingField) =>
        existingField.name !== field.name && existingField.name !== 'Action Reverted'
    ) ?? [];
  embed.setFields(...existingFields, field);
}

export function addObservedActionRevertedField(
  embed: EmbedBuilder,
  actionDescription: string,
  adminId: string,
  timestamp: number
): void {
  restoreObservedPendingPresentation(embed);
  const field = {
    name: 'Action Reverted',
    value: `${formatActorReference(adminId)} ${actionDescription} <t:${timestamp}:R>`,
    inline: false,
  };
  const existingFields =
    embed.data.fields?.filter(
      (existingField) => existingField.name !== 'Action Taken' && existingField.name !== field.name
    ) ?? [];
  embed.setFields(...existingFields, field);
}

function replaceActionHistory(
  embed: EmbedBuilder,
  previousLog: string | undefined,
  previousAction: string | undefined,
  currentAction: string
): void {
  const history = [
    ...new Set([
      ...(previousLog?.split('\n') ?? []),
      ...(previousAction ? [`• ${previousAction}`] : []),
    ]),
  ].filter((entry) => entry !== `• ${currentAction}`);
  while (history.length > 1 && history.join('\n').length > EMBED_FIELD_VALUE_MAX_LENGTH) {
    history.shift();
  }
  embed.setFields(...(embed.data.fields ?? []).filter((field) => field.name !== 'Action Log'));
  if (history.length > 0) {
    embed.addFields({
      name: 'Action Log',
      value: truncateEmbedFieldValue(history.join('\n')),
      inline: false,
    });
  }
}

export function upsertAdminActionLog(
  embed: EmbedBuilder,
  actionTaken: AdminActionType,
  adminId: string,
  timestamp: number,
  threadUrl?: string,
  hasGuild?: boolean,
  trapReceipt?: VerificationEvent
): void {
  const actionLogField = embed.data.fields?.find((field) => field.name === 'Action Log');
  const previousAction = embed.data.fields?.find(
    (field) => field.name === LATEST_ADMIN_ACTION_FIELD_NAME
  )?.value;
  upsertLatestAdminActionField(embed, actionTaken, adminId, timestamp);

  if (threadUrl && actionTaken === AdminActionType.CREATE_THREAD) {
    upsertField(embed, {
      name: 'Verification Thread',
      value: `[Click here to view the thread](${threadUrl})`,
      inline: false,
    });
  }

  if (hasGuild && actionTaken === AdminActionType.VERIFY) {
    embed.setColor(0x00ff00);
  }
  if (hasGuild && actionTaken === AdminActionType.BAN) {
    embed.setColor(0x000000);
  }
  upsertHandledResolutionField(embed, actionTaken, adminId, timestamp, trapReceipt);

  const currentAction = formatAdminActionEvent(actionTaken, adminId, timestamp);
  replaceActionHistory(embed, actionLogField?.value, previousAction, currentAction);
}

export function upsertThreadAnalysisField(
  embed: EmbedBuilder,
  analysis: VerificationThreadAnalysisResult,
  analyzedMessageCount: number
): void {
  upsertField(embed, {
    name: THREAD_ANALYSIS_FIELD_NAME,
    value: formatThreadAnalysisFieldValue({ ...analysis, analyzedMessageCount }),
    inline: false,
  });
}

export function upsertVerificationActionFailureField(
  embed: EmbedBuilder,
  verificationEvent: VerificationEvent
): void {
  const actionFailureFieldValue = formatVerificationActionFailureFieldValue(
    verificationEvent.metadata
  );
  const fieldIndex = embed.data.fields?.findIndex(
    (field) => field.name === MODERATION_ACTION_WARNING_FIELD_NAME
  );

  if (actionFailureFieldValue) {
    const field = {
      name: MODERATION_ACTION_WARNING_FIELD_NAME,
      value: actionFailureFieldValue,
      inline: false,
    };
    if (fieldIndex !== undefined && fieldIndex >= 0) {
      embed.spliceFields(fieldIndex, 1, field);
    } else {
      embed.addFields(field);
    }
    return;
  }

  if (fieldIndex !== undefined && fieldIndex >= 0) {
    embed.spliceFields(fieldIndex, 1);
  }
}

export function upsertAccountQuarantinePresentation(
  embed: EmbedBuilder,
  verificationEvent: VerificationEvent
): void {
  const fields = (embed.data.fields ?? []).filter(
    (field) => field.name !== ACCOUNT_QUARANTINE_FIELD_NAME
  );
  if (
    verificationEvent.status !== VerificationStatus.PENDING ||
    verificationEvent.case_kind !== CaseKind.COMPROMISED_ACCOUNT
  ) {
    embed.setFields(...fields);
    return;
  }

  const metadata = metadataToRecord(verificationEvent.metadata);
  const quarantine = metadataToRecord(metadata.account_quarantine);
  const count = (value: unknown): number => (Array.isArray(value) ? value.length : 0);
  const failureStage =
    typeof quarantine.failure_stage === 'string' ? quarantine.failure_stage : null;
  const failureMessage = typeof quarantine.error === 'string' ? quarantine.error : null;
  const status =
    quarantine.result === 'failed'
      ? `Containment attempt failed${failureStage ? ` during ${failureStage.replace(/_/g, ' ')}` : ''}${failureMessage ? `: ${failureMessage}.` : '.'} Review the case and repair the failure before retrying quarantine.`
      : verificationEvent.attention_state === CaseAttentionState.PARKED &&
          verificationEvent.containment_status === CaseContainmentStatus.CONTAINED
        ? 'Contained and parked. Keep the verification thread open until the user reports recovery; release only through moderator verification, kick, or ban.'
        : verificationEvent.containment_status === CaseContainmentStatus.IN_PROGRESS
          ? 'Containment is currently in progress. A second quarantine attempt will be rejected.'
          : 'Containment is incomplete. Review and repair the blockers before retrying quarantine.';
  fields.push({
    name: ACCOUNT_QUARANTINE_FIELD_NAME,
    value: truncateEmbedFieldValue(
      [
        status,
        `Removed roles: ${count(quarantine.removed_role_ids)} · Retained roles: ${count(quarantine.retained_roles)} · Failed removals: ${count(quarantine.failed_removals)} · Permission bypasses: ${count(quarantine.member_bypasses)}`,
      ].join('\n')
    ),
    inline: false,
  });
  embed.setColor(CASE_COLOR_WARNING);
  embed.setTitle(
    verificationEvent.attention_state === CaseAttentionState.PARKED
      ? 'Account Quarantine Parked'
      : 'Account Quarantine Needs Review'
  );
  embed.setFields(...fields);
}

function captchaRequester(challenge: CaptchaChallenge): string | null {
  return challenge.requested_by
    ? `Requested by: ${formatActorReference(challenge.requested_by)}`
    : challenge.request_source === CaptchaChallengeRequestSource.AUTOMATIC_SUSPICIOUS_JOIN
      ? 'Requested by: Drasil suspicious-join policy'
      : challenge.request_source === CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE
        ? 'Requested by: Drasil trap-role rule'
        : null;
}

function captchaDelivery(challenge: CaptchaChallenge, deliveryLabel: string): string {
  return challenge.delivered_at
    ? `${deliveryLabel} delivered: <t:${Math.floor(challenge.delivered_at.getTime() / 1000)}:R>`
    : challenge.delivery_error_code
      ? `${deliveryLabel} delivery: failed (${challenge.delivery_error_code.replace(/_/g, ' ')})`
      : `${deliveryLabel} delivery: pending`;
}

function appendCaptchaHistory(lines: string[], challenge: CaptchaChallenge): void {
  const priorGenerationHistory = (challenge.history ?? []).filter(
    (entry) => entry.generation < challenge.generation
  );
  const priorHistory = priorGenerationHistory.slice(-3);
  if (priorHistory.length > 0) {
    const omittedCount = priorGenerationHistory.length - priorHistory.length;
    lines.push(
      'Previous generations:',
      ...priorHistory.map((entry) => {
        const outcome = entry.outcome?.replace(/_/g, ' ') ?? 'no outcome recorded';
        const delivery = entry.delivery_error_code
          ? `delivery failed (${entry.delivery_error_code.replace(/_/g, ' ')})`
          : 'no delivery failure recorded';
        return `• ${entry.generation}: ${entry.provider === 'discord_image' ? 'Discord image CAPTCHA' : 'Cloudflare Turnstile'}, ${outcome}, ${delivery}${entry.bypass_reason ? `, bypass: ${entry.bypass_reason}` : ''}`;
      }),
      ...(omittedCount > 0 ? [`• ${omittedCount} earlier generation(s) not shown`] : [])
    );
  }
}

export function upsertCaptchaChallengePresentation(
  embed: EmbedBuilder,
  challenge: CaptchaChallenge | null
): void {
  const fields = (embed.data.fields ?? []).filter(
    (field) => field.name !== CAPTCHA_FIELD_NAME && field.name !== 'Browser Security Check'
  );
  if (!challenge) {
    embed.setFields(...fields);
    return;
  }

  const statusLabels: Record<CaptchaChallengeStatus, string> = {
    [CaptchaChallengeStatus.PENDING]: 'Pending',
    [CaptchaChallengeStatus.PASSED]: 'Passed',
    [CaptchaChallengeStatus.FAILED]: 'Attempt limit reached',
    [CaptchaChallengeStatus.EXPIRED]: 'Expired',
    [CaptchaChallengeStatus.BYPASSED]: 'Bypassed by moderator',
    [CaptchaChallengeStatus.CANCELLED]: 'Cancelled',
  };
  const requestedAt = Math.floor(challenge.requested_at.getTime() / 1000);
  const expiresAt = Math.floor(challenge.expires_at.getTime() / 1000);
  const deliveryLabel = challenge.provider === 'discord_image' ? 'Check' : 'Link';
  const lines = [
    `Method: ${challenge.provider === 'discord_image' ? 'Discord image CAPTCHA' : 'Cloudflare Turnstile'}`,
    `Status: ${statusLabels[challenge.status]}`,
    `Generation: ${challenge.generation} · Submissions: ${challenge.submission_count}`,
    `Requested: <t:${requestedAt}:F> (<t:${requestedAt}:R>)`,
    challenge.status === CaptchaChallengeStatus.PENDING
      ? `Expires: <t:${expiresAt}:F> (<t:${expiresAt}:R>)`
      : null,
    captchaRequester(challenge),
    captchaDelivery(challenge, deliveryLabel),
    challenge.passed_at
      ? `Passed: <t:${Math.floor(challenge.passed_at.getTime() / 1000)}:F>`
      : null,
    challenge.bypassed_at
      ? `Bypassed: <t:${Math.floor(challenge.bypassed_at.getTime() / 1000)}:F>${challenge.bypassed_by ? ` by ${formatActorReference(challenge.bypassed_by)}` : ''}`
      : null,
    challenge.bypass_reason ? `Bypass reason: ${challenge.bypass_reason}` : null,
  ].filter((line): line is string => Boolean(line));
  appendCaptchaHistory(lines, challenge);
  fields.push({
    name: CAPTCHA_FIELD_NAME,
    value: truncateEmbedFieldValue(lines.join('\n')),
    inline: false,
  });
  embed.setFields(...fields);
}
