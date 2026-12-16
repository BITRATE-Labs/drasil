import type { ReportEvidenceAttachment, ReportEvidenceItem } from '@drasil/contracts';
import { DiscordText, PersonLink } from '@/components/members/Person';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { parseMemberId } from '@/lib/memberCard';
import { discordAttachmentUrl } from '@/lib/reportEvidenceAttachment';
import styles from './CaseEvidenceReader.module.css';

interface EvidenceContentProps {
  readonly guildId: string;
  readonly memberId: string | null;
  readonly memberName: string;
  readonly item: {
    kind: string;
    source?: ReportEvidenceItem['source'];
    content: string | null;
    attachment: ReportEvidenceAttachment | null;
  };
}

export function EvidenceSourceStatus({ source }: { source?: ReportEvidenceItem['source'] }) {
  const facts = [
    source?.versionState === 'superseded' ? 'Earlier version' : null,
    source?.sourceState === 'deleted'
      ? 'Original message deleted'
      : source?.sourceState === 'unavailable'
        ? 'Original message unavailable'
        : null,
  ].filter(Boolean);
  return facts.length ? <span className={styles.sourceState}>{facts.join(' · ')}</span> : null;
}
export function EvidenceContent({ item, guildId, memberId, memberName }: EvidenceContentProps) {
  const { kind, content, attachment } = item;
  const confirmation = kind === 'candidate_confirmation';
  const confirmedId = confirmation && content ? parseMemberId(content) : null;
  const screenshot = kind === 'screenshot';
  const url = discordAttachmentUrl(attachment?.url);
  const file = attachment?.name;
  return (
    <>
      <EvidenceSourceStatus source={item.source} />
      {confirmedId ? (
        <p className={styles.outcome}>
          <PersonLink
            guildId={guildId}
            userId={confirmedId}
            label={confirmedId === memberId ? memberName : null}
          />{' '}
          was confirmed as the reported member.
        </p>
      ) : confirmation && content === 'rejected' ? (
        <p className={styles.outcome}>The proposed member match was rejected.</p>
      ) : content ? (
        <blockquote dir="auto">
          <DiscordText guildId={guildId} text={content} />
        </blockquote>
      ) : !attachment && !screenshot ? (
        <p>No text was saved for this record.</p>
      ) : null}
      {attachment || screenshot ? (
        <div className={styles.file}>
          {url ? (
            <a href={url} target="_blank" rel="noreferrer">
              <WorkspaceIcon name={screenshot ? 'image' : 'open'} size={16} />
              {screenshot ? 'Open screenshot' : 'Open attachment'}
              {file && (
                <>
                  {' '}
                  · <bdi>{file}</bdi>
                </>
              )}
              <WorkspaceIcon name="jump" size={14} />
              <span className={styles.srOnly}> in a new tab</span>
            </a>
          ) : (
            <span>
              {file && (
                <>
                  <bdi>{file}</bdi> ·{' '}
                </>
              )}
              {screenshot ? 'Screenshot' : 'Attachment'}{' '}
              {attachment?.linkExpired ? 'link expired.' : 'link unavailable.'}
            </span>
          )}
        </div>
      ) : null}
    </>
  );
}
