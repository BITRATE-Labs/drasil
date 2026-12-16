import type { ReactNode } from 'react';
import type { EvidenceSourceRecord } from '@/lib/evidenceSources';
import { Timestamp } from '@/components/workspace/Timestamp';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { EvidenceContent } from './EvidenceContent';
import styles from './CaseEvidenceReader.module.css';

export function CaseEvidenceRecord({
  record,
  confirmedTargetId,
  member,
  guildId,
  showLabel = true,
  inReport,
  single,
  links,
}: {
  readonly record: EvidenceSourceRecord;
  readonly confirmedTargetId: string | null;
  readonly member: { readonly id: string | null; readonly displayLabel: string };
  readonly inReport?: boolean;
  readonly single?: boolean;
  readonly links?: ReactNode;
  readonly guildId: string;
  readonly showLabel?: boolean;
}) {
  const Heading = single ? 'h2' : inReport ? 'h3' : 'h4';
  const preview = record.origin === 'member_preview';
  return (
    <article className={styles.message} data-inline={single || undefined}>
      <span className={styles.mark} data-kind={preview ? 'message' : 'report'} aria-hidden="true">
        <WorkspaceIcon
          name={
            record.kind === 'screenshot'
              ? 'image'
              : record.kind === 'candidate_confirmation'
                ? 'person'
                : 'message'
          }
          size={18}
        />
      </span>
      <div className={styles.messageBody}>
        <header>
          {showLabel && <Heading>{record.label}</Heading>}
          {!inReport && (
            <span>
              {record.shared
                ? 'Saved with case and report'
                : record.origin === 'case_evidence'
                  ? 'Saved with case'
                  : record.origin === 'report_evidence'
                    ? 'Submitted with report'
                    : 'Saved member preview'}
            </span>
          )}
          <Timestamp value={record.createdAt} prefix="Recorded" />
        </header>
        <EvidenceContent
          guildId={guildId}
          item={record}
          memberId={member.id}
          confirmedTargetId={confirmedTargetId}
          memberName={member.displayLabel}
        />
        {links}
      </div>
    </article>
  );
}
