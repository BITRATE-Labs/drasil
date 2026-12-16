import { ServerDirectory, directorySignIn } from '@/app/admin/ServerDirectory';
import { redirect } from 'next/navigation';
import { OperationsView } from '@/components/operations/OperationsView';
import { createModerationActionRequestDataAdapter } from '@/lib/moderationActionRequestDataAdapter';
import { createOperationsIntegrityDataAdapter } from '@/lib/operationsIntegrityDataAdapter';
import { type AdminSession, getCurrentAdminSession, getCurrentDiscordToken } from '@/lib/session';
import {
  createSetupDashboardService,
  type SetupDashboardContext,
} from '@/lib/setupDashboardService';
import { queueModerationQueueOperationAction } from './actions';

type PageProps = {
  readonly params: Promise<{ readonly guildId: string }>;
  readonly searchParams: Promise<{ readonly request?: string | string[] }>;
};

export default async function OperationsPage({ params, searchParams }: PageProps) {
  const { guildId } = await params;
  const [session, token] = await Promise.all([getCurrentAdminSession(), getCurrentDiscordToken()]);
  const destination = `/admin/guild/${encodeURIComponent(guildId)}/operations`;
  if (!session || !token) redirect(directorySignIn(destination));
  return (
    <ServerDirectory
      returnTo={destination}
      load={() => createSetupDashboardService().getPageDashboard(guildId, session, token)}
    >
      {(data) => <OperationsContent session={session} data={data} searchParams={searchParams} />}
    </ServerDirectory>
  );
}

async function OperationsContent({
  session,
  data,
  searchParams,
}: {
  readonly session: AdminSession;
  readonly data: SetupDashboardContext;
  readonly searchParams: PageProps['searchParams'];
}) {
  const { channels, dashboard, roles, guildIcon } = data;
  const guildId = dashboard.guildId;
  const queueChannelId = dashboard.server?.settings.moderation_queue_channel_id ?? null;
  const queueChannel = channels.find((channel) => channel.id === queueChannelId);
  const queueChannelLabel = queueChannel ? `#${queueChannel.name}` : queueChannelId;
  const [integritySnapshot, recentRequests] = await Promise.all([
    createOperationsIntegrityDataAdapter().getSnapshot(guildId),
    createModerationActionRequestDataAdapter().listRecentRequests(guildId, 25),
  ]);
  const requestId = (await searchParams).request;
  const inspected =
    typeof requestId === 'string' && !recentRequests.some((request) => request.id === requestId)
      ? await createModerationActionRequestDataAdapter().getRequest(guildId, requestId)
      : null;

  return (
    <OperationsView
      guildId={guildId}
      guildName={dashboard.guildName}
      guildIcon={guildIcon}
      integritySnapshot={integritySnapshot}
      queueChannelLabel={queueChannelLabel}
      queueModerationQueueOperation={queueModerationQueueOperationAction}
      recentRequests={inspected ? [inspected, ...recentRequests] : recentRequests}
      roles={roles}
      roleIntakeDefaultRoleId={dashboard.server?.settings.manual_intake_role_id ?? null}
      sessionUsername={session.username}
      sessionAvatarUrl={session.avatarUrl}
    />
  );
}
