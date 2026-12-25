'use client';

import { useEffect, useState } from 'react';
import { ServerIcon } from '@/components/workspace/ServerIcon';
import type { ServerIdentity } from '@/components/workspace/serverDirectory';
import { Timestamp, TimestampClock, useTimestampNow } from '@/components/workspace/Timestamp';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { unifiedInboxHref, unifiedReviewHref } from '@/lib/inboxLocation';
import type { ReviewRow } from '@/lib/unifiedInbox';
import styles from './inbox.module.css';

interface StaffReviewCount {
  readonly guild: ServerIdentity;
  readonly count: number;
}

interface ReviewQueueProps {
  readonly servers: readonly ServerIdentity[];
  readonly unavailable: number;
  readonly start: number;
  readonly nextStart?: number;
  readonly actionable: readonly ReviewRow[];
  readonly waiting: readonly ReviewRow[];
  readonly staffReviews: readonly StaffReviewCount[];
}

function Item({ row }: { readonly row: ReviewRow }) {
  return (
    <li>
      <a className={styles.row} href={row.href}>
        <span className={styles.subject}>
          <strong>
            <bdi>{row.subject}</bdi>
          </strong>
          <span>{row.kind}</span>
        </span>
        <span className={styles.server}>
          <ServerIcon guild={row.guild} size="current" />
          <bdi>{row.guild.name}</bdi>
        </span>
        <span className={styles.reason} data-urgent={row.urgent}>
          {row.urgent && <WorkspaceIcon name="warn" size={16} />}
          {row.reason}
        </span>
        <span className={styles.time}>
          <Timestamp value={row.timestamp} compact />
        </span>
        <WorkspaceIcon name="chevron" size={16} />
      </a>
    </li>
  );
}

function DueNotice({ deadline, href }: { readonly deadline: string; readonly href: string }) {
  const now = useTimestampNow();
  if (now === null || now < Date.parse(deadline)) return null;
  return (
    <p className={styles.notice} role="status">
      A waiting review is due. <a href={href}>Refresh inbox</a>
    </p>
  );
}

function ServerGroups({
  servers,
  unavailable,
  start,
  nextStart,
  href,
  paged,
}: Pick<ReviewQueueProps, 'servers' | 'unavailable' | 'start' | 'nextStart'> & {
  href: string;
  paged: boolean;
}) {
  return (
    <>
      {' '}
      {unavailable > 0 && (
        <p role="alert" className={styles.notice}>
          {unavailable} {unavailable === 1 ? 'server is' : 'servers are'} unavailable.{' '}
          {nextStart !== undefined
            ? 'Moving to the next group skips unavailable servers. '
            : servers.length > 0 && 'Only checked servers are shown. '}
          <a href={href}>{paged ? 'Retry this group' : 'Try again'}</a>
        </p>
      )}
      {paged && (
        <nav className={styles.pages} aria-label="Server groups">
          <span>Reviews are ranked within this group of servers.</span>
          {start > 0 && <a href="/admin/inbox">First servers</a>}
          {nextStart !== undefined && <a href={unifiedInboxHref(nextStart)}>Next servers</a>}
        </nav>
      )}
    </>
  );
}
function ReviewRows({ rows, showWaiting }: { rows: readonly ReviewRow[]; showWaiting: boolean }) {
  return rows.length ? (
    <>
      <div aria-hidden="true" className={styles.columns}>
        <span>Member</span>
        <span>Server</span>
        <span>Reason</span>
        <span>{showWaiting ? 'Review due' : 'Updated'}</span>
      </div>
      <ol className={styles.rows} aria-label={showWaiting ? 'Waiting' : 'Needs review'}>
        {rows.map((row) => (
          <Item key={row.href} row={row} />
        ))}
      </ol>
    </>
  ) : (
    <p role="status" className={styles.notice}>
      {showWaiting ? 'No waiting cases.' : 'Nothing needs review on the selected servers.'}
    </p>
  );
}

function StaffReviewLinks({
  reviews,
  start,
}: {
  readonly reviews: readonly StaffReviewCount[];
  readonly start: number;
}) {
  if (!reviews.length) return null;
  return (
    <ul className={styles.staffReviews} aria-label="Staff review">
      {reviews.map(({ guild, count }) => (
        <li key={guild.id}>
          <a href={unifiedReviewHref(guild.id, null, start)}>
            <bdi>{guild.name}</bdi>: {count} closed {count === 1 ? 'case' : 'cases'} for staff
            review
          </a>
        </li>
      ))}
    </ul>
  );
}

export function ReviewQueue({
  servers,
  actionable,
  waiting,
  staffReviews,
  unavailable,
  start,
  nextStart,
}: ReviewQueueProps) {
  const href = unifiedInboxHref(start);
  const paged = start > 0 || nextStart !== undefined;
  const [guild, setGuild] = useState('');
  const [showWaiting, setShowWaiting] = useState(false);
  const [skipped, setSkipped] = useState(0);

  useEffect(() => {
    // Browser history may restore an old page after a decision or permission change.
    const recheck = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener('pageshow', recheck);
    return () => window.removeEventListener('pageshow', recheck);
  }, []);

  const inScope = (row: { readonly guild: ServerIdentity }) => !guild || row.guild.id === guild;
  const ready = actionable.filter(inScope);
  const later = waiting.filter(inScope);
  const rows = showWaiting ? later : [...ready.slice(skipped), ...ready.slice(0, skipped)];
  const next = !showWaiting && rows[0];
  return (
    <TimestampClock>
      <ServerGroups
        servers={servers}
        unavailable={unavailable}
        start={start}
        nextStart={nextStart}
        href={href}
        paged={paged}
      />

      {later[0]?.timestamp && <DueNotice deadline={later[0].timestamp} href={href} />}
      {servers.length === 0 ? (
        unavailable === 0 && (
          <p className={styles.notice}>
            {paged
              ? 'No available servers in this group.'
              : 'No installed servers available for review.'}
          </p>
        )
      ) : (
        <>
          <div className={styles.controls}>
            <div className={styles.tabs} role="group" aria-label="Review status">
              <button
                type="button"
                aria-pressed={!showWaiting}
                onClick={() => setShowWaiting(false)}
              >
                Needs review <span>{ready.length}</span>
              </button>
              <button type="button" aria-pressed={showWaiting} onClick={() => setShowWaiting(true)}>
                Waiting <span>{later.length}</span>
              </button>
            </div>
            <select
              aria-label="Filter by server"
              value={guild}
              onChange={(event) => {
                setGuild(event.target.value);
                setSkipped(0);
              }}
            >
              <option value="">
                {paged ? 'This group' : 'All servers'} ({servers.length})
              </option>
              {servers.map((server) => (
                <option key={server.id} value={server.id}>
                  {server.name}
                </option>
              ))}
            </select>
          </div>
          {next && (
            <div className={styles.actions}>
              <a className={styles.primary} href={next.href}>
                Review next <WorkspaceIcon name="forward" size={16} />
              </a>
              {rows.length > 1 && (
                <button type="button" onClick={() => setSkipped((skipped + 1) % rows.length)}>
                  Skip for now
                </button>
              )}
              <p role="status">
                {skipped > 0
                  ? 'Order changed for this view only.'
                  : 'Protection issues and new replies come first.'}
              </p>
            </div>
          )}

          <ReviewRows rows={rows} showWaiting={showWaiting} />
          <StaffReviewLinks reviews={staffReviews.filter(inScope)} start={start} />
        </>
      )}
    </TimestampClock>
  );
}
