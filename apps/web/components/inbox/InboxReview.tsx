import { type ReactNode } from 'react';
import { reportIntakeStatusLabel } from '@drasil/contracts';
import { BackToInbox, ReviewHeader } from '@/components/cases/ReviewHeader';
import { MemberId } from '@/components/members/MemberId';
import { PersonLink, DiscordText, DiscordQuote } from '@/components/members/Person';
import { CaseEvidenceReader } from '@/components/cases/CaseEvidenceReader';
import { DetectionReason } from '@/components/cases/DetectionReason';
import { recordLabel } from '@/components/cases/caseRecordLabel';
import { Timestamp } from '@/components/workspace/Timestamp';
import { WorkspaceIcon } from '@/components/workspace/WorkspaceIcon';
import { fullRecordLink } from '@/lib/inboxLocation';
import { detectionSignal, memberHeading } from '@/lib/casePresentation';
import type { ReplyReadState, WorkspaceItemDetail } from '@/lib/moderationWorkspaceTypes';
import { ReportEvidence } from './ReportEvidence';
import { ReportIdentityReview } from './ReportIdentityReview';
import { itemLabel } from './InboxQueue';
import foundation from '@/components/workspace/Foundation.module.css';
import layout from '@/components/cases/CaseWorkspaceView.module.css';
import styles from './InboxReview.module.css';

type Review = Exclude<WorkspaceItemDetail, { kind: 'case' }>;

function Reply({ reply, guildId }: { readonly reply: ReplyReadState; readonly guildId: string }) {
  return (
    <section className={styles.reply} aria-label="Latest reply">
      <h2>Latest reply</h2>
      {reply.kind === 'available' ? (
        <>
          <p>
            <PersonLink
              guildId={guildId}
              userId={reply.message.authorId}
              label={reply.message.authorLabel}
            />{' '}
            · <Timestamp value={reply.message.timestamp} />
          </p>
          <DiscordQuote text={reply.message.content} guildId={guildId} />
          {reply.message.attachments.map((attachment) => (
            <p key={attachment.id}>
              {attachment.url ? (
                <a href={attachment.url} target="_blank" rel="noreferrer">
                  {attachment.filename ?? 'Attachment'}
                </a>
              ) : (
                `${attachment.filename ?? 'Attachment'} · Link unavailable`
              )}
            </p>
          ))}
          <a href={reply.message.url} target="_blank" rel="noreferrer">
            <WorkspaceIcon name="open" size={14} /> Open reply in Discord
          </a>
        </>
      ) : (
        <>
          <p>Reply unavailable</p>
          {reply.sourceUrl ? (
            <a href={reply.sourceUrl} target="_blank" rel="noreferrer">
              <WorkspaceIcon name="open" size={14} /> Open reply in Discord
            </a>
          ) : null}
        </>
      )}
    </section>
  );
}

function statusLabel(detail: Review) {
  const { item } = detail;
  const status = recordLabel(item.statusLabel);
  if (detail.kind === 'submitted_report')
    return item.statusLabel === 'submitted' ? 'Submitted report' : `Report · ${status}`;
  if (detail.kind === 'pending_screening') return 'Pending screening';
  if (
    detail.kind === 'report_attention' &&
    detail.intake.identityReview &&
    detail.intake.identityReview.phase !== 'resolved' &&
    !item.sourceMetadata?.attentionCleanupPending
  )
    return 'Report · Identity check';
  if (detail.kind === 'support_attention' && item.statusLabel === 'needs attention')
    return itemLabel(item);
  return `${itemLabel(item)} · ${status}`;
}

function reportInReview(detail: Review) {
  const report =
    detail.kind === 'submitted_report'
      ? detail.report
      : detail.kind === 'report_attention'
        ? detail.intake
        : null;
  return report;
}

function reviewLinks(detail: Review, prefix: string, embedded: boolean | undefined) {
  const { item } = detail;
  const existingCase = detail.kind === 'submitted_report' ? detail.report.latestCaseId : null;
  const linkedCase = existingCase
    ? item.links.find((link) => link.url === `${prefix}cases/${encodeURIComponent(existingCase)}`)
    : null;
  const supportCase =
    !embedded && detail.kind === 'support_attention' ? fullRecordLink(detail) : null;
  const links = item.links.filter((link) => link !== linkedCase && link.url !== supportCase?.url);
  if (supportCase) links.unshift(supportCase);
  return { linkedCase, links };
}

function renderReviewStatus(detail: Review) {
  return (
    <span
      className={styles.status}
      data-breach={detail.kind === 'support_attention' && detail.subtype === 'quarantine_breach'}
    >
      <WorkspaceIcon
        name={
          detail.kind === 'observed_alert'
            ? 'shield'
            : detail.kind === 'submitted_report'
              ? 'list'
              : detail.kind === 'pending_screening'
                ? 'lock'
                : 'message'
        }
        size={15}
      />
      <span>{statusLabel(detail)}</span>
    </span>
  );
}
function ReviewFacts({ detail, memberLabel }: { detail: Review; memberLabel: string }) {
  const { item } = detail;
  const report = reportInReview(detail);
  return (
    <div className={styles.facts}>
      {report && (
        <span>
          Reported by{' '}
          <PersonLink
            guildId={item.guildId}
            userId={report.reporterId}
            label={report.reporterDisplayName}
          />
        </span>
      )}
      {report && !report.targetUserId && (
        <span className={styles.warning}>Target not confirmed</span>
      )}
      {(report ||
        (item.subject.userId &&
          memberHeading(memberLabel, item.subject.userId) !== item.subject.userId)) && (
        <details key={item.subject.userId}>
          <summary>Account details</summary>
          {report?.targetDisplayName && report.targetDisplayName !== memberLabel && (
            <p>
              Discord username <bdi>{report.targetDisplayName}</bdi>
            </p>
          )}
          {item.subject.userId && (
            <MemberId
              userId={item.subject.userId}
              label={detail.kind === 'report_attention' ? 'Target' : 'Member'}
            />
          )}
          {report && <MemberId label="Reporter" userId={report.reporterId} />}
          {report && (
            <p>
              Report ID <code>{report.id}</code>
            </p>
          )}
          {item.updatedAt && (
            <p>
              <Timestamp prefix="Last update" value={item.updatedAt} />
            </p>
          )}
        </details>
      )}
    </div>
  );
}

interface InboxReviewProps {
  readonly detail: Review;
  readonly memberLabel: string;
  readonly avatarUrl?: string | null;
  readonly returnHref: string;
  readonly embedded?: boolean;
  readonly actions?: ReactNode;
}

export function InboxReview({
  detail,
  memberLabel,
  avatarUrl,
  embedded,
  returnHref,
  actions,
}: InboxReviewProps) {
  const { item } = detail;
  const heading = memberHeading(memberLabel, item.subject.userId);
  const intakeStatus =
    detail.kind === 'report_attention'
      ? (detail.intake.statusLabel ?? reportIntakeStatusLabel(detail.intake.status))
      : null;
  const reviewOnly = detail.kind === 'report_attention' && !detail.intake.targetUserId;
  const summary =
    detail.kind === 'observed_alert' && detail.detection.reasons.join(' ') === item.summary
      ? null
      : item.summary;
  const prefix = `/admin/guild/${encodeURIComponent(item.guildId)}/`;
  function returnLink(href: string): string {
    if (
      !href.startsWith(prefix) ||
      (!href.startsWith(`${prefix}cases/`) && !href.startsWith(`${prefix}reports/`))
    )
      return href;
    const url = new URL(href, 'https://internal.invalid');
    url.searchParams.set('returnTo', returnHref);
    return `${url.pathname}${url.search}${url.hash}`;
  }

  const { linkedCase, links } = reviewLinks(detail, prefix, embedded);
  const decisions =
    linkedCase || actions ? (
      <div className={styles.actionBar}>
        <section aria-label="Moderation actions">
          {linkedCase && (
            <a className={foundation.button} data-tone="positive" href={returnLink(linkedCase.url)}>
              Review linked case <WorkspaceIcon name="forward" size={16} />
            </a>
          )}
          {actions}
        </section>
      </div>
    ) : null;

  const renderHeader = () => (
    <ReviewHeader
      guildId={item.guildId}
      userId={reviewOnly ? null : item.subject.userId}
      displayLabel={reviewOnly ? 'Report review' : memberLabel}
      avatarUrl={avatarUrl}
      event={
        detail.kind === 'submitted_report' ? (
          <Timestamp prefix="Report created" value={detail.report.createdAt} />
        ) : detail.kind === 'observed_alert' ? (
          <Timestamp prefix="Detected" value={detail.detection.detectedAt} />
        ) : (
          <Timestamp prefix="Updated" value={item.updatedAt} />
        )
      }
      facts={<ReviewFacts detail={detail} memberLabel={memberLabel} />}
      status={renderReviewStatus(detail)}
      links={links.map((link) => {
        const external = link.url.startsWith('https://');
        return (
          <a
            key={link.label + link.url}
            href={returnLink(link.url)}
            target={external ? '_blank' : undefined}
            rel={external ? 'noreferrer' : undefined}
          >
            <WorkspaceIcon name={external ? 'open' : 'list'} size={14} /> {link.label}
          </a>
        );
      })}
    >
      {summary && (
        <p className={styles.summary}>
          <DiscordText
            text={summary}
            guildId={item.guildId}
            member={
              item.subject.userId ? { id: item.subject.userId, displayLabel: heading } : undefined
            }
          />
        </p>
      )}
    </ReviewHeader>
  );

  const renderDetection = (detail: Extract<Review, { kind: 'observed_alert' }>) => (
    <>
      <section>
        <h2>
          <WorkspaceIcon name="shield" size={18} /> Detection
        </h2>
        <p>
          {recordLabel(detail.detection.detectionType)}
          {detectionSignal(detail.detection.detectionType, detail.detection.confidence) !== null &&
            ` · ${Math.round(detail.detection.confidence * 100)}% confidence`}
        </p>
        {detail.automaticResponse?.action === 'kick' &&
        detail.automaticResponse.outcome === 'failed' ? (
          <p>Check Member history for an existing case before creating another.</p>
        ) : null}
        {detail.reviewClosure ? (
          <p>
            Last review closed by{' '}
            <PersonLink guildId={item.guildId} userId={detail.reviewClosure.actorId} />,{' '}
            <Timestamp value={detail.reviewClosure.closedAt} />
          </p>
        ) : null}
        <ul>
          {detail.detection.reasons.map((reason, index) => (
            <li key={index}>
              <DetectionReason
                guildId={item.guildId}
                type={detail.detection.detectionType}
                reason={reason}
              />
            </li>
          ))}
        </ul>
        {detail.detection.sourceMessageUrl &&
          !item.links.some((link) => link.url === detail.detection.sourceMessageUrl) && (
            <a href={detail.detection.sourceMessageUrl} target="_blank" rel="noreferrer">
              <WorkspaceIcon name="open" size={15} /> Open detection in Discord
            </a>
          )}
      </section>
      {decisions}
    </>
  );

  const renderEvidence = () => {
    switch (detail.kind) {
      case 'submitted_report':
        return (
          <ReportEvidence
            guildId={item.guildId}
            memberId={item.subject.userId}
            memberName={heading}
            reportId={detail.report.id}
            items={detail.report.evidence}
            confirmedTargetId={detail.report.targetUserId}
            sources={detail.conversationSources}
            actions={decisions}
          />
        );
      case 'observed_alert':
        return renderDetection(detail);
      case 'report_attention':
        return (
          <>
            {intakeStatus !== item.statusLabel && <p>{intakeStatus}</p>}
            <ReportIdentityReview guildId={item.guildId} review={detail.intake.identityReview} />
            <Reply reply={detail.reply} guildId={item.guildId} />
            {decisions}
            <ReportEvidence
              guildId={item.guildId}
              memberId={item.subject.userId}
              memberName={heading}
              reportId={detail.intake.id}
              items={detail.intake.evidence}
              confirmedTargetId={detail.intake.targetUserId}
            />
          </>
        );
      case 'support_attention':
        return (
          <>
            <Reply reply={detail.reply} guildId={item.guildId} />
            {decisions}
            {detail.caseData ? (
              <CaseEvidenceReader detail={detail.caseData.detail} report={detail.caseData.report} />
            ) : null}
          </>
        );
      default:
        return (
          <section>
            <h2>Discord membership screening</h2>
            <dl>
              <dt>Pending since</dt>
              <dd>
                <Timestamp value={detail.screening.pendingSince} />
              </dd>
              <dt>Attention threshold</dt>
              <dd>
                {detail.screening.thresholdDays === null
                  ? 'Threshold not recorded'
                  : `${detail.screening.thresholdDays} days`}
              </dd>
              <dt>Last checked</dt>
              <dd>
                <Timestamp value={detail.screening.lastCheckedAt} />
              </dd>
            </dl>
          </section>
        );
    }
  };
  return (
    <article className={layout.main}>
      {!embedded && <BackToInbox guildId={item.guildId} returnHref={returnHref} />}
      {renderHeader()}
      <div className={styles.body}>{renderEvidence()}</div>
    </article>
  );
}
