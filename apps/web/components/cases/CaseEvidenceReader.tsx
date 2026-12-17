'use client';

import { useId, useState, type MouseEvent, type ReactNode } from 'react';
import type { CaseDetail, ReportDetail } from '@drasil/contracts';
import { groupEvidenceSources, type EvidenceSourceGroup } from '@/lib/evidenceSources';
import { Timestamp } from '@/components/workspace/Timestamp';
import { EvidenceSource, sourceLabel } from './EvidenceSource';
import styles from './CaseEvidenceReader.module.css';

export interface ContextJump {
  readonly headingId: string;
  readonly sourceId: string;
}

export interface CaseEvidenceReaderProps {
  readonly detail: CaseDetail;
  readonly report: ReportDetail | null;
  readonly hasStatement?: boolean;
  readonly onOpenConversation?: (source: EvidenceSourceGroup) => void;
  readonly onContextJump?: (jump: ContextJump | null) => void;
  readonly regions?: readonly {
    readonly id: string;
    readonly label: string;
    readonly content: ReactNode;
    readonly afterSources?: boolean;
  }[];
  readonly contextLinks?: readonly {
    readonly id: string;
    readonly label: string;
    readonly count: number;
  }[];
}

export function CaseEvidenceReader({
  detail,
  report,
  hasStatement = false,
  onOpenConversation,
  onContextJump,
  regions = [],
  contextLinks = [],
}: CaseEvidenceReaderProps) {
  const id = useId();
  const [active, setActive] = useState<string | null>(null);
  const groups = groupEvidenceSources({ detail, report });
  const sources = groups.map((group, index) => ({
    ...group,
    targetId: `${id}-source-${index}`,
    label: sourceLabel(group),
  }));
  const navigate = (event: MouseEvent<HTMLAnchorElement>): void => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = document.getElementById(event.currentTarget.hash.slice(1));
    if (!target) return;
    event.preventDefault();
    if (contextLinks.some((link) => link.id === target.id)) {
      const source = sources.find((entry) => entry.targetId === active) ?? sources[0];
      onContextJump?.(source ? { headingId: target.id, sourceId: source.targetId } : null);
      if (source) setActive(source.targetId);
    } else {
      onContextJump?.(null);
      setActive(target.id);
    }
    target.scrollIntoView({ block: 'start' });
    target.focus({ preventScroll: true });
  };
  const beforeRegions = regions.filter((region) => !region.afterSources);
  const afterRegions = regions.filter((region) => region.afterSources);
  const initialTarget = beforeRegions[0]?.id ?? sources[0]?.targetId ?? afterRegions[0]?.id;
  type Region = NonNullable<CaseEvidenceReaderProps['regions']>[number];
  const renderRegionLink = (region: Region) => (
    <a
      key={region.id}
      href={`#${region.id}`}
      onClick={navigate}
      aria-current={(active ?? initialTarget) === region.id ? 'location' : undefined}
    >
      <strong>{region.label}</strong>
    </a>
  );
  const renderRegion = (region: Region) => (
    <section
      key={region.id}
      id={region.id}
      tabIndex={-1}
      className={styles.injectedRegion}
      aria-label={region.label}
    >
      {region.content}
    </section>
  );
  const count = groups.reduce((total, group) => total + group.records.length, 0);

  const renderSourceIndex = () => (
    <nav className={styles.index} aria-label="Evidence sources">
      {count > 0 && (
        <header>
          <h2>{hasStatement ? 'Other evidence' : 'Evidence'}</h2>
          <span>
            {count} saved {count === 1 ? 'record' : 'records'}
          </span>
        </header>
      )}
      {sources.length > 0 && beforeRegions.map(renderRegionLink)}
      {sources.map((source) => (
        <a
          key={source.id}
          href={`#${source.targetId}`}
          onClick={navigate}
          aria-current={(active ?? initialTarget) === source.targetId ? 'location' : undefined}
        >
          <strong>{source.label}</strong>
          <Timestamp value={source.records[0].createdAt} format="time" />
        </a>
      ))}
      {sources.length > 0 && afterRegions.map(renderRegionLink)}
      <div className={styles.contextJumps}>
        {contextLinks.map((link) => (
          <a key={link.id} href={`#${link.id}`} onClick={navigate}>
            <strong>{link.label}</strong>
            <span>{link.count}</span>
          </a>
        ))}
      </div>
    </nav>
  );

  return (
    <div className={styles.desk} data-empty={count === 0}>
      {renderSourceIndex()}
      <div className={styles.reader}>
        {beforeRegions.map(renderRegion)}
        {sources.map((source) => (
          <EvidenceSource
            key={source.id}
            source={source}
            targetId={source.targetId}
            member={detail.userIdentity}
            guildId={detail.guildId}
            confirmedTargetId={report?.targetUserId ?? null}
            onOpenConversation={
              onOpenConversation &&
              (() => {
                onContextJump?.(null);
                setActive(source.targetId);
                onOpenConversation(source);
              })
            }
          />
        ))}
        {afterRegions.map(renderRegion)}
        {!sources.length && !hasStatement && !regions.length ? (
          <p className={styles.empty}>No source evidence saved.</p>
        ) : null}
      </div>
    </div>
  );
}
