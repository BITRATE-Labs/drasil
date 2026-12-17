import {
  withObservation,
  recordObservation,
  recordWorkflowOutcome,
} from '../../observability/langfuse';
import { hashIdentifier } from '../../observability/hash';
import { GuildMember, User, APIUser } from 'discord.js';
import { getUserReportSettings } from '../../utils/userReportSettings';
import type { SecurityActionDependencies } from './dependencies';
import type { MessageReportContext } from './contracts';
import { upsertReportObservedAlertOrActiveCase } from './observedAlerts';
import { captureMemberAnalytics } from './detectionRecords';

export async function handleMessageReport(
  deps: SecurityActionDependencies,
  targetUser: User | APIUser,
  reporter: User | APIUser,
  report: MessageReportContext
): Promise<boolean> {
  return withObservation(
    'report-moderation',
    'chain',
    async (): Promise<boolean> => {
      try {
        await deps.userRepository.getOrCreateUser(targetUser.id, targetUser.username);

        const globalReport = await deps.reportDetectionBuilder.createGlobalMessageReportDetection(
          targetUser,
          reporter,
          report
        );

        await processMessageReportForManagedServers(
          deps,
          targetUser,
          reporter,
          report,
          globalReport.id
        );

        recordObservation('chain', {
          output: {
            actual_outcome: 'fan_out_complete',
            global_detection_event_id: globalReport.id,
          },
        });
        return true;
      } catch (error) {
        console.error(`Failed to handle message report for ${targetUser.id}:`, error);
        throw error;
      }
    },
    {
      metadata: {
        guild_hash: report.guildId ? hashIdentifier(report.guildId) : undefined,
        user_hash: hashIdentifier(targetUser.id),
      },
    },
    undefined
  );
}

async function processMessageReportForManagedServers(
  deps: SecurityActionDependencies,
  targetUser: User | APIUser,
  reporter: User | APIUser,
  report: MessageReportContext,
  globalReportId: string
): Promise<void> {
  const handledServerIds = new Set<string>();

  if (report.guildId) {
    const localServer = await deps.serverRepository.findByGuildId(report.guildId);
    if (localServer?.is_active) {
      handledServerIds.add(report.guildId);
      await processMessageReportForManagedServer(
        deps,
        report.guildId,
        targetUser,
        reporter,
        report,
        globalReportId,
        true
      );
    }
  }

  const memberships = await deps.serverMemberRepository.findByUser(targetUser.id);

  for (const membership of memberships) {
    const serverId = membership.server_id;
    if (handledServerIds.has(serverId)) {
      continue;
    }
    handledServerIds.add(serverId);

    const server = await deps.serverRepository.findByGuildId(serverId);
    if (!server?.is_active) {
      continue;
    }

    const isLocalReport = report.guildId === serverId;
    const reportSettings = getUserReportSettings(server.settings);
    const responseMode = isLocalReport ? 'open_case' : reportSettings.externalResponseMode;
    if (responseMode === 'off') {
      continue;
    }
    // notify_only and open_case both use observed alerts now. The distinction is
    // retained for compatibility and future UX polish.

    await processMessageReportForManagedServer(
      deps,
      serverId,
      targetUser,
      reporter,
      report,
      globalReportId,
      isLocalReport
    );
  }
}

async function processMessageReportForManagedServer(
  deps: SecurityActionDependencies,
  serverId: string,
  targetUser: User | APIUser,
  reporter: User | APIUser,
  report: MessageReportContext,
  globalReportId: string,
  isLocalReport: boolean
): Promise<void> {
  return withObservation(
    'report-destination',
    'chain',
    async (): Promise<void> => {
      const member = await fetchManagedReportMember(deps, serverId, targetUser.id);
      if (!member) {
        recordObservation('chain', { output: { actual_outcome: 'member_unavailable' } });
        return;
      }

      const serverDetectionEvent =
        await deps.reportDetectionBuilder.createManagedMessageReportDetection(
          member,
          reporter,
          report,
          globalReportId,
          isLocalReport
        );
      const detectionResult = deps.reportDetectionBuilder.createManagedMessageReportDetectionResult(
        serverDetectionEvent,
        reporter,
        report,
        isLocalReport
      );

      try {
        await upsertReportObservedAlertOrActiveCase(
          deps,
          member,
          detectionResult,
          serverDetectionEvent.id,
          undefined,
          0,
          isLocalReport ? report : undefined
        );
        captureMemberAnalytics(
          deps,
          member,
          'user report submitted',
          {
            report_type: isLocalReport ? 'message_report' : 'external_message_report',
            has_reason: Boolean(report.reason?.trim()),
            has_message_content: Boolean(report.content?.trim()),
          },
          {
            reporterId: reporter.id,
            sourceGuildId: report.guildId === member.guild.id ? report.guildId : undefined,
            detectionEventId: serverDetectionEvent.id,
          }
        );
      } catch (error) {
        recordWorkflowOutcome({
          output: {
            actual_outcome: 'delivery_failed',
            detection_event_id: serverDetectionEvent.id,
          },
          level: 'ERROR',
          statusMessage: 'delivery_failed',
        });
        console.error(`Failed to process message report fan-out for guild ${serverId}:`, error);
      }
    },
    {
      metadata: {
        guild_hash: hashIdentifier(serverId),
        user_hash: hashIdentifier(targetUser.id),
        is_local_report: isLocalReport,
      },
    },
    undefined
  );
}

async function fetchManagedReportMember(
  deps: SecurityActionDependencies,
  guildId: string,
  userId: string
): Promise<GuildMember | null> {
  const guild = await deps.client.guilds.fetch(guildId).catch(() => null);
  return (await guild?.members.fetch(userId).catch(() => null)) ?? null;
}
