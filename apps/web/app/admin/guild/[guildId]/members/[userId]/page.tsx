import { randomUUID } from 'node:crypto';
import { notFound } from 'next/navigation';
import { MemberProfileView } from '@/components/members/MemberProfileView';
import { PersonContents } from '@/components/members/Person';
import { WorkspaceShell } from '@/components/workspace/WorkspaceShell';
import { WorkspaceAccessFailure } from '@/components/workspace/WorkspaceReadFailure';
import { loadWorkspaceRoute } from '@/lib/workspaceRouteData';
import { memberPath } from '@/lib/memberCard';
import { loadDiscordPerson } from '@/lib/memberDirectory';
import {
  queueDetectionAccountingAction,
  queueMemberManualFlagAction,
  queueMemberOpenCaseAction,
  queueObservedDetectionUndoAction,
} from './actions';

type PageProps = {
  readonly params: Promise<{ readonly guildId: string; readonly userId: string }>;
};

export default async function MemberProfilePage({ params }: PageProps) {
  const { guildId, userId } = await params;
  const access = await loadWorkspaceRoute(guildId, memberPath(guildId, userId));
  if (access.kind !== 'ready') return <WorkspaceAccessFailure code={access.kind} />;
  const { session, guild } = access;
  const person = await loadDiscordPerson(guildId, userId);
  if (person.kind === 'not_found') notFound();
  if (person.kind !== 'ready') return <WorkspaceAccessFailure code="unavailable" />;
  if (!person.history)
    return (
      <WorkspaceShell
        guildId={guildId}
        guildName={guild.name}
        currentPage="history"
        guildIcon={guild.icon}
        sessionUsername={session.username}
        sessionAvatarUrl={session.avatarUrl}
      >
        <PersonContents person={person.card} />
      </WorkspaceShell>
    );
  const profile = {
    ...person.history,
    identity: person.card.identity,
  };

  return (
    <MemberProfileView
      guildId={guildId}
      guildName={guild.name}
      manualFlagRequestId={randomUUID()}
      openCaseRequestId={randomUUID()}
      profile={profile}
      currentPresence={person.card.presenceState}
      bannerUrl={person.card.bannerUrl}
      queueDetectionAccountingAction={queueDetectionAccountingAction}
      queueMemberManualFlagAction={queueMemberManualFlagAction}
      queueMemberOpenCaseAction={queueMemberOpenCaseAction}
      queueObservedDetectionUndoAction={queueObservedDetectionUndoAction}
      guildIcon={guild.icon}
      sessionUsername={session.username}
      sessionAvatarUrl={session.avatarUrl}
    />
  );
}
