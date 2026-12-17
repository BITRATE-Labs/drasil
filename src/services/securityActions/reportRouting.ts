import { withObservation, recordObservation } from '../../observability/langfuse';
import { hashIdentifier } from '../../observability/hash';
import { GuildMember, User } from 'discord.js';
import { DetectionResult } from '../DetectionOrchestrator';
import type { ReportAIAnalysis } from '../GPTService';
import { getReportAiSettings } from '../../utils/reportAiSettings';
import { getReportIntakeSettings } from '../../utils/reportIntakeSettings';
import { getDetectionResponseSettings } from '../../utils/detectionResponseSettings';
import type { SecurityActionDependencies } from './dependencies';
import { upsertReportObservedAlertOrActiveCase } from './observedAlerts';
import { autoKickSuspiciousMember } from './automaticResponses';
import { handleSuspiciousMember } from './caseRouting';
import { ensureEntitiesExist, captureMemberAnalytics } from './detectionRecords';
import type { ConfirmedReportIntakeContext } from './contracts';

async function routeConfirmedReportIntake(
  deps: SecurityActionDependencies,
  member: GuildMember,
  detectionResult: DetectionResult,
  detectionEventId: string
): Promise<void> {
  return withObservation('apply-outcome', 'tool', async (): Promise<void> => {
    const server = await deps.serverRepository.findByGuildId(member.guild.id);
    const intakeSettings = getReportIntakeSettings(server?.settings);
    const detectionSettings = getDetectionResponseSettings(server?.settings ?? {});
    const reportAiSettings = getReportAiSettings(server?.settings);
    const route = resolveConfirmedReportIntakeRoute(
      intakeSettings.confirmedResponseMode,
      reportAiSettings,
      detectionSettings,
      detectionResult.reportAiAnalysis
    );

    if (route === 'observed_alert') {
      await upsertReportObservedAlertOrActiveCase(deps, member, detectionResult, detectionEventId);
      return;
    }

    if (route === 'kick') {
      await autoKickSuspiciousMember(deps, member, detectionResult, undefined, 'report_intake');
      return;
    }

    const handled = await handleSuspiciousMember(deps, member, detectionResult, {
      entitiesAlreadyEnsured: true,
      useReportReviewThread: false,
    });
    if (!handled) {
      throw new Error(`Failed to route confirmed report intake as ${route}`);
    }
  });
}

function resolveConfirmedReportIntakeRoute(
  configuredMode: 'observed_alert' | 'open_case' | 'kick',
  reportAiSettings: ReturnType<typeof getReportAiSettings>,
  detectionSettings: ReturnType<typeof getDetectionResponseSettings>,
  reportAiAnalysis?: ReportAIAnalysis
): 'observed_alert' | 'open_case' | 'kick' {
  if (configuredMode === 'observed_alert') {
    return 'observed_alert';
  }

  if (!reportAiAnalysis) {
    warnConfirmedReportIntakeFallback(configuredMode, reportAiSettings.maxAction);
    return 'observed_alert';
  }

  if (configuredMode === 'kick') {
    if (
      detectionSettings.reportIntakeAutoKickEnabled &&
      reportAiSettings.maxAction === 'open_case' &&
      reportAiAnalysis.recommendedAction === 'open_case' &&
      reportAiAnalysis.confidence * 100 >= detectionSettings.autoKickMinConfidenceThreshold
    ) {
      return 'kick';
    }

    warnConfirmedReportIntakeFallback(configuredMode, reportAiSettings.maxAction);
    return 'observed_alert';
  }

  if (
    reportAiSettings.maxAction === 'open_case' &&
    reportAiAnalysis.recommendedAction === 'open_case' &&
    reportAiAnalysis.confidence >= reportAiSettings.openCaseThreshold
  ) {
    return 'open_case';
  }

  warnConfirmedReportIntakeFallback(configuredMode, reportAiSettings.maxAction);

  return 'observed_alert';
}

function warnConfirmedReportIntakeFallback(
  configuredMode: 'open_case' | 'kick',
  maxAction: string
): void {
  console.warn(
    `[ReportIntake] confirmedResponseMode is '${configuredMode}' but maxAction ('${maxAction}') or AI analysis did not meet thresholds; falling back to observed_alert.`
  );
}

async function ensureReportTarget(
  deps: SecurityActionDependencies,
  member: GuildMember
): Promise<void> {
  await ensureEntitiesExist(
    deps,
    member.guild.id,
    member.id,
    member.user.username,
    member.joinedAt?.toISOString()
  );
}

export async function handleUserReport(
  deps: SecurityActionDependencies,
  member: GuildMember,
  reporter: User,
  reason?: string
): Promise<boolean> {
  return withObservation(
    'report-moderation',
    'chain',
    async (): Promise<boolean> => {
      try {
        await ensureReportTarget(deps, member);

        const { detectionEvent, detectionResult } =
          await deps.reportDetectionBuilder.createUserReportDetection(member, reporter, reason);

        await upsertReportObservedAlertOrActiveCase(
          deps,
          member,
          detectionResult,
          detectionEvent.id
        );
        captureMemberAnalytics(
          deps,
          member,
          'user report submitted',
          {
            report_type: 'user_report',
            has_reason: Boolean(reason?.trim()),
          },
          {
            reporterId: reporter.id,
            detectionEventId: detectionEvent.id,
          }
        );
        return true;
      } catch (error) {
        console.error(`Failed to handle user report for ${member.user.tag}:`, error);
        throw error;
      }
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

export async function hasConfirmedReportIntakeReceipt(
  deps: SecurityActionDependencies,
  intakeId: string,
  targetUserId: string,
  token: string,
  serverId: string
): Promise<boolean> {
  const detection = await deps.detectionEventsRepository.findByReportIntakeId(intakeId);
  if (!detection || detection.user_id !== targetUserId || detection.server_id !== serverId)
    return false;
  const metadata = detection.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  const receipt = metadata.reportIntakeSubmissionReceipt;
  return Boolean(
    receipt &&
    typeof receipt === 'object' &&
    !Array.isArray(receipt) &&
    'token' in receipt &&
    receipt.token === token &&
    'targetUserId' in receipt &&
    receipt.targetUserId === targetUserId &&
    'acceptedAt' in receipt &&
    typeof receipt.acceptedAt === 'string'
  );
}

async function recordConfirmedReportIntakeReceipt(
  deps: SecurityActionDependencies,
  detectionId: string,
  member: GuildMember,
  report: ConfirmedReportIntakeContext
): Promise<void> {
  if (report.submissionToken) {
    const saved = await deps.detectionEventsRepository.patchMetadata(detectionId, {
      reportIntakeSubmissionReceipt: {
        token: report.submissionToken,
        targetUserId: member.id,
        acceptedAt: new Date().toISOString(),
      },
    });
    if (!saved) throw new Error('Confirmed intake completion receipt was not saved');
  }
}

export async function handleConfirmedReportIntake(
  deps: SecurityActionDependencies,
  member: GuildMember,
  reporter: User,
  report: ConfirmedReportIntakeContext
): Promise<boolean> {
  return withObservation(
    'report-moderation',
    'chain',
    async (): Promise<boolean> => {
      try {
        await ensureReportTarget(deps, member);

        const existingDetectionEvent = report.intakeId
          ? await deps.detectionEventsRepository.findByReportIntakeId(report.intakeId)
          : null;
        if (
          existingDetectionEvent &&
          existingDetectionEvent.server_id === member.guild.id &&
          existingDetectionEvent.user_id === member.id
        ) {
          const detectionResult =
            deps.reportDetectionBuilder.createUserReportDetectionResult(existingDetectionEvent);
          recordObservation('chain', {
            metadata: { detection_reused: true, detection_event_id: existingDetectionEvent.id },
          });
          await routeConfirmedReportIntake(
            deps,
            member,
            detectionResult,
            existingDetectionEvent.id
          );
          await recordConfirmedReportIntakeReceipt(deps, existingDetectionEvent.id, member, report);
          return true;
        }

        const { detectionEvent, detectionResult } =
          await deps.reportDetectionBuilder.createUserReportDetection(
            member,
            reporter,
            report.reason,
            {
              attachments: report.attachments,
              metadata: {
                source: 'report_intake',
                ...(report.intakeId ? { reportIntakeId: report.intakeId } : {}),
              },
            }
          );

        await routeConfirmedReportIntake(deps, member, detectionResult, detectionEvent.id);
        await recordConfirmedReportIntakeReceipt(deps, detectionEvent.id, member, report);
        captureMemberAnalytics(
          deps,
          member,
          'report intake submitted',
          {
            report_type: 'report_intake',
            has_reason: Boolean(report.reason?.trim()),
            has_attachments: Boolean(report.attachments?.length),
          },
          {
            reporterId: reporter.id,
            detectionEventId: detectionEvent.id,
          }
        );
        return true;
      } catch (error) {
        console.error(`Failed to handle confirmed report intake for ${member.user.tag}:`, error);
        throw error;
      }
    },
    {
      metadata: {
        guild_hash: hashIdentifier(member.guild.id),
        user_hash: hashIdentifier(member.id),
      },
    },
    report.intakeId
      ? {
          sessionId: `${process.env.LANGFUSE_TRACING_ENVIRONMENT ?? 'development'}:intake:${report.intakeId}`,
        }
      : undefined
  );
}
