import type { EvidenceSourceGroup } from '@/lib/evidenceSources';
import type { MouseEventHandler } from 'react';
import { memberHeading } from '@/lib/casePresentation';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { CaseEvidenceRecord } from './CaseEvidenceRecord';
import styles from './CaseEvidenceReader.module.css';

export function sourceLabel(group: EvidenceSourceGroup): string {
  return group.kind === 'recent_member_previews'
    ? `Recent member previews · ${group.channelId ? `Channel ID ${group.channelId}` : 'Channel not recorded'}`
    : group.records.length === 1
      ? group.records[0].label
      : 'Source message';
}

interface EvidenceSourceProps {
  readonly guildId: string;
  readonly member: { readonly id: string | null; readonly displayLabel: string };
  readonly confirmedTargetId: string | null;
  readonly source: EvidenceSourceGroup;
  readonly targetId?: string;
  readonly onOpenConversation?: MouseEventHandler<HTMLButtonElement>;
  readonly inReport?: boolean;
}

function renderSourceLinks(
  source: EvidenceSourceGroup,
  onOpenConversation: EvidenceSourceProps['onOpenConversation']
) {
  return (
    (source.url || onOpenConversation) && (
      <div className={styles.sourceLinks}>
        {source.kind === 'saved_source' &&
        source.messageId &&
        source.channelId &&
        onOpenConversation ? (
          <button type="button" onClick={onOpenConversation}>
            <WorkspaceIcon name="message" size={14} /> View conversation
          </button>
        ) : null}
        {source.url ? (
          <a href={source.url} target="_blank" rel="noreferrer">
            <WorkspaceIcon name="open" size={14} /> View in Discord
            <span className={styles.srOnly}> in a new tab</span>
          </a>
        ) : null}
      </div>
    )
  );
}
export function EvidenceSource({
  guildId,
  member,
  confirmedTargetId,
  source,
  targetId,
  onOpenConversation,
  inReport,
}: EvidenceSourceProps) {
  const label = sourceLabel(source);
  const single = inReport && source.records.length === 1;
  const Heading = inReport ? 'h2' : 'h3';
  const links = renderSourceLinks(source, onOpenConversation);
  return (
    <section
      aria-label={
        source.kind === 'saved_source' && source.records.length > 1
          ? 'Records from one source message'
          : label
      }
    >
      {!single && (
        <header className={styles.sourceHeading}>
          <div>
            <Heading id={targetId} tabIndex={targetId ? -1 : undefined}>
              {label}
            </Heading>
            {source.records.length > 1 ? <p>{source.records.length} saved records</p> : null}
          </div>
          {links}
        </header>
      )}
      {source.kind === 'recent_member_previews' ? (
        <p className={styles.previewLabel}>
          {memberHeading(member.displayLabel, member.id)} · saved message previews
        </p>
      ) : null}
      {source.records.map((record) => (
        <div key={record.id}>
          <CaseEvidenceRecord
            record={record}
            confirmedTargetId={
              record.shared || record.origin === 'report_evidence' ? confirmedTargetId : null
            }
            member={member}
            inReport={inReport}
            single={single}
            links={single && links}
            guildId={guildId}
            showLabel={single || label !== record.label || source.records.length > 1}
          />
          {source.kind === 'recent_member_previews' && record.url ? (
            <a className={styles.previewLink} href={record.url} target="_blank" rel="noreferrer">
              View preview source in Discord
              <span className={styles.srOnly}> in a new tab</span>
            </a>
          ) : null}
        </div>
      ))}
    </section>
  );
}
