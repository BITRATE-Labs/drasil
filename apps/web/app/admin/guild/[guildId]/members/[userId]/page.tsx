import { randomUUID } from 'node:crypto';
import { DirectoryResult, directorySignIn } from '@/app/admin/ServerDirectory';
import { notFound, redirect } from 'next/navigation';
import { MemberProfileView } from '@/components/members/MemberProfileView';
import { PersonContents } from '@/components/members/Person';
import { WorkspaceShell } from '@/components/workspace/WorkspaceShell';
import { WorkspaceAccessFailure } from '@/components/workspace/WorkspaceReadFailure';
import { getCurrentAdminSession, getCurrentDiscordToken } from '@/lib/session';
import { createSetupDashboardService } from '@/lib/setupDashboardService';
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
  const path = memberPath(guildId, userId);
  const [session, token] = await Promise.all([getCurrentAdminSession(), getCurrentDiscordToken()]);
  if (!session || !token) redirect(directorySignIn(path));
  return (
    <DirectoryResult
      returnTo={path}
      load={() => createSetupDashboardService().getPageGuild(guildId, session, token)}
    >
      {async (guild) => {
        const person = await loadDiscordPerson(
          guildId,
          userId,
          guild.botAccessMissing ? 'history' : 'live'
        );
        if (person.kind === 'not_found') notFound();
        if (person.kind !== 'ready') return <WorkspaceAccessFailure code="unavailable" />;
        const workspace = {
          guildId,
          guildName: guild.name,
          guildIcon: guild.icon,
          sessionUsername: session.username,
          sessionAvatarUrl: session.avatarUrl,
        };
        if (!person.history)
          return (
            <WorkspaceShell {...workspace} currentPage="history">
              <PersonContents person={person.card} />
            </WorkspaceShell>
          );
        const actions = guild.botAccessMissing
          ? {}
          : {
              manualFlagRequestId: randomUUID(),
              openCaseRequestId: randomUUID(),
              queueDetectionAccountingAction,
              queueMemberManualFlagAction,
              queueMemberOpenCaseAction,
              queueObservedDetectionUndoAction,
            };
        return (
          <MemberProfileView
            {...workspace}
            {...actions}
            profile={{ ...person.history, identity: person.card.identity }}
            currentPresence={person.card.presenceState}
            bannerUrl={person.card.bannerUrl}
          />
        );
      }}
    </DirectoryResult>
  );
}
