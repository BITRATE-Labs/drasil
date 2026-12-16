import { describe, expect, it } from 'vitest';
import { fixtureCaseDetails } from './caseFixtures';
import { fixtureReportDetails } from './reportFixtures';
import { caseReadingOrder, groupEvidenceSources } from './evidenceSources';

const base = fixtureCaseDetails[0];
const url = 'https://discord.com/channels/guild-1/channel-1/message-1';

describe('groupEvidenceSources', () => {
  it('shows one attachment for a shared evidence row while retaining separate submissions and changed versions', () => {
    const screenshot = {
      id: 'capture',
      kind: 'screenshot' as const,
      content: null,
      createdAt: null,
    };
    const attachment = {
      id: 'file',
      name: 'image.png',
      url: 'https://cdn.discordapp.com/attachments/1/2/image.png',
      contentType: 'image/png',
      size: 896,
    };
    const copy = { ...screenshot, attachment, sourceMessageUrl: null };
    const detail = { ...base, messageContext: [], evidenceItems: [{ ...screenshot, url: null }] };
    const paired = groupEvidenceSources({
      detail,
      report: { ...fixtureReportDetails[0], evidence: [copy, { ...copy, id: 'other' }] },
    }).flatMap((group) => group.records);
    expect(paired).toHaveLength(2);
    expect(paired[0]).toMatchObject({ shared: true, attachment, sourceId: 'capture' });
    expect(paired[1]).toMatchObject({ sourceId: 'other', origin: 'report_evidence' });
    for (const change of [
      { content: 'Added caption' },
      { createdAt: '2026-10-22T18:06:00Z' },
      { sourceMessageUrl: url },
      { attachment: { ...attachment, id: 'second' } },
    ]) {
      const distinct = groupEvidenceSources({
        detail: { ...detail, evidenceItems: [{ ...screenshot, attachment, url: null }] },
        report: { ...fixtureReportDetails[0], evidence: [{ ...copy, ...change }] },
      });
      expect(distinct.flatMap((group) => group.records)).toHaveLength(2);
    }
  });

  it('keeps both saved quotations when their message is the same', () => {
    const detail = {
      ...base,
      evidenceItems: [
        {
          id: 'a',
          kind: 'reported_text',
          content: 'Original quotation\nwith a second line',
          createdAt: null,
          url,
        },
        {
          id: 'b',
          kind: 'reported_text',
          content: 'A different saved quotation',
          createdAt: null,
          url,
        },
      ],
      messageContext: [],
    };
    const groups = groupEvidenceSources({ detail, report: null });
    expect(groups).toHaveLength(1);
    expect(groups[0].records.map((record) => record.content)).toEqual([
      'Original quotation\nwith a second line',
      'A different saved quotation',
    ]);
    expect(groups[0].records.map((record) => record.createdAt)).toEqual([null, null]);
    expect(groups[0].channelId).toBe('channel-1');
    expect(groups[0].messageId).toBe('message-1');
  });

  it('groups a source preview with its matching saved message URL without replacing either', () => {
    const detail = {
      ...base,
      evidenceItems: [
        { id: 'a', kind: 'reported_text', content: 'Saved quotation', createdAt: null, url },
      ],
      messageContext: [
        {
          id: 'preview',
          messageId: 'message-1',
          channelId: 'channel-1',
          contentPreview: 'Expiring preview',
          createdAt: base.createdAt,
          url: null,
          isSource: true,
        },
      ],
    };
    const groups = groupEvidenceSources({ detail, report: null });
    expect(groups).toHaveLength(1);
    expect(groups[0].records.map((record) => record.content)).toEqual([
      'Expiring preview',
      'Saved quotation',
    ]);
    expect(groups[0].url).toBe(url);
  });

  it('keeps unrelated messages in different channels separate, even with the same message ID', () => {
    const detail = {
      ...base,
      evidenceItems: [],
      messageContext: ['channel-a', 'channel-b'].map((channelId) => ({
        id: channelId,
        messageId: 'same-id',
        channelId,
        contentPreview: channelId,
        createdAt: base.createdAt,
        url: null,
        isSource: true,
      })),
    };
    expect(groupEvidenceSources({ detail, report: null })).toHaveLength(2);
  });

  it('groups recent member previews by channel without calling them conversation or merging them into saved sources', () => {
    const detail = {
      ...base,
      evidenceItems: [],
      messageContext: ['channel-a', 'channel-b', 'channel-a'].map((channelId, index) => ({
        id: String(index),
        messageId: String(index),
        channelId,
        contentPreview: `Member preview ${index}`,
        createdAt: base.createdAt,
        url: null,
        isSource: false,
      })),
    };
    const groups = groupEvidenceSources({ detail, report: null });
    expect(groups.map((group) => group.kind)).toEqual([
      'recent_member_previews',
      'recent_member_previews',
    ]);
    expect(groups.map((group) => group.channelId)).toEqual(['channel-a', 'channel-b']);
    expect(groups.map((group) => group.records.length)).toEqual([2, 1]);
  });

  it('keeps unlinked records distinct and preserves report attachments and original record IDs', () => {
    const report = fixtureReportDetails[0];
    const evidence = {
      id: 'attachment',
      kind: 'screenshot' as const,
      content: 'Recorded caption',
      createdAt: null,
      sourceMessageUrl: null,
      attachment: {
        id: 'file',
        name: 'proof.png',
        url: 'https://cdn.example/proof.png',
        contentType: 'image/png',
        size: 42,
      },
    };
    const groups = groupEvidenceSources({
      detail: { ...base, evidenceItems: [], messageContext: [] },
      report: { ...report, evidence: [evidence, { ...evidence, id: 'other' }] },
    });
    expect(groups).toHaveLength(2);
    expect(groups[0].records[0]).toMatchObject({
      sourceId: 'attachment',
      origin: 'report_evidence',
      content: evidence.content,
      attachment: evidence.attachment,
      createdAt: null,
    });
  });
});

describe('caseReadingOrder', () => {
  const content = 'First line\nSecond line  ';
  const caseCopy = {
    id: 'report-text',
    kind: 'reporter_text',
    content,
    createdAt: '2026-10-22T18:06:00Z',
    url: null,
  };
  const reportCopy = {
    id: 'report-text',
    kind: 'reporter_text' as const,
    content,
    createdAt: '2026-10-22T18:06:00Z',
    attachment: null,
    sourceMessageUrl: null,
  };
  const report = { ...fixtureReportDetails[0], evidence: [reportCopy] };
  const detail = { ...base, evidenceItems: [caseCopy] };

  it('presents one exact quotation with both origins and leaves both saved records untouched', () => {
    const reading = caseReadingOrder(detail, report);
    expect(reading.statement).toEqual({ text: content, caseCopy, reportCopy });
    expect(reading.detail.evidenceItems).toEqual([]);
    expect(reading.report?.evidence).toEqual([]);
    expect(detail.evidenceItems).toEqual([caseCopy]);
    expect(report.evidence).toEqual([reportCopy]);
  });
  it('does not hide a second submission with identical wording', () => {
    const second = { ...caseCopy, id: 'another' };
    const reading = caseReadingOrder({ ...detail, evidenceItems: [second] }, report);
    expect(reading.statement?.caseCopy).toBeUndefined();
    expect(reading.detail.evidenceItems).toEqual([second]);
  });
  it('preserves differences even in whitespace, repetitions, other evidence types and source links', () => {
    const different = { ...caseCopy, content: content.trim() };
    const sourced = { ...caseCopy, id: 'linked', url };
    const other = { ...caseCopy, id: 'message', kind: 'reported_text' };
    const extra = { ...reportCopy, id: 'another' };
    const linked = {
      ...reportCopy,
      id: 'attachment',
      attachment: { id: null, name: 'proof.jpg', contentType: 'image/jpeg', size: null, url: null },
    };
    const order = caseReadingOrder(
      { ...detail, evidenceItems: [different, sourced, other] },
      { ...report, evidence: [linked, reportCopy, extra] }
    );
    expect(order.statement?.text).toBe(content);
    expect(order.statement?.caseCopy).toBeUndefined();
    expect(order.detail.evidenceItems).toEqual([different, sourced, other]);
    expect(order.report?.evidence).toEqual([linked, extra]);
  });
  it('handles a statement saved only with the case and leaves linked reports in evidence', () => {
    expect(caseReadingOrder(detail, null).statement?.caseCopy).toBe(caseCopy);
    const linked = caseReadingOrder(
      { ...base, evidenceItems: [] },
      { ...report, evidence: [{ ...reportCopy, sourceMessageUrl: url }] }
    );
    expect(linked.statement).toBeNull();
    expect(linked.report?.evidence[0].sourceMessageUrl).toBe(url);
  });
});
