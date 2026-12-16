'use client';

import styles from './CaseHistoryView.module.css';
import { LegacyWorkspacePage } from '@/components/workspace/LegacyWorkspacePage';
import { useEffect, useMemo, useRef, useState, type Ref } from 'react';
import type { CaseSummary } from '@drasil/contracts';
import { PersonMatch } from '@/components/members/Person';
import { CaseIdentity } from './CaseIdentity';
import { DiscordExternalLink } from './DiscordExternalLink';
import {
  caseSignal,
  formatConfidence,
  formatDetectionType,
  formatPresenceState,
  formatSurfaceKind,
  formatUtc,
  surfaceKindClass,
} from '@/lib/casePresentation';
import {
  buildVisibleHistoryExportText,
  caseHistoryPresenceFilterOptions,
  caseHistorySortOptions,
  getVisibleHistoryCases,
  historyActionLabel,
  type CaseHistoryPresenceFilter,
  type CaseHistorySortMode,
} from '@/lib/caseHistoryViewModel';

interface CaseHistoryViewProps {
  readonly cases: readonly CaseSummary[];
  readonly guildId: string;
  readonly guildName: string;
  readonly guildIcon?: string | null;
  readonly sessionUsername: string;
  readonly sessionAvatarUrl?: string | null;
  readonly totalResolvedCaseCount: number;
}

function SurfaceLinks({ item }: { readonly item: CaseSummary }) {
  if (item.surfaces.length === 0) {
    return null;
  }

  return (
    <details className={styles.links}>
      <summary>Discord links</summary>
      <div className="surface-list" aria-label="Discord surfaces">
        {item.surfaces.map((surface) => (
          <DiscordExternalLink
            className={surfaceKindClass(surface.kind)}
            desktopHref={surface.desktopUrl}
            href={surface.url}
            key={`${item.id}-${surface.kind}`}
            label={`${formatSurfaceKind(surface.kind)} for ${item.userIdentity.displayLabel}`}
          >
            {formatSurfaceKind(surface.kind)}
          </DiscordExternalLink>
        ))}
      </div>
    </details>
  );
}

function ResolvedCaseRow({
  guildId,
  item,
}: {
  readonly guildId: string;
  readonly item: CaseSummary;
}) {
  const signal = caseSignal(item);
  return (
    <article className={styles.row}>
      <CaseIdentity
        guildId={guildId}
        headingLevel={2}
        href={`/admin/guild/${guildId}/cases/${item.id}`}
        identity={item.userIdentity}
      />
      <div>
        <span className={styles.label}>Last action</span>
        <strong>{historyActionLabel(item)}</strong>
        <p>{formatPresenceState(item.presenceState)}</p>
      </div>
      <div>
        <span className={styles.label}>Latest detection</span>
        <span>{formatDetectionType(item.latestDetectionType)}</span>
        {signal !== null && <p>Signal · {formatConfidence(signal)}</p>}
      </div>
      <div className={styles.when}>
        <span className={styles.label}>Resolved or updated</span>
        <time dateTime={item.updatedAt ?? undefined} title="Resolved or updated">
          {formatUtc(item.updatedAt)}
        </time>
        <SurfaceLinks item={item} />
      </div>
    </article>
  );
}

function CaseHistoryControls({
  exportText,
  onPresenceFilterChange,
  onSearchChange,
  onSortChange,
  presenceFilter,
  searchQuery,
  searchInputRef,
  sortMode,
  visibleCount,
}: {
  readonly exportText: string;
  readonly onPresenceFilterChange: (value: CaseHistoryPresenceFilter) => void;
  readonly onSearchChange: (value: string) => void;
  readonly onSortChange: (value: CaseHistorySortMode) => void;
  readonly presenceFilter: CaseHistoryPresenceFilter;
  readonly searchQuery: string;
  readonly searchInputRef: Ref<HTMLInputElement>;
  readonly sortMode: CaseHistorySortMode;
  readonly visibleCount: number;
}) {
  return (
    <section className={styles.toolbar} aria-label="History controls">
      <div className="inbox-controls">
        <div className="field">
          <label htmlFor="history-search">Search</label>
          <input
            autoComplete="off"
            id="history-search"
            onChange={(event) => onSearchChange(event.currentTarget.value)}
            placeholder="Name, member ID, mention or case"
            ref={searchInputRef}
            type="search"
            value={searchQuery}
          />
        </div>
        <div className="field">
          <label htmlFor="history-presence">Outcome</label>
          <select
            id="history-presence"
            onChange={(event) =>
              onPresenceFilterChange(event.currentTarget.value as CaseHistoryPresenceFilter)
            }
            value={presenceFilter}
          >
            {caseHistoryPresenceFilterOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="history-sort">Sort</label>
          <select
            id="history-sort"
            onChange={(event) => onSortChange(event.currentTarget.value as CaseHistorySortMode)}
            value={sortMode}
          >
            {caseHistorySortOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      {visibleCount > 0 ? (
        <details className="inline-action export-action">
          <summary className="button secondary compact-button inline-action-summary">
            Export results
          </summary>
          <div className="inline-action-panel export-panel">
            <label className="field">
              <span>Matching cases</span>
              <textarea
                aria-label="Visible history export"
                readOnly
                rows={Math.min(Math.max(visibleCount + 1, 4), 8)}
                value={exportText}
              />
            </label>
          </div>
        </details>
      ) : null}
    </section>
  );
}

export function CaseHistoryView({
  cases,
  guildId,
  guildName,
  guildIcon,
  sessionUsername,
  sessionAvatarUrl,
  totalResolvedCaseCount,
}: CaseHistoryViewProps) {
  const [presenceFilter, setPresenceFilter] = useState<CaseHistoryPresenceFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<CaseHistorySortMode>('newest');
  const searchInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const hydratedSearchQuery = searchInputRef.current?.value ?? '';
    setSearchQuery((current) => (current === hydratedSearchQuery ? current : hydratedSearchQuery));
  }, []);
  const visibleCases = useMemo(
    () => getVisibleHistoryCases(cases, presenceFilter, searchQuery, sortMode),
    [cases, presenceFilter, searchQuery, sortMode]
  );
  const visibleExportText = useMemo(
    () => buildVisibleHistoryExportText(guildId, visibleCases),
    [guildId, visibleCases]
  );
  const shownCount = visibleCases.length;
  const bannedCount = visibleCases.filter((item) => item.presenceState === 'banned').length;
  const retainedCount = visibleCases.filter((item) => item.presenceState === 'in_server').length;

  return (
    <LegacyWorkspacePage
      guildId={guildId}
      guildName={guildName}
      guildIcon={guildIcon}
      sessionUsername={sessionUsername}
      sessionAvatarUrl={sessionAvatarUrl}
      currentPage="history"
    >
      <div className={styles.history}>
        <header>
          <h1>History</h1>
          <p>
            {totalResolvedCaseCount} resolved {totalResolvedCaseCount === 1 ? 'case' : 'cases'}
          </p>
        </header>
        <CaseHistoryControls
          exportText={visibleExportText}
          onPresenceFilterChange={setPresenceFilter}
          onSearchChange={setSearchQuery}
          onSortChange={setSortMode}
          presenceFilter={presenceFilter}
          searchInputRef={searchInputRef}
          searchQuery={searchQuery}
          sortMode={sortMode}
          visibleCount={shownCount}
        />
        <PersonMatch query={searchQuery} guildId={guildId} />
        {cases.length > 0 && (
          <p className={styles.counts} role="status">
            <strong>{shownCount} shown</strong> <span>{bannedCount} banned</span>{' '}
            <span>{retainedCount} still in server</span>
          </p>
        )}

        {cases.length === 0 ? (
          <section className="panel stack">
            <h2>No resolved cases</h2>
            <p className="muted">Cases move here when a moderator finishes a review.</p>
            <a href={`/admin/guild/${guildId}/inbox`}>Open inbox</a>
          </section>
        ) : visibleCases.length === 0 ? (
          <section className="panel stack">
            <h2>No matching cases</h2>
            <button
              type="button"
              className="button secondary"
              onClick={() => {
                setSearchQuery('');
                setPresenceFilter('all');
                searchInputRef.current?.focus();
              }}
            >
              Clear filters
            </button>
          </section>
        ) : (
          <section aria-label="Resolved cases">
            <div className={styles.columns} aria-hidden="true">
              <span>Member</span>
              <span>Last action</span>
              <span>Latest detection</span>
              <span>Resolved or updated</span>
            </div>
            {visibleCases.map((item) => (
              <ResolvedCaseRow guildId={guildId} item={item} key={item.id} />
            ))}
          </section>
        )}
      </div>
    </LegacyWorkspacePage>
  );
}
