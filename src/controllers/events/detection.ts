import { notificationDeliveryFailure } from '../../utils/automaticResponseFailures';
import { withObservation, recordWorkflowOutcome } from '../../observability/langfuse';
import { hashIdentifier } from '../../observability/hash';
import { Message, GuildMember, PermissionFlagsBits } from 'discord.js';
import { UserProfileData } from '../../services/GPTService';
import { DetectionResult } from '../../services/DetectionOrchestrator';
import { globalConfig } from '../../config/GlobalConfig';
import {
  DetectionResponseSettings,
  getDetectionResponseSettings,
} from '../../utils/detectionResponseSettings';
import { type Server } from '../../repositories/types';
import type { EventDependencies } from './dependencies';

async function notifyObservedDetectionIfEligible(
  deps: EventDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  responseSettings: DetectionResponseSettings,
  sourceMessage?: Message
): Promise<void> {
  const confidencePercent = detectionResult.confidence * 100;
  if (confidencePercent < responseSettings.observedMinConfidenceThreshold) {
    console.log(
      `Detection confidence ${confidencePercent.toFixed(2)}% is below observed notification threshold ${responseSettings.observedMinConfidenceThreshold}% for guild ${member.guild.id}; recording only.`
    );
    recordWorkflowOutcome({
      output: {
        verdict: detectionResult.label,
        actual_outcome: 'record_only',
        detection_event_id: detectionResult.detectionEventId,
      },
    });
    return;
  }

  const notification = await deps.notificationManager.upsertObservedDetectionNotification(
    member,
    detectionResult,
    sourceMessage
  );
  if (notification && detectionResult.detectionEventId) {
    try {
      await deps.moderationQueueService?.upsertObservedAlertMirrorById(
        detectionResult.detectionEventId
      );
    } catch (error) {
      console.warn(
        `Failed to mirror observed alert ${detectionResult.detectionEventId} to the live moderation queue:`,
        error
      );
    }
  }

  if (!notification) {
    await deps.securityActionService.recordAutomaticResponseFailure(
      member,
      detectionResult,
      notificationDeliveryFailure(),
      sourceMessage
    );
  }

  recordWorkflowOutcome({
    output: {
      verdict: detectionResult.label,
      actual_outcome: notification ? 'observed_alert' : 'delivery_failed',
      detection_event_id: detectionResult.detectionEventId,
    },
    ...(notification ? {} : { level: 'ERROR' as const, statusMessage: 'delivery_failed' }),
  });
}

export async function handleAutomaticDetection(
  deps: EventDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  responseSettings: DetectionResponseSettings,
  actionThreshold: number,
  sourceMessage?: Message
): Promise<void> {
  return withObservation('apply-outcome', 'tool', async (): Promise<void> => {
    if (detectionResult.label !== 'SUSPICIOUS') {
      recordWorkflowOutcome({
        output: { verdict: detectionResult.label, actual_outcome: 'no_action' },
      });
      return;
    }

    const confidencePercent = detectionResult.confidence * 100;
    const routesWithoutCaseHandling =
      responseSettings.mode === 'record_only' ||
      responseSettings.mode === 'notify_only' ||
      confidencePercent < actionThreshold;
    if (sourceMessage && !detectionResult.detectionEventId && routesWithoutCaseHandling) {
      detectionResult.detectionEventId = await deps.securityActionService.recordSuspiciousMessage(
        member,
        detectionResult,
        sourceMessage
      );
    }

    switch (responseSettings.mode) {
      case 'record_only':
        recordWorkflowOutcome({
          output: {
            verdict: detectionResult.label,
            actual_outcome: 'record_only',
            detection_event_id: detectionResult.detectionEventId,
          },
          metadata: {
            requested_mode: responseSettings.mode,
            effective_mode: responseSettings.mode,
          },
        });
        console.log(
          `Recorded suspicious detection for ${member.user.tag}; response mode is record_only.`
        );
        return;

      case 'notify_only':
        await notifyObservedDetectionIfEligible(
          deps,
          member,
          detectionResult,
          responseSettings,
          sourceMessage
        );
        return;

      case 'restrict':
        if (confidencePercent < actionThreshold) {
          await notifyObservedDetectionIfEligible(
            deps,
            member,
            detectionResult,
            responseSettings,
            sourceMessage
          );
          return;
        }
        if (sourceMessage) {
          await deps.securityActionService.handleSuspiciousMessage(
            member,
            detectionResult,
            sourceMessage
          );
        } else {
          await deps.securityActionService.handleSuspiciousJoin(member, detectionResult);
        }
        return;

      case 'off':
        recordWorkflowOutcome({
          output: { verdict: detectionResult.label, actual_outcome: 'no_action' },
        });
        return;
    }
  });
}

export async function runJoinDetectionForMember(
  deps: EventDependencies,
  member: GuildMember,
  serverConfig: Server
): Promise<void> {
  const responseSettings = getDetectionResponseSettings(serverConfig.settings, 'join');
  if (responseSettings.mode === 'off') {
    console.log(
      `Automatic detection is disabled for guild ${member.guild.id}; skipping join scan.`
    );
    return;
  }
  if (
    responseSettings.automaticDetectionExemptModerators &&
    hasAutomaticDetectionExemptPermissions(member)
  ) {
    return;
  }

  const actionThreshold =
    serverConfig.settings.min_confidence_threshold ??
    globalConfig.getSettings().defaultServerSettings.minConfidenceThreshold;
  if (await handleRejoinAfterKick(deps, member, responseSettings, actionThreshold)) {
    return;
  }

  return withObservation(
    'join-moderation',
    'chain',
    async (): Promise<void> => {
      // Extract profile data
      const profileData = extractUserProfileData(member);

      // Run detection on new join
      const detectionResult = await deps.detectionOrchestrator.detectNewJoin(
        member.guild.id, // Pass serverId
        member.id, // Pass userId
        profileData
      );

      await handleAutomaticDetection(
        deps,
        member,
        detectionResult,
        responseSettings,
        actionThreshold
      );
    },
    {
      metadata: {
        guild_hash: hashIdentifier(member.guild.id),
        user_hash: hashIdentifier(member.id),
      },
    },
    undefined
  );
}

async function handleRejoinAfterKick(
  deps: EventDependencies,
  member: GuildMember,
  responseSettings: DetectionResponseSettings,
  actionThreshold: number
): Promise<boolean> {
  const priorKick = await deps.userModerationService?.findLatestKickOutcome(
    member.guild.id,
    member.id
  );
  if (!priorKick) {
    return false;
  }

  const detectionResult = await deps.securityActionService.recordRejoinAfterKickDetection(
    member,
    priorKick
  );

  if (responseSettings.mode === 'record_only') {
    console.log(
      `Recorded rejoin-after-kick detection for ${member.user.tag}; response mode is record_only.`
    );
    return true;
  }

  await handleAutomaticDetection(deps, member, detectionResult, responseSettings, actionThreshold);
  return true;
}

/**
 * Helper method to extract user profile data for GPT analysis
 * Only includes data directly available through Discord.js API
 */
export function extractUserProfileData(
  member: GuildMember,
  context?: Pick<UserProfileData, 'recentMessages' | 'channelContext'>
): UserProfileData {
  // Ensure serverId and userId are included for detectNewJoin context
  return {
    serverId: member.guild.id, // Added serverId
    userId: member.id, // Added userId
    username: member.user.username,
    discriminator: member.user.discriminator,
    nickname: member.nickname || undefined,
    accountCreatedAt: new Date(member.user.createdTimestamp),
    joinedServerAt: member.joinedAt ? new Date(member.joinedAt) : new Date(),
    recentMessages: context?.recentMessages ?? [],
    channelContext: context?.channelContext ?? [],
    isGuildOwner: member.guild.ownerId === member.id,
    hasModerationPermissions: hasAutomaticDetectionExemptPermissions(member),
    moderationPermissions: getModerationPermissionSummary(member),
  };
}

export function hasAutomaticDetectionExemptPermissions(member: GuildMember): boolean {
  return member.permissions.any([
    PermissionFlagsBits.Administrator,
    PermissionFlagsBits.ManageGuild,
    PermissionFlagsBits.ModerateMembers,
    PermissionFlagsBits.KickMembers,
    PermissionFlagsBits.BanMembers,
  ]);
}

export function isAutomaticDetectionExemptByCachedSettings(
  deps: EventDependencies,
  member: GuildMember
): boolean {
  const cachedConfig = deps.configService.getCachedServerConfig(member.guild.id);
  if (!cachedConfig?.settings) {
    return false;
  }

  const responseSettings = getDetectionResponseSettings(cachedConfig.settings);

  return (
    responseSettings.automaticDetectionExemptModerators &&
    hasAutomaticDetectionExemptPermissions(member)
  );
}

function getModerationPermissionSummary(member: GuildMember): string[] {
  const permissions = [
    { flag: PermissionFlagsBits.Administrator, label: 'administrator' },
    { flag: PermissionFlagsBits.ManageGuild, label: 'manage_guild' },
    { flag: PermissionFlagsBits.ModerateMembers, label: 'moderate_members' },
    { flag: PermissionFlagsBits.KickMembers, label: 'kick_members' },
    { flag: PermissionFlagsBits.BanMembers, label: 'ban_members' },
  ];

  return permissions.filter(({ flag }) => member.permissions.has(flag)).map(({ label }) => label);
}
