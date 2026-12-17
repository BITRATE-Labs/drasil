import { ServerDirectory, directorySignIn } from '@/app/admin/ServerDirectory';
import { SetupChecks } from '@/components/setup/SetupChecks';
import { SettingsSection } from '@/components/setup/SettingsSection';
import styles from '@/components/setup/Settings.module.css';
import { practiceAvailable } from '@/lib/practiceAvailable';
import { fetchGuildBots, type DiscordUser } from '@/lib/discordApi';
import { LegacyWorkspacePage } from '@/components/workspace/LegacyWorkspacePage';
import { redirect } from 'next/navigation';
import { saveGuildSetup } from './actions';
import { InstallInvitePanel } from '@/components/InstallInvitePanel';
import { getCurrentAdminSession, getCurrentDiscordToken, type AdminSession } from '@/lib/session';
import {
  createSetupDashboardService,
  labelCurrentAdmin,
  type SetupDashboardContext,
} from '@/lib/setupDashboardService';
import { ChannelSettings } from './ChannelSettings';
import { DetectionSettings } from './DetectionSettings';
import { MemberAccessSettings } from './MemberAccessSettings';
import { CaseReviewSettings } from './CaseReviewSettings';
import { VerificationSettings } from './VerificationSettings';
import { MessageCleanupSettings } from './MessageCleanupSettings';

type PageProps = {
  readonly params: Promise<{ readonly guildId: string }>;
};

export default async function GuildSetupPage({ params }: PageProps) {
  const { guildId } = await params;
  const destination = `/admin/guild/${encodeURIComponent(guildId)}/setup`;
  const [session, token] = await Promise.all([getCurrentAdminSession(), getCurrentDiscordToken()]);
  if (!session || !token) {
    redirect(directorySignIn(destination));
  }

  const service = createSetupDashboardService();
  return (
    <ServerDirectory
      returnTo={destination}
      load={() => service.getPageDashboard(guildId, session, token)}
    >
      {(data) => <GuildSettings session={session} data={data} />}
    </ServerDirectory>
  );
}

async function GuildSettings({
  session,
  data,
}: {
  readonly session: AdminSession;
  readonly data: SetupDashboardContext;
}) {
  const { dashboard, adminChannelWarnings } = data;
  const guildId = dashboard.guildId;
  const server = dashboard.server;
  const installed = dashboard.checklist.some(
    (check) => check.key === 'bot-installed' && check.status === 'ok'
  );
  let welcomeBots: DiscordUser[] = [];
  let welcomeBotsUnavailable = false;
  try {
    welcomeBots = await fetchGuildBots(guildId, [], server?.settings.welcome_cleanup_bot_id);
  } catch {
    welcomeBotsUnavailable = true;
  }
  const saveAction = saveGuildSetup.bind(null, guildId);
  return (
    <LegacyWorkspacePage
      guildId={guildId}
      guildName={dashboard.guildName}
      guildIcon={data.guildIcon}
      sessionUsername={session.username}
      sessionAvatarUrl={session.avatarUrl}
      currentPage="setup"
    >
      <form action={saveAction} className={styles.settings}>
        <header className={styles.heading}>
          <h1>
            Settings <span>{dashboard.guildName}</span>
          </h1>
          <button className="button" type="submit">
            Save setup
          </button>
        </header>
        <SetupChecks
          checklist={dashboard.checklist}
          adminChannelWarnings={labelCurrentAdmin(adminChannelWarnings, session)}
          checkedAt={dashboard.checkedAt}
          ready={dashboard.readiness === 'ready'}
        />
        <div className={styles.shortcuts}>
          <a href={`/admin/guild/${encodeURIComponent(guildId)}/rules`}>Rules for future cases</a>
          {practiceAvailable() && <a href="/practice">Try the moderation demo</a>}
        </div>
        {!installed && <InstallInvitePanel guildId={guildId} />}
        <ChannelSettings data={data} />
        <DetectionSettings server={server} />
        <MemberAccessSettings data={data} />
        <CaseReviewSettings server={server} roles={data.roles} guildId={guildId} />
        <VerificationSettings server={server} />
        <MessageCleanupSettings
          data={data}
          welcomeBots={welcomeBots}
          welcomeBotsUnavailable={welcomeBotsUnavailable}
        />
        {installed && (
          <SettingsSection title="Installation" description="Discord invite and bot permissions">
            <InstallInvitePanel guildId={guildId} />
          </SettingsSection>
        )}
      </form>
    </LegacyWorkspacePage>
  );
}
