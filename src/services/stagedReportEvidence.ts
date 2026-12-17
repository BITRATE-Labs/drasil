import { buildReportEvidenceBatch } from '../utils/reportIntakeEvidence';
import {
  prepareReportEvidenceSource,
  messageAttachmentsToReportMetadata,
} from '../utils/reportAttachments';
import { awaitReportLookup } from './ReportMemberDirectory';
import type {
  ReportAnalysisMetadata,
  ReportEvidenceSource,
  ReportEvidenceRef,
} from '@drasil/application';
import { Guild, Message } from 'discord.js';
import {
  ReportIntake,
  ReportIntakeEvidence,
  ReportIntakeEvidenceKind,
} from '../repositories/types';
import {
  type ReportAiSettings,
  selectEligibleReportImageAttachments,
} from '../utils/reportAiSettings';
import { REPORT_IDENTITY_MAX_SOURCES, REPORT_IDENTITY_TEXT_MAX_LENGTH } from './GPTService';
import { IReportCandidateService } from './ReportCandidateService';
import { metadataToRecord } from '../utils/metadataRecord';

type StoredSource = ReportAnalysisMetadata['sources'][string];

interface EvidenceRequest {
  intake: ReportIntake;
  analysis: ReportAnalysisMetadata;
  guild: Guild;
  evidence: ReportIntakeEvidence[];
  settings: ReportAiSettings;
  signal: AbortSignal;
  candidateService: IReportCandidateService;
}

interface SourceBatch {
  sources: ReportEvidenceSource[];
  budgetExcluded: Set<string>;
  unavailableSource: boolean;
}

function matchesStoredSource(
  current: Message,
  messageId: string,
  source: StoredSource,
  intake: ReportIntake
): boolean {
  if (!(
    current.id === messageId &&
    current.guildId === intake.server_id &&
    current.channelId === source.sourceChannelId &&
    current.author.id === source.sourceAuthorId
  ))
    return false;
  const batch = buildReportEvidenceBatch(current, intake, 'upsert');
  return (
    batch.sourceVersion === source.sourceVersion &&
    batch.sourceFingerprint === source.sourceFingerprint
  );
}

async function currentMessage(
  { intake, guild, signal }: EvidenceRequest,
  messageId: string,
  source: StoredSource
): Promise<Message | null> {
  if (source.availability !== 'available' || source.sourceChannelId !== intake.thread_id)
    return null;
  try {
    signal.throwIfAborted();
    const channel = await awaitReportLookup(guild.channels.fetch(source.sourceChannelId), signal);
    signal.throwIfAborted();
    if (
      !channel?.isThread() ||
      channel.id !== intake.thread_id ||
      channel.guildId !== intake.server_id
    )
      return null;
    const current = await awaitReportLookup(
      channel.messages.fetch({ message: messageId, force: true, cache: false }),
      signal
    );
    signal.throwIfAborted();
    return matchesStoredSource(current, messageId, source, intake) ? current : null;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

function attachTextAnchors(
  prepared: ReportEvidenceSource,
  { intake, candidateService }: EvidenceRequest
): void {
  const { ref } = prepared;
  if (prepared.content.kind !== 'text') return;
  const text = prepared.content.text.trim();
  const clues = candidateService.extractCandidateSignals(text);
  const ids = [...new Set([...clues.mentions, ...clues.explicitUserIds])].filter(
    (id) => id !== intake.reporter_id
  );
  const soleAnchor =
    /^(?:<@!?\d{17,20}>|\d{17,20})$/u.test(text) ||
    clues.messageLinks.some((link) => link.guildId === intake.server_id && link.url === text);
  if (soleAnchor && (ids.length || clues.messageLinks.length))
    prepared.anchors = [
      {
        subjectId: `anchor:${ref.evidenceId}`,
        role: 'target',
        readability: 'clear',
        sourceRefs: [ref],
        userIds: ids,
        messageLinks: clues.messageLinks.map((link) => link.url),
        usernames: [],
        displayNames: [],
        uncertainty: [],
      },
    ];
}

function prepareSource(
  request: EvidenceRequest,
  row: ReportIntakeEvidence,
  ref: ReportEvidenceRef,
  message: Message | null,
  selectedImages: ReadonlySet<string | undefined>,
  budgetExcluded: Set<string>
): ReportEvidenceSource {
  if (!message) return { ref, content: { kind: 'unavailable', reason: 'evidence_unavailable' } };
  const { settings } = request;
  const prepared = prepareReportEvidenceSource({
    message,
    ref,
    settings,
    attachmentId: row.attachment_id ?? undefined,
  });
  if (prepared.content.kind === 'image' && !selectedImages.has(row.attachment_id ?? undefined))
    prepared.content = { kind: 'unavailable', reason: 'excluded' };
  if (
    prepared.content.kind === 'unavailable' &&
    prepared.content.reason === 'excluded' &&
    settings.enabled &&
    settings.analyzeImages &&
    ref.kind === 'image'
  )
    budgetExcluded.add(ref.evidenceId);
  attachTextAnchors(prepared, request);
  return prepared;
}

function evidenceReference(
  row: ReportIntakeEvidence,
  source: StoredSource,
  messageId: string,
  reporterId: string
): ReportEvidenceRef {
  return {
    evidenceId: row.id,
    messageId,
    sourceVersion: source.sourceVersion,
    role: source.sourceAuthorId === reporterId ? 'reporter' : 'staff',
    kind: row.kind === ReportIntakeEvidenceKind.SCREENSHOT ? 'image' : 'text',
  };
}

export async function readStagedEvidence(request: EvidenceRequest): Promise<SourceBatch> {
  const { intake, settings, analysis, evidence } = request;
  const budgetExcluded = new Set<string>();
  const sources: ReportEvidenceSource[] = [];
  let imagesLeft = settings.maxImages;
  let unavailableSource = false;
  for (const [messageId, source] of Object.entries(analysis.sources)) {
    if (source.operation === 'delete') continue;
    const rows = evidence.filter(
      (row) =>
        row.source_message_id === messageId &&
        metadataToRecord(row.metadata).sourceVersion === source.sourceVersion &&
        metadataToRecord(row.metadata).sourceFingerprint === source.sourceFingerprint
    );
    const message = await currentMessage(request, messageId, source);
    const selectedImages = new Set(
      message
        ? selectEligibleReportImageAttachments(messageAttachmentsToReportMetadata(message), {
            ...settings,
            maxImages: imagesLeft,
          }).map((attachment) => attachment.id)
        : []
    );
    imagesLeft -= selectedImages.size;
    for (const row of rows) {
      const ref = evidenceReference(row, source, messageId, intake.reporter_id);
      sources.push(prepareSource(request, row, ref, message, selectedImages, budgetExcluded));
    }
    if (!rows.length) unavailableSource = true;
  }
  // Unversioned evidence cannot borrow authorization from a different saved source.
  for (const row of evidence.filter(
    (row) =>
      !row.source_message_id ||
      !Object.prototype.hasOwnProperty.call(analysis.sources, row.source_message_id)
  ))
    sources.push({
      ref: {
        evidenceId: row.id,
        messageId: row.source_message_id ?? row.id,
        sourceVersion: 0,
        role: 'reporter',
        kind: row.kind === ReportIntakeEvidenceKind.SCREENSHOT ? 'image' : 'text',
      },
      content: { kind: 'unavailable', reason: 'evidence_unavailable' },
    });
  return { sources, budgetExcluded, unavailableSource };
}

export function hasMissingEvidence({ sources, unavailableSource }: SourceBatch): boolean {
  return (
    !sources.length ||
    unavailableSource ||
    sources.some(
      (source) =>
        source.content.kind === 'unavailable' && source.content.reason === 'evidence_unavailable'
    )
  );
}

export function applySourceBudget({
  sources,
  budgetExcluded,
}: SourceBatch): ReportEvidenceSource[] {
  let includedCount = 0;
  for (const source of sources) {
    if (source.content.kind === 'unavailable') continue;
    if (
      (source.content.kind === 'text' &&
        source.content.text.length > REPORT_IDENTITY_TEXT_MAX_LENGTH) ||
      includedCount >= REPORT_IDENTITY_MAX_SOURCES
    ) {
      budgetExcluded.add(source.ref.evidenceId);
      source.content = { kind: 'unavailable', reason: 'excluded' };
    } else includedCount++;
  }
  return sources.filter((source) => source.content.kind !== 'unavailable');
}
