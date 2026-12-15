import { PublicShell } from '@/components/workspace/PublicShell';
import styles from './page.module.css';

export default function HomePage() {
  return (
    <PublicShell actions={<a href="/admin">Admin sign in</a>}>
      <main className={`shell ${styles.home}`}>
        <section className={styles.introduction}>
          <p className="muted">Discord moderation</p>
          <h1>Review reports and decide what happens next.</h1>
          <p className="lede">
            Check the evidence and the member’s history in one place. Take action in Drasil or
            follow up in Discord.
          </p>
          <div className="actions">
            <a className="button" href="/admin">
              Open moderation workspace
            </a>
            <a className="button secondary" href="/report">
              Report a user
            </a>
          </div>
        </section>
        <section className={styles.links} aria-label="Drasil resources">
          <div>
            <h2>For moderators</h2>
            <p className="muted">
              Follow a report from the first alert to a decision and see who can act.
            </p>
            <a href="https://github.com/BASIC-BIT/drasil/blob/main/docs/workflow.md">
              How case review works
            </a>
          </div>
          <div>
            <h2>For server owners</h2>
            <p className="muted">
              Choose where reports go, who gets alerts and when to restrict access.
            </p>
            <a href="/admin">Choose a server</a>
          </div>
        </section>
      </main>
    </PublicShell>
  );
}
