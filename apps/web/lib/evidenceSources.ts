import type { CaseDetail, ReportDetail, ReportEvidenceAttachment } from '@drasil/contracts';

export interface EvidenceSourceRecord {
  readonly id: string;
  readonly sourceId: string;
  readonly kind: string;
  readonly shared?: boolean;
  readonly source?: ReportDetail['evidence'][number]['source'];
  readonly origin: 'case_evidence' | 'report_evidence' | 'member_preview';
  readonly label: string;
  readonly content: string | null;
  readonly createdAt: string | null;
  readonly url: string | null;
  readonly attachment: ReportEvidenceAttachment | null;
}

export interface EvidenceSourceGroup {
  readonly id: string;
  readonly kind: 'saved_source' | 'recent_member_previews';
  readonly channelId: string | null;
  readonly messageId: string | null;
  readonly url: string | null;
  readonly records: readonly EvidenceSourceRecord[];
}

const labels: Readonly<Record<string, string>> = {
  reported_text: 'Reported message',
  reporter_text: 'Reporter statement',
  screenshot: 'Screenshot',
  message_link: 'Submitted message link',
  followup_answer: 'Reporter follow-up',
  candidate_confirmation: 'Member match',
  admin_note: 'Moderator note',
};

export function evidenceLabel(kind: string): string {
  return labels[kind] ?? kind.replace(/_/g, ' ');
}

function messageIdentity(url: string | null): { channelId: string; messageId: string } | null {
  if (!url) return null;
  const parsed = new URL(url);
  if (
    ![
      'discord.com',
      'www.discord.com',
      'canary.discord.com',
      'ptb.discord.com',
      'discordapp.com',
    ].includes(parsed.hostname)
  )
    return null;
  const match = /^\/channels\/[^/]+\/([^/]+)\/([^/]+)\/?$/.exec(parsed.pathname);
  return match ? { channelId: match[1], messageId: match[2] } : null;
}

interface CaseReadingOrder {
  readonly statement: {
    readonly text: string;
    readonly caseCopy?: CaseDetail['evidenceItems'][number];
    readonly reportCopy?: ReportDetail['evidence'][number];
  } | null;
  readonly detail: CaseDetail;
  readonly report: ReportDetail | null;
}

// The two projections can read the very same saved row. Identical quotations,
// dates or Discord message IDs alone do not identify a submission.
function sameEvidence(
  item: CaseDetail['evidenceItems'][number],
  report: ReportDetail['evidence'][number]
): boolean {
  return (
    item.id === report.id &&
    item.kind === report.kind &&
    item.content === report.content &&
    item.url === report.sourceMessageUrl &&
    item.createdAt === report.createdAt &&
    (!item.attachment ||
      !report.attachment ||
      (item.attachment.id === report.attachment.id &&
        item.attachment.url === report.attachment.url))
  );
}

export function caseReadingOrder(
  detail: CaseDetail,
  report: ReportDetail | null
): CaseReadingOrder {
  const reportCopy = report?.evidence.find(
    (item) =>
      item.kind === 'reporter_text' &&
      !item.sourceMessageUrl &&
      !item.attachment &&
      item.source?.versionState !== 'superseded' &&
      item.content?.trim()
  );
  const caseCopy = detail.evidenceItems.find(
    (item) =>
      item.kind === 'reporter_text' &&
      !item.url &&
      !item.attachment &&
      item.content?.trim() &&
      (reportCopy
        ? sameEvidence(item, reportCopy)
        : !report?.evidence.some((evidence) => evidence.id === item.id))
  );
  const text = reportCopy?.content ?? caseCopy?.content;
  if (!text) return { statement: null, detail, report };
  return {
    statement: { text, caseCopy, reportCopy },
    detail: caseCopy
      ? { ...detail, evidenceItems: detail.evidenceItems.filter((item) => item !== caseCopy) }
      : detail,
    report:
      report && reportCopy
        ? { ...report, evidence: report.evidence.filter((item) => item !== reportCopy) }
        : report,
  };
}

function evidenceKey(
  record: EvidenceSourceRecord,
  kind: EvidenceSourceGroup['kind'],
  identity: ReturnType<typeof messageIdentity>
) {
  return kind === 'recent_member_previews'
    ? `previews:${identity?.channelId ?? 'unknown'}`
    : identity
      ? `message:${identity.channelId}:${identity.messageId}`
      : record.url
        ? `url:${record.url}`
        : record.id;
}

export function groupEvidenceSources({
  detail,
  report,
}: {
  readonly detail?: CaseDetail;
  readonly report: { readonly evidence: readonly ReportDetail['evidence'][number][] } | null;
}): readonly EvidenceSourceGroup[] {
  const groups = new Map<string, EvidenceSourceGroup>();
  const add = (
    record: EvidenceSourceRecord,
    kind: EvidenceSourceGroup['kind'],
    identity: ReturnType<typeof messageIdentity>
  ): void => {
    const key = evidenceKey(record, kind, identity);

    const existing = groups.get(key);
    groups.set(key, {
      id: key,
      kind,
      channelId: identity?.channelId ?? null,
      messageId: kind === 'saved_source' ? (identity?.messageId ?? null) : null,
      url: existing?.url ?? (kind === 'saved_source' ? record.url : null),
      records: [...(existing?.records ?? []), record],
    });
  };

  const addPreview = (item: CaseDetail['messageContext'][number]) => {
    add(
      {
        id: `preview:${item.id}`,
        sourceId: item.id,
        origin: 'member_preview',
        kind: 'member_preview',
        label: item.isSource ? 'Source message preview' : 'Recent member message preview',
        content: item.contentPreview,
        createdAt: item.createdAt,
        url: item.url,
        attachment: null,
      },
      item.isSource ? 'saved_source' : 'recent_member_previews',
      item.channelId
        ? { channelId: item.channelId, messageId: item.messageId }
        : messageIdentity(item.url)
    );
  };

  const addSavedEvidence = () => {
    const reportItems = new Map(report?.evidence.map((item) => [item.id, item]));
    for (const item of detail?.evidenceItems ?? []) {
      const counterpart = reportItems.get(item.id);
      const shared = !!counterpart && sameEvidence(item, counterpart);
      if (shared) reportItems.delete(item.id);
      add(
        {
          id: `case:${item.id}`,
          sourceId: item.id,
          origin: 'case_evidence',
          shared,
          source: shared ? counterpart.source : undefined,
          kind: item.kind,
          label: evidenceLabel(item.kind),
          content: item.content,
          createdAt: item.createdAt,
          url: item.url,
          attachment: (shared ? counterpart.attachment : null) ?? item.attachment ?? null,
        },
        'saved_source',
        messageIdentity(item.url)
      );
    }
    for (const item of reportItems.values()) {
      add(
        {
          id: `report:${item.id}`,
          sourceId: item.id,
          origin: 'report_evidence',
          kind: item.kind,
          label: evidenceLabel(item.kind),
          content: item.content,
          createdAt: item.createdAt,
          url: item.sourceMessageUrl,
          attachment: item.attachment,
          source: item.source,
        },
        'saved_source',
        messageIdentity(item.sourceMessageUrl)
      );
    }
  };

  for (const item of detail?.messageContext.filter((item) => item.isSource) ?? []) {
    addPreview(item);
  }

  addSavedEvidence();

  for (const item of detail?.messageContext.filter((item) => !item.isSource) ?? []) {
    addPreview(item);
  }
  return [...groups.values()];
}
