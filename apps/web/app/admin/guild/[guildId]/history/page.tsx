import { ServerDirectory, directorySignIn } from '@/app/admin/ServerDirectory';
import { redirect } from 'next/navigation';
import { CaseHistoryView } from '@/components/cases/CaseHistoryView';
import { createActiveCaseDataAdapter } from '@/lib/activeCaseDataAdapter';
import { getCurrentAdminSession, getCurrentDiscordToken } from '@/lib/session';
import { createSetupDashboardService } from '@/lib/setupDashboardService';

type PageProps = {
  readonly params: Promise<{ readonly guildId: string }>;
};

export default async function CaseHistoryPage({ params }: PageProps) {
  const { guildId } = await params;
  const destination = `/admin/guild/${encodeURIComponent(guildId)}/history`;
  const [session, token] = await Promise.all([getCurrentAdminSession(), getCurrentDiscordToken()]);
  if (!session || !token) {
    redirect(directorySignIn(destination));
  }

  const setupService = createSetupDashboardService();
  return (
    <ServerDirectory
      returnTo={destination}
      load={() => setupService.getPageGuild(guildId, session, token)}
    >
      {async (guild) => {
        const activeCaseDataAdapter = createActiveCaseDataAdapter();
        const [cases, totalResolvedCaseCount] = await Promise.all([
          activeCaseDataAdapter.listResolvedCases(guildId),
          activeCaseDataAdapter.countResolvedCases(guildId),
        ]);

        return (
          <CaseHistoryView
            cases={cases}
            guildId={guildId}
            guildName={guild.name}
            guildIcon={guild.icon}
            sessionUsername={session.username}
            sessionAvatarUrl={session.avatarUrl}
            totalResolvedCaseCount={totalResolvedCaseCount}
          />
        );
      }}
    </ServerDirectory>
  );
}
