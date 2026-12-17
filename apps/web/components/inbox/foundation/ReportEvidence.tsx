import type { ReportEvidenceItem, ReportEvidenceKind } from '@drasil/contracts';
import { Timestamp } from '@/components/workspace/Timestamp';
import styles from './ReportInbox.module.css';

const labels: Record<ReportEvidenceKind, string> = {
  reporter_text: 'Reporter statement',
  reported_text: 'Reported message',
  screenshot: 'Screenshot',
  message_link: 'Message link',
  followup_answer: 'Reporter response',
  candidate_confirmation: 'Reporter identification',
  admin_note: 'Moderator note',
};

function sourceStatus(source: NonNullable<ReportEvidenceItem['source']>) {
  const version =
    source.versionState === 'superseded'
      ? 'Superseded version'
      : source.versionState === 'current'
        ? 'Current version'
        : 'Source version unknown';
  const availability =
    source.sourceState === 'deleted'
      ? 'Source deleted'
      : source.sourceState === 'unavailable'
        ? 'Source unavailable'
        : null;
  const analysis =
    source.analysisState === 'analyzed'
      ? 'Analyzed'
      : source.analysisState === 'excluded'
        ? 'Excluded from analysis'
        : source.analysisState === 'not_analyzed'
          ? 'Not analyzed'
          : 'Analysis coverage unknown';
  return [version, availability, analysis].filter(Boolean).join(' � ');
}
function renderAttachment(attachment: NonNullable<ReportEvidenceItem['attachment']>) {
  return (
    <div className={styles.attachment}>
      <span aria-hidden="true" className={styles.fileIcon}>
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
          <path
            d="M14 3H6v18h12V7l-4-4ZM14 3v5h4M9 12h6M9 16h6"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
        </svg>
      </span>
      <div>
        <strong>{attachment.name ?? 'Attachment'}</strong>
        <p>
          {[
            attachment.contentType,
            attachment.size === null ? null : `${Math.round(attachment.size / 1024)} KB`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>
      {attachment.url ? (
        <span aria-hidden="true" className={styles.attachmentIndicator}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none">
            <path
              d="M7 17 17 7M7 7h10v10"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      ) : (
        <span className={styles.muted}>Preview unavailable</span>
      )}
    </div>
  );
}

export function ReportEvidence({ items }: { readonly items: readonly ReportEvidenceItem[] }) {
  return (
    <div className={styles.evidenceList}>
      {items.length === 0 ? (
        <p className={styles.muted}>No evidence attached.</p>
      ) : (
        items.map((item) => {
          const contents = (
            <>
              <header>
                <h3>{labels[item.kind]}</h3>
                <Timestamp value={item.createdAt} />
              </header>
              {item.source ? <p className={styles.muted}>{sourceStatus(item.source)}</p> : null}
              {item.content ? <blockquote>{item.content}</blockquote> : null}
              {item.attachment ? renderAttachment(item.attachment) : null}
            </>
          );
          return (
            <article className={styles.evidence} key={item.id}>
              {item.attachment?.url ? (
                <a
                  className={styles.attachmentItem}
                  href={item.attachment.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {contents}
                  <span className={styles.srOnly}> in a new tab</span>
                </a>
              ) : (
                contents
              )}
              {item.sourceMessageUrl ? (
                <a
                  className={styles.sourceLink}
                  href={item.sourceMessageUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  View in Discord<span className={styles.srOnly}> in a new tab</span>
                </a>
              ) : null}
            </article>
          );
        })
      )}
    </div>
  );
}
