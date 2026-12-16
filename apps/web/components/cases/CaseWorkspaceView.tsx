'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { CaseWorkspaceData } from '@/lib/moderationWorkspaceTypes';
import { memberHeading, formatPresenceState } from '@/lib/casePresentation';
import { caseReadingOrder } from '@/lib/evidenceSources';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { DiscordAvatar } from '@/components/DiscordAvatar';
import { PersonLink, DiscordText } from '@/components/members/Person';
import { MemberId } from '@/components/members/MemberId';
import { Timestamp } from '@/components/workspace/Timestamp';
import { CaseEvidenceReader } from './CaseEvidenceReader';
import type { CaseEvidenceReaderProps } from './CaseEvidenceReader';
import { EvidenceSourceStatus } from './EvidenceContent';
import { CaseOpening } from './CaseOpening';
import { CaseChecks } from './CaseChecks';
import { CaseHistory } from './CaseHistory';
import { pendingTrapReview } from '@/lib/caseActionEffects';
import { recordLabel } from './caseRecordLabel';
import { explicitInboxReturnHref } from '@/lib/inboxLocation';
import styles from './CaseWorkspaceView.module.css';

export interface CaseWorkspaceViewProps {
  readonly embedded?: boolean;
  readonly data: CaseWorkspaceData;
  readonly actionArea: ReactNode;
  readonly tools: ReactNode;
  readonly conversation: ReactNode;
  readonly returnHref: string;
  readonly onOpenConversation?: CaseEvidenceReaderProps['onOpenConversation'];
}

const ruleGuidance = {
  trap: 'Review the security check and any reports before lifting the restriction.',
  advertising: 'Check the original offer, any invitation and earlier pitches.',
  report: 'Review the report and any reply before deciding access.',
};

export function CaseWorkspaceView({
  embedded,
  data,
  actionArea,
  tools,
  conversation,
  returnHref,
  onOpenConversation,
}: CaseWorkspaceViewProps) {
  const { detail, report, membership } = data;
  const review = pendingTrapReview(data);
  const heading = memberHeading(detail.userIdentity.displayLabel, detail.userId);
  const presence = formatPresenceState(detail.presenceState);
  const status = recordLabel(detail.status);
  const reading = caseReadingOrder(detail, report);
  const { statement } = reading;
  const guidance =
    detail.status === 'pending' && data.protocolSource ? ruleGuidance[data.protocolSource] : null;
  const guildPath = `/admin/guild/${encodeURIComponent(detail.guildId)}`;
  const returnTo = embedded
    ? returnHref
    : `${guildPath}/cases/${encodeURIComponent(detail.id)}?${new URLSearchParams({ returnTo: returnHref })}`;
  const ruleHref = `${guildPath}/rules?${new URLSearchParams({ caseId: detail.id, returnTo })}`;
  const id = useId();
  const identity = useRef<HTMLHeadingElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLElement>(null);
  const [identityOutside, setIdentityOutside] = useState(false);
  const [returnSource, setReturnSource] = useState<string | null>(null);
  const thread = detail.surfaces.find((surface) => surface.kind === 'verification_thread');
  useEffect(() => {
    const element = identity.current;
    if (!element) return;
    // Source/context jumps can cross the headline before observer delivery. Read
    // current geometry on scroll so the sticky actions always retain their target.
    const update = (): void => setIdentityOutside(element.getBoundingClientRect().bottom <= 0);
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [detail.id]);
  useEffect(() => {
    const element = bar.current;
    if (!element) return;
    const update = (): void => {
      const height =
        getComputedStyle(element).position === 'sticky'
          ? element.getBoundingClientRect().height
          : 0;
      root.current?.style.setProperty('--case-command-offset', `${height + 16}px`);
      const focused = document.activeElement;
      if (
        height &&
        focused instanceof HTMLElement &&
        focused.tabIndex === -1 &&
        root.current?.contains(focused) &&
        focused.getBoundingClientRect().top < height
      ) {
        focused.scrollIntoView({ block: 'start' });
      }
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => observer.disconnect();
  }, []);
  const checks = detail.detectionHistory.filter((item) => item.detectionType !== 'user_report');
  return (
    <article ref={root} className={styles.main}>
      {!embedded && (
        <div className={styles.location}>
          <a href={explicitInboxReturnHref(detail.guildId, returnHref)}>
            <WorkspaceIcon name="back" size={16} /> Back to inbox
          </a>
        </div>
      )}
      <header className={styles.header}>
        <div className={styles.person}>
          <DiscordAvatar
            className={styles.portrait}
            guildId={detail.guildId}
            userId={detail.userId}
            url={detail.userIdentity.avatarUrl}
            fallback={
              heading === detail.userIdentity.displayLabel
                ? (Array.from(heading.trim())[0]?.toUpperCase() ?? '?')
                : '?'
            }
          />
          <div className={styles.name}>
            <div className={styles.identity}>
              <h1 ref={identity}>
                <PersonLink guildId={detail.guildId} userId={detail.userId} label={heading} />
              </h1>
              <p>
                Opened <Timestamp value={detail.createdAt} />
              </p>
            </div>
            <MemberId key={detail.userId} userId={detail.userId} />
          </div>
        </div>
        <div className={styles.member}>
          {presence.toLowerCase() !== status.toLowerCase() && <span>{presence}</span>}
          <span className={styles.status}>{status}</span>
          <a href={`/admin/guild/${detail.guildId}/members/${detail.userId}`}>
            <WorkspaceIcon name="person" size={15} /> Member history
          </a>
          {thread ? (
            <a href={thread.url} target="_blank" rel="noreferrer">
              <WorkspaceIcon name="open" size={14} /> Case thread
              <span className={styles.srOnly}> in a new tab</span>
            </a>
          ) : null}
        </div>
        {statement && (
          <div className={styles.statement}>
            <strong>Reporter statement</strong>
            <EvidenceSourceStatus source={statement.reportCopy?.source} />
            <blockquote dir="auto">
              <DiscordText text={statement.text} guildId={detail.guildId} />
            </blockquote>
            <div>
              {statement.reportCopy && (
                <Timestamp
                  compact
                  prefix={
                    statement.caseCopy ? 'Saved with case and report' : 'Submitted with report'
                  }
                  value={statement.reportCopy.createdAt}
                />
              )}
              {statement.caseCopy && !statement.reportCopy && (
                <Timestamp compact prefix="Saved with case" value={statement.caseCopy.createdAt} />
              )}
            </div>
          </div>
        )}
        {review ? (
          <div className={styles.review}>
            <strong>Security check passed</strong>
            <p>{review.summary}</p>
          </div>
        ) : guidance && !(statement && data.protocolSource === 'report') ? (
          <p className={styles.review}>{guidance}</p>
        ) : null}
        {detail.caseKind === 'compromised_account' ? (
          <p className={styles.containment}>
            Compromised account · {recordLabel(detail.containmentStatus ?? 'not_applicable')}
            {detail.attentionState === 'parked' ? ' · Parked for recovery' : ''}
          </p>
        ) : null}
      </header>
      <div ref={bar} className={styles.actionBar}>
        {identityOutside ? (
          <p className={styles.actionIdentity} aria-label="Member for these actions">
            <strong>
              <bdi>{heading}</bdi>
            </strong>
            {heading !== detail.userId && (
              <span className={styles.srOnly}>Member ID {detail.userId}</span>
            )}
          </p>
        ) : null}
        {actionArea}
      </div>

      {detail.stale ? (
        <p className={styles.stale}>
          Last queue update <Timestamp value={detail.updatedAt} />. Queue information may be out of
          date.
        </p>
      ) : null}
      <div className={styles.columns}>
        <div className={styles.document}>
          <CaseEvidenceReader
            detail={reading.detail}
            report={reading.report}
            hasStatement={Boolean(statement)}
            onOpenConversation={onOpenConversation}
            onContextJump={setReturnSource}
            regions={[
              ...(data.opening
                ? [
                    {
                      id: id + '-opening',
                      label: 'Case opened',
                      content: <CaseOpening data={data} />,
                    },
                  ]
                : []),
              ...(conversation
                ? [{ id: `${id}-conversation`, label: 'Conversation', content: conversation }]
                : []),
              ...(tools
                ? [{ id: `${id}-tools`, label: 'Case tools', content: tools, afterSources: true }]
                : []),
            ]}
            contextLinks={[
              ...(checks.length
                ? [{ id: `${id}-checks`, label: 'Checks', count: checks.length }]
                : []),
              { id: `${id}-history`, label: 'History', count: detail.moderationOutcomes.length },
            ]}
          />
        </div>
        <aside className={styles.rail} aria-label="Case context">
          {returnSource ? (
            <a className={styles.backToSource} href={`#${returnSource}`}>
              Back to source
            </a>
          ) : null}
          {thread && (
            <nav className={styles.future} aria-label="Future cases">
              <a href={ruleHref}>
                <WorkspaceIcon name="rules" size={16} />
                Rules for future cases
              </a>
            </nav>
          )}
          {membership ? (
            <section className={styles.membership} aria-label="Member context">
              <h2>Member context</h2>
              {membership.joinDate && (
                <p>
                  Joined <Timestamp value={membership.joinDate} />
                </p>
              )}
              <p>
                {membership.caseRoleActive === null
                  ? 'Case role state unknown'
                  : membership.caseRoleActive
                    ? 'Case role active'
                    : 'Case role absent'}
              </p>
            </section>
          ) : null}
          <CaseChecks detail={detail} opening={data.opening} headingId={`${id}-checks`} />
          <CaseHistory detail={detail} actorUserId={data.actorUserId} headingId={`${id}-history`} />
          {detail.notes !== null ? (
            <details className={styles.record}>
              <summary>Case notes</summary>
              <p>
                <DiscordText guildId={detail.guildId} text={detail.notes} />
              </p>
            </details>
          ) : null}
          <details className={styles.record}>
            <summary>Record details</summary>
            <dl>
              <dt>Case ID</dt>
              <dd>{detail.id}</dd>
              <dt>Last queue update</dt>
              <dd>
                <Timestamp value={detail.updatedAt} />
              </dd>
              <dt>Workspace loaded</dt>
              <dd>
                <Timestamp value={data.loadedAt} />
              </dd>
            </dl>
          </details>
        </aside>
      </div>
    </article>
  );
}
