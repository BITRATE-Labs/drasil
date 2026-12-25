import { WorkspaceAccessFailure } from '@/components/workspace/WorkspaceReadFailure';
import { createActiveCaseDataAdapter } from '@/lib/activeCaseDataAdapter';
import { ModerationInboxRoute } from '@/components/workspace/ModerationWorkspaceRoute';
import { WorkspaceShell } from '@/components/workspace/WorkspaceShell';
import { parseInboxLocation, unifiedReviewHref } from '@/lib/inboxLocation';
import { createModerationInboxDataAdapter } from '@/lib/moderationInboxDataAdapter';
import { loadStaffReviews } from '@/lib/staffReviewInbox';
import { loadWorkspaceRoute } from '@/lib/workspaceRouteData';

export default async function ModerationInboxPage({
  params,
  searchParams,
}: {
  readonly params: Promise<{ readonly guildId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { guildId } = await params;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams))
    if (typeof value === 'string') query.set(key, value);
  const location = parseInboxLocation(query);
  const selected = location.selectedItemId;
  const path = `/admin/guild/${encodeURIComponent(guildId)}/inbox`;
  const reviewId =
    selected && /^(?:case|report|queue|detection):[\da-f-]{36}$/i.test(selected) ? selected : null;
  const resume =
    location.from === 'unified' ? unifiedReviewHref(guildId, reviewId, location.start) : path;
  const access = await loadWorkspaceRoute(guildId, resume);
  if (access.kind !== 'ready') return <WorkspaceAccessFailure code={access.kind} />;
  const { guild, session } = access;
  const [items, parkedCases, staffReviews] = await Promise.all([
    createModerationInboxDataAdapter().listInboxItems(guildId),
    createActiveCaseDataAdapter().listParkedCases(guildId),
    loadStaffReviews(guildId),
  ]);
  return (
    <WorkspaceShell
      guildId={guildId}
      guildName={guild.name}
      guildIcon={guild.icon}
      sessionUsername={session.username}
      sessionAvatarUrl={session.avatarUrl}
      currentPage="inbox"
    >
      <ModerationInboxRoute
        guildId={guildId}
        guildName={guild.name}
        items={items}
        parkedCases={parkedCases}
        staffReviews={staffReviews}
        initialLocation={location}
      />
    </WorkspaceShell>
  );
}
