import type { CaseUserIdentity } from '@drasil/contracts';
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
}: {
  readonly record: EvidenceSourceRecord;
  readonly confirmedTargetId: string | null;
  readonly member: Pick<CaseUserIdentity, 'id' | 'displayLabel'>;
  readonly guildId: string;
  readonly showLabel?: boolean;
}) {
  const preview = record.origin === 'member_preview';
  return (
    <article className={styles.message}>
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
          {showLabel && <h4>{record.label}</h4>}
          <span>
            {record.shared
              ? 'Saved with case and report'
              : record.origin === 'case_evidence'
                ? 'Saved with case'
                : record.origin === 'report_evidence'
                  ? 'Submitted with report'
                  : 'Saved member preview'}
          </span>
          <Timestamp value={record.createdAt} prefix="Recorded" />
        </header>
        <EvidenceContent
          guildId={guildId}
          item={record}
          memberId={member.id}
          confirmedTargetId={confirmedTargetId}
          memberName={member.displayLabel}
        />
      </div>
    </article>
  );
}
