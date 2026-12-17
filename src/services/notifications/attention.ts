import { Message } from 'discord.js';
import { CaseKind, VerificationEvent } from '../../repositories/types';
import type { NotificationDependencies } from './dependencies';
import type { AccountQuarantineAttentionReason, CaptchaAttentionReason } from './contracts';

interface AttentionNotice {
  summary: string;
  supportThread: string | null;
  source?: string | null;
}

async function sendAttention(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent,
  describe: (roles: string | undefined) => AttentionNotice,
  failure: string
): Promise<boolean> {
  try {
    const serverConfig = await deps.configService.getServerConfig(verificationEvent.server_id);
    const adminChannel = await deps.configService.getAdminChannel(verificationEvent.server_id);
    if (!adminChannel) {
      return false;
    }

    const notificationRoleIds = deps.presentationBuilder.getCaseNotificationRoleIds(serverConfig);
    const { summary, supportThread, source } = describe(
      deps.presentationBuilder.formatRoleMentions(notificationRoleIds)
    );
    const lines = [
      summary,
      `User: <@${verificationEvent.user_id}> (\`${verificationEvent.user_id}\`)`,
      `Case: \`${verificationEvent.id}\``,
      supportThread,
      verificationEvent.private_evidence_thread_id
        ? `Evidence thread: <#${verificationEvent.private_evidence_thread_id}>`
        : null,
      source,
    ].filter((line): line is string => Boolean(line));

    await adminChannel.send({
      content: lines.join('\n'),
      allowedMentions: deps.presentationBuilder.createAdminAllowedMentions(notificationRoleIds),
    });
    return true;
  } catch (error) {
    console.warn(failure, error);
    return false;
  }
}

export async function notifyVerificationThreadUserResponse(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent,
  message: Message
): Promise<boolean> {
  return sendAttention(
    deps,
    verificationEvent,
    (roles) => {
      const responseLabel =
        verificationEvent.case_kind === CaseKind.COMPROMISED_ACCOUNT
          ? 'Quarantined user reports account recovery. Verify before releasing quarantine.'
          : 'Support-check reply needs review.';
      return {
        summary: `${roles} ${responseLabel}`.trim(),
        supportThread: `Support thread: <#${message.channelId}>`,
        source: `Message: ${message.url}`,
      };
    },
    `Failed to notify admins about support-check reply for verification event ${verificationEvent.id}:`
  );
}

export async function notifyAccountQuarantineAttention(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent,
  reason: AccountQuarantineAttentionReason,
  sourceMessage?: Message
): Promise<boolean> {
  return sendAttention(
    deps,
    verificationEvent,
    (roles) => {
      const summary =
        reason === 'containment_breach'
          ? 'Quarantine containment breach detected. Review immediately.'
          : reason === 'attention_delivery_incomplete'
            ? 'A quarantine alert may not have been delivered before recovery. Review immediately.'
            : reason === 'role_restoration_incomplete'
              ? 'Account verification completed, but quarantined roles still need restoration.'
              : 'Quarantine containment could not be confirmed. Review immediately.';
      return {
        summary: `${roles} ${summary}`.trim(),
        supportThread: verificationEvent.thread_id
          ? `Support thread: <#${verificationEvent.thread_id}>`
          : null,
        source: sourceMessage ? `Source message: ${sourceMessage.url}` : null,
      };
    },
    `Failed to notify admins about account quarantine attention for case ${verificationEvent.id}:`
  );
}

export async function notifyCaptchaAttention(
  deps: NotificationDependencies,
  verificationEvent: VerificationEvent,
  reason: CaptchaAttentionReason
): Promise<boolean> {
  return sendAttention(
    deps,
    verificationEvent,
    (roles) => {
      const summaries: Record<CaptchaAttentionReason, string> = {
        member_assistance:
          'A member requested moderator assistance with a Discord image security check. Review the pending case.',
        delivery_failed:
          'A security check could not be delivered. Review the case and retry when ready.',
        expired: 'A security check expired. The user remains restricted.',
        submission_limit:
          'A security check reached its submission limit. The user remains restricted.',
        evidence_only_pass: 'A security check was completed. Review the pending case.',
        trap_check_held:
          'Review the trap-role case, linked evidence and check delivery before restoring access.',
        trap_restriction_review:
          'This case was verified. Review the member’s current cases and restrictions separately before changing access.',
        trap_role_review:
          'Check the member’s current trap, case and access roles and Drasil’s role permissions before restoring access.',
        trap_compensation_failed:
          'The case role could not be confirmed after a release attempt. Check the member’s access now and reapply restrictions if needed.',
        automatic_resolution_held:
          'A security check passed, but current case state prevented automatic resolution.',
      };
      const summary = summaries[reason];
      const roleMentions = roles ?? '';
      return {
        summary: `${roleMentions} ${summary}`.trim(),
        supportThread: verificationEvent.thread_id
          ? `Support thread: <#${verificationEvent.thread_id}>`
          : null,
      };
    },
    `Failed to notify admins about security-check attention for case ${verificationEvent.id}:`
  );
}
