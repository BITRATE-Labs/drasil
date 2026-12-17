import { type RoleIntakeResult } from '@drasil/application';
import { GuildMember, User } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import {
  AdminActionType,
  DetectionType,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import { withDetectionTestingMetadata } from '../../utils/detectionEventAccounting';
import type { SecurityActionDependencies } from './dependencies';
import type { AdminCaseOptions, AdminCaseResult, RoleIntakeOptions } from './contracts';
import {
  ensureEntitiesExist,
  captureMemberAnalytics,
  runModerationQueueTask,
} from './detectionRecords';
import { getAdminCaseSourceMetadata, mergeActiveCaseMetadata } from './caseMetadata';
import { handleSuspiciousMember } from './caseRouting';

function describeAdminCase(
  options: AdminCaseOptions,
  moderator: User,
  normalizedReason?: string
): { reasonText: string; triggerContent: string; detectionType: DetectionType } {
  const isManualRoleIntake = options.metadata?.type === 'manual_role_intake';
  const isRoleIntake = options.metadata?.type === 'admin_role_intake' || isManualRoleIntake;
  const sourceRoleId =
    typeof options.metadata?.sourceRoleId === 'string' ? options.metadata.sourceRoleId : null;
  const assignedById =
    typeof options.metadata?.assignedById === 'string' ? options.metadata.assignedById : null;
  const assignedByText = assignedById ? `<@${assignedById}>` : 'an unknown moderator';
  const reasonSuffix = normalizedReason ? ` Reason: ${normalizedReason}` : '';
  const triggerSuffix = normalizedReason ? `: ${normalizedReason}` : '';
  if (isManualRoleIntake) {
    const actor = sourceRoleId
      ? `Manual intake role <@&${sourceRoleId}> assigned by ${assignedByText}`
      : `Manual intake role assigned by ${assignedByText}`;
    return {
      reasonText: `${actor}.${reasonSuffix}`,
      triggerContent: actor + triggerSuffix,
      detectionType: DetectionType.ROLE_INTAKE,
    };
  }
  if (isRoleIntake) {
    const source = sourceRoleId ? `Role intake from <@&${sourceRoleId}>` : 'Role intake';
    return {
      reasonText: `${source} started by <@${moderator.id}>.${reasonSuffix}`,
      triggerContent: `${source} by <@${moderator.id}>${triggerSuffix}`,
      detectionType: DetectionType.ROLE_INTAKE,
    };
  }
  return {
    reasonText: `Admin case opened by <@${moderator.id}>.${reasonSuffix}`,
    triggerContent: `Opened by <@${moderator.id}>${triggerSuffix}`,
    detectionType: DetectionType.ADMIN_CASE,
  };
}

export async function openAdminCase(
  deps: SecurityActionDependencies,
  member: GuildMember,
  moderator: User,
  options: AdminCaseOptions
): Promise<AdminCaseResult> {
  try {
    await ensureEntitiesExist(
      deps,
      member.guild.id,
      member.id,
      member.user.username,
      member.joinedAt?.toISOString()
    );

    const normalizedReason = options.reason?.trim() || undefined;
    const sourceMetadata = getAdminCaseSourceMetadata(options.metadata);
    const { reasonText, triggerContent, detectionType } = describeAdminCase(
      options,
      moderator,
      normalizedReason
    );
    const detectionEvent = await deps.detectionEventsRepository.create({
      server_id: member.guild.id,
      user_id: member.id,
      detection_type: detectionType,
      confidence: 1.0,
      reasons: [reasonText],
      detected_at: new Date(),
      metadata: withDetectionTestingMetadata(
        {
          type: 'admin_case',
          ...options.metadata,
          adminId: moderator.id,
          action: options.action,
          reason: normalizedReason ?? 'No reason provided.',
        },
        'server'
      ),
    });

    const detectionResult: DetectionResult = {
      label: 'SUSPICIOUS',
      confidence: 1.0,
      reasons: [reasonText],
      triggerSource: detectionType,
      triggerContent,
      detectionEventId: detectionEvent.id,
    };

    const handled = await handleSuspiciousMember(deps, member, detectionResult, {
      entitiesAlreadyEnsured: true,
      moderator,
      sourceMessage: options.sourceMessage,
    });
    if (handled) {
      await mergeActiveCaseMetadata(deps, member, sourceMetadata);
      captureMemberAnalytics(
        deps,
        member,
        'admin case opened',
        {
          has_reason: Boolean(normalizedReason),
          bulk_intake: options.metadata?.bulk_intake === true,
        },
        {
          moderatorId: moderator.id,
          detectionEventId: detectionEvent.id,
        }
      );
    }
    const serverMember = await deps.serverMemberRepository.findByServerAndUser(
      member.guild.id,
      member.id
    );
    return {
      opened: handled,
      caseRoleAttempted: true,
      caseRoleActive: serverMember?.case_role_active === true,
    };
  } catch (error) {
    console.error(`Failed to open admin case for ${member.user.tag}:`, error);
    throw error;
  }
}

export async function intakeRoleMembers(
  deps: SecurityActionDependencies,
  options: RoleIntakeOptions
): Promise<RoleIntakeResult> {
  return await deps.roleIntakeProcessor.intakeRoleMembers(options);
}

export async function handleManualFlag(
  deps: SecurityActionDependencies,
  member: GuildMember,
  moderator: User,
  reason?: string
): Promise<boolean> {
  try {
    await ensureEntitiesExist(
      deps,
      member.guild.id,
      member.id,
      member.user.username,
      member.joinedAt?.toISOString()
    );

    const normalizedReason = reason?.trim() || undefined;
    const reasonText = `Manually flagged by <@${moderator.id}>.${normalizedReason ? ` Reason: ${normalizedReason}` : ''}`;
    const detectionEvent = await deps.detectionEventsRepository.create({
      server_id: member.guild.id,
      user_id: member.id,
      detection_type: DetectionType.ADMIN_FLAG,
      confidence: 1.0,
      reasons: [reasonText],
      detected_at: new Date(),
      metadata: withDetectionTestingMetadata(
        {
          type: 'admin_flag',
          adminId: moderator.id,
          reason: normalizedReason ?? 'No reason provided.',
        },
        'server'
      ),
    });

    const detectionResult: DetectionResult = {
      label: 'SUSPICIOUS',
      confidence: 1.0,
      reasons: [reasonText],
      triggerSource: DetectionType.ADMIN_FLAG,
      triggerContent: `Flagged by <@${moderator.id}>${normalizedReason ? `: ${normalizedReason}` : ''}`,
      detectionEventId: detectionEvent.id,
    };

    const handled = await handleSuspiciousMember(deps, member, detectionResult, {
      entitiesAlreadyEnsured: true,
      moderator,
    });
    if (handled) {
      captureMemberAnalytics(
        deps,
        member,
        'manual flag submitted',
        {
          has_reason: Boolean(reason?.trim()),
        },
        {
          moderatorId: moderator.id,
          detectionEventId: detectionEvent.id,
        }
      );
    }
    return handled;
  } catch (error) {
    console.error(`Failed to handle manual flag for ${member.user.tag}:`, error);
    throw error;
  }
}

// TODO: Refactor reopenVerification to use events
/**
 * Reopens a verification event, and re-restricts the user (or unbans them?)
 * @param verificationEvent The verification event to reopen
 * @param moderator The moderator who is reopening the verification event
 * @returns Whether the action was successfully executed
 */
export async function reopenVerification(
  deps: SecurityActionDependencies,
  verificationEvent: VerificationEvent,
  moderator: User
): Promise<boolean> {
  try {
    const previousStatus = verificationEvent.status;

    const updatedEvent = await deps.verificationEventRepository.reopen(verificationEvent.id);

    if (!updatedEvent) {
      throw new Error(`Verification event ${verificationEvent.id} not found for reopen.`);
    }

    const guild = await deps.client.guilds.fetch(verificationEvent.server_id);
    const member = await guild.members.fetch(verificationEvent.user_id);

    await ensureEntitiesExist(
      deps,
      verificationEvent.server_id,
      verificationEvent.user_id,
      member.user.username,
      member.joinedAt?.toISOString()
    );

    await deps.userModerationService.applyCaseRole(member, moderator);
    await deps.threadManager.reopenVerificationThread(updatedEvent);
    await deps.notificationManager.logActionToMessage(
      updatedEvent,
      AdminActionType.REOPEN,
      moderator
    );
    await deps.notificationManager.updateNotificationButtons(
      updatedEvent,
      VerificationStatus.PENDING
    );
    await runModerationQueueTask(
      deps,
      `mirror case ${updatedEvent.id} to the live moderation queue`,
      (moderationQueueService) => moderationQueueService.upsertCaseMirror(updatedEvent)
    );

    await deps.adminActionService.recordAction({
      server_id: verificationEvent.server_id,
      user_id: verificationEvent.user_id,
      admin_id: moderator.id,
      verification_event_id: verificationEvent.id,
      action_type: AdminActionType.REOPEN,
      previous_status: previousStatus,
      new_status: VerificationStatus.PENDING,
      notes: null,
    });

    void deps.productAnalyticsService.captureUserEvent(
      verificationEvent.server_id,
      verificationEvent.user_id,
      'moderation action completed',
      { action_type: AdminActionType.REOPEN },
      {
        moderatorId: moderator.id,
        verificationEventId: verificationEvent.id,
        detectionEventId: verificationEvent.detection_event_id ?? undefined,
      }
    );

    return true;
  } catch (error) {
    console.error(
      `Failed to reopen verification event ${verificationEvent.id} for user ${verificationEvent.user_id}:`,
      error
    );
    throw error;
  }
}
