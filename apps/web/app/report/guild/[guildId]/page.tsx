import { ServerIcon } from '@/components/workspace/ServerIcon';
import Link from 'next/link';
import styles from './ReportForm.module.css';
import { redirect } from 'next/navigation';
import {
  closeOpenReportIntakeFromWeb,
  startGuidedReportIntakeFromWeb,
  submitUserReportFromWeb,
} from './actions';
import { AccountControl } from '@/components/AccountControl';
import { PublicShell } from '@/components/workspace/PublicShell';
import { fetchDiscordGuilds } from '@/lib/discordApi';
import {
  createReportIntakePortalDataAdapter,
  type ReporterOpenReportIntake,
} from '@/lib/reportIntakePortalDataAdapter';
import { getCurrentAdminSession, getCurrentDiscordToken } from '@/lib/session';
import { createSetupDataAdapter } from '@/lib/setupDataAdapter';

type PageProps = {
  readonly params: Promise<{ readonly guildId: string }>;
  readonly searchParams: Promise<{
    readonly closed?: string;
    readonly guided?: string;
    readonly queued?: string;
    readonly target?: string;
  }>;
};

const USER_REPORT_REASON_MAX_LENGTH = 900;

function ReportReceipts({ query }: { query: Awaited<PageProps['searchParams']> }) {
  const queuedTarget = query.queued === '1' ? query.target : null;
  const guidedQueued = query.guided === 'queued';
  const closeQueued = query.closed === 'queued';
  return (
    <>
      {' '}
      {queuedTarget && (
        <section className={styles.receipt} role="status">
          <h2>Report queued</h2>
          <p>
            Drasil will check that the account still belongs to this server before sending the
            report to moderators.
          </p>
          <details>
            <summary>Reported account</summary>Discord user ID <code>{queuedTarget}</code>
          </details>
        </section>
      )}
      {guidedQueued && (
        <section className={styles.receipt} role="status">
          <h2>Private report thread requested</h2>
          <p>Drasil will open a private thread in Discord or use your existing one.</p>
        </section>
      )}
      {closeQueued && (
        <section className={styles.receipt} role="status">
          <h2>Close request queued</h2>
          <p>Drasil will process your request in Discord.</p>
        </section>
      )}
    </>
  );
}
function OpenReport({
  openIntake,
  closeIntakeAction,
}: {
  openIntake: ReporterOpenReportIntake;
  closeIntakeAction: (formData: FormData) => Promise<void>;
}) {
  return (
    <form action={closeIntakeAction} className="panel stack">
      <div className="section-heading compact-heading">
        <h2>Your open report</h2>
        <p className="muted">Continue in Discord or close this report to start over.</p>
      </div>
      <input name="reportIntakeId" type="hidden" value={openIntake.id} />
      <div className="actions">
        {openIntake.threadUrl ? (
          <Link className="button secondary" href={openIntake.threadUrl}>
            Open Discord thread
          </Link>
        ) : null}
        <span className="muted">
          {openIntake.statusLabel ?? openIntake.status.split('_').join(' ')}
        </span>
        {openIntake.identityReview ? (
          <>
            <p>Your evidence is saved for moderator review. You don't need to do anything else.</p>
            <p>
              {openIntake.identityReview.delivery === 'delivered'
                ? 'Moderators have been notified.'
                : openIntake.identityReview.delivery === 'pending'
                  ? 'Moderator notification pending.'
                  : 'Notification delivery is unknown.'}
            </p>
          </>
        ) : null}
      </div>
      <div className="actions">
        <label>
          <input name="confirmCloseIntake" required type="checkbox" /> Close my current report
        </label>
      </div>
      <div className="actions">
        <button className="button secondary" type="submit">
          Request closure
        </button>
      </div>
    </form>
  );
}

function ReportHeading({
  guild,
  reportDestinationAvailable,
}: {
  guild: Awaited<ReturnType<typeof fetchDiscordGuilds>>[number] | undefined;
  reportDestinationAvailable: boolean;
}) {
  return (
    <header>
      {guild && <ServerIcon guild={guild} size="row" />}
      <div>
        <h1>{guild?.name ?? 'Server report'}</h1>
        {reportDestinationAvailable && <p>Report a member to this server’s moderators.</p>}
      </div>
    </header>
  );
}

export default async function GuildReportPage({ params, searchParams }: PageProps) {
  const [{ guildId }, query, session, token] = await Promise.all([
    params,
    searchParams,
    getCurrentAdminSession(),
    getCurrentDiscordToken(),
  ]);
  if (!session || !token) {
    redirect(`/api/auth/discord?returnTo=/report/guild/${guildId}`);
  }

  const [guilds, server] = await Promise.all([
    fetchDiscordGuilds(token.accessToken),
    createSetupDataAdapter().getServer(guildId),
  ]);
  const guild = guilds.find((item) => item.id === guildId);
  const submitAction = submitUserReportFromWeb.bind(null, guildId);
  const guidedIntakeAction = startGuidedReportIntakeFromWeb.bind(null, guildId);
  const closeIntakeAction = closeOpenReportIntakeFromWeb.bind(null, guildId);
  const reportDestinationAvailable = Boolean(guild && server?.is_active);
  const openIntake = reportDestinationAvailable
    ? await createReportIntakePortalDataAdapter().getOpenIntakeForReporter({
        guildId,
        reporterId: session.userId,
      })
    : null;
  const reasonRequired = server?.settings.user_report_reason_required === true;
  const guidedIntakeChannelId = server?.settings.report_instructions_channel_id ?? null;

  return (
    <PublicShell
      brandHref="/report"
      actions={
        <>
          <Link className="button secondary" href="/report">
            Change server
          </Link>
          <AccountControl username={session.username} avatarUrl={session.avatarUrl} />
        </>
      }
    >
      <main className={`shell ${styles.report}`}>
        <ReportHeading guild={guild} reportDestinationAvailable={reportDestinationAvailable} />

        <ReportReceipts query={query} />

        {reportDestinationAvailable ? (
          <>
            {openIntake ? (
              <OpenReport openIntake={openIntake} closeIntakeAction={closeIntakeAction} />
            ) : null}

            <form action={guidedIntakeAction} className="panel stack">
              <div className="section-heading compact-heading">
                <h2>Share evidence in Discord</h2>
                <p className="muted">
                  {guidedIntakeChannelId
                    ? 'Add message links or screenshots in a private thread. Drasil will help identify the member before you submit.'
                    : 'This server hasn’t set up private report threads. You can still report a member by ID below.'}
                </p>
              </div>
              <div className="actions">
                <button
                  className="button secondary"
                  disabled={!guidedIntakeChannelId}
                  type="submit"
                >
                  Start guided report
                </button>
              </div>
            </form>

            <form action={submitAction} className="panel stack">
              <div className="section-heading compact-heading">
                <h2>Report by Discord ID</h2>
                <p className="muted">
                  If you know the member’s ID, send a report here. Drasil checks that the account is
                  still in the server.
                </p>
              </div>
              <div className="form-grid">
                <div className="field">
                  <label htmlFor="targetUserId">Discord user ID</label>
                  <input
                    autoComplete="off"
                    id="targetUserId"
                    inputMode="numeric"
                    name="targetUserId"
                    pattern="[0-9]{15,22}"
                    placeholder="Paste the member’s ID"
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="reason">Report reason{reasonRequired ? '' : ' (optional)'}</label>
                  <textarea
                    id="reason"
                    maxLength={USER_REPORT_REASON_MAX_LENGTH}
                    name="reason"
                    placeholder="What happened?"
                    required={reasonRequired}
                    rows={5}
                  />
                </div>
              </div>
              <div className="actions">
                <label>
                  <input name="confirmReport" required type="checkbox" /> Submit this report for
                  moderator review
                </label>
              </div>
              <div className="actions">
                <button className="button" type="submit">
                  Submit report
                </button>
              </div>
            </form>
          </>
        ) : (
          <section className="panel stack">
            <h2>Reports unavailable</h2>
            <p className="muted">
              Your Discord account must belong to a server with Drasil enabled.
            </p>
            <div className="actions">
              <Link className="button secondary" href="/report">
                Choose another server
              </Link>
            </div>
          </section>
        )}
      </main>
    </PublicShell>
  );
}
