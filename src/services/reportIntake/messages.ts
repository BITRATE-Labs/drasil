import { metadataToRecord } from '../../utils/metadataRecord';
import { type ReportAnalysisMetadata, projectReportIntakeState } from '@drasil/application';
import { createHash } from 'node:crypto';
import { getReportIntakeSettings } from '../../utils/reportIntakeSettings';
import { canModerateReportIntake } from '../../utils/reportIntakeStaffAuthorization';
import { buildReportEvidenceBatch } from '../../utils/reportIntakeEvidence';
import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import { Message, type PartialMessage } from 'discord.js';
import {
  ReportIntake,
  ReportIntakeEvidenceKind,
  ReportIntakeStatus,
} from '../../repositories/types';
import { getReportAiSettings, ReportAttachmentMetadata } from '../../utils/reportAiSettings';
import { selectEligibleMessageReportImageAttachments } from '../../utils/reportAttachments';
import { type CandidateSignalSummary, ReportCandidate } from '../ReportCandidateService';
import type { ReportIntakeDependencies } from './dependencies';
import type { OpenReportIntakeInput } from './contracts';
import {
  retireConfirmationPrompts,
  mergeCandidateSuggestions,
  sendCandidateConfirmationPrompt,
  finishConfirmationPrompt,
} from './prompts';
import { getReportConfirmationMessageIds } from './presentation';
import { hasMessageSend, archiveClosedThread } from './values';
import { REPORT_INTAKE_STATE_WRITE_ATTEMPTS, isOpenIntakeStatus } from './closeout';

const REPORT_INTAKE_CLOSE_COMMANDS = new Set(['close report', 'cancel report', 'close intake']);

export const REPORT_INTAKE_REASON_TEXT_MAX_LENGTH = 1000;

export async function openIntakeFromThread(
  deps: ReportIntakeDependencies,
  input: OpenReportIntakeInput
): Promise<ReportIntake> {
  await deps.serverRepository.getOrCreateServer(input.serverId);
  await deps.userRepository.getOrCreateUser(
    input.reporter.id,
    input.reporter.user.username,
    input.reporter.user.createdAt
  );
  await deps.serverMemberRepository.getOrCreateMember(
    input.serverId,
    input.reporter.id,
    input.reporter.joinedAt ?? undefined
  );

  const config = await deps.configService.getServerConfig(input.serverId);
  return deps.reportIntakeRepository.create({
    serverId: input.serverId,
    reporterId: input.reporter.id,
    threadId: input.threadId,
    status: ReportIntakeStatus.COLLECTING_EVIDENCE,
    metadata: {
      source: 'report_button',
      ...(getReportIntakeSettings(config.settings).stagedEnabled
        ? { workflow: 'staged', reporter_presentation: { nextDueAt: new Date().toISOString() } }
        : {}),
      intake_channel_id: input.channelId,
      opened_at: new Date().toISOString(),
    },
  });
}

export async function findOpenIntakeForReporter(
  deps: ReportIntakeDependencies,
  input: {
    serverId: string;
    reporterId: string;
  }
): Promise<ReportIntake | null> {
  return deps.reportIntakeRepository.findOpenByReporterAndServer(input.serverId, input.reporterId);
}

export async function findIntakeById(
  deps: ReportIntakeDependencies,
  intakeId: string
): Promise<ReportIntake | null> {
  return deps.reportIntakeRepository.findById(intakeId);
}

export async function handleThreadMessage(
  deps: ReportIntakeDependencies,
  message: Message
): Promise<boolean> {
  if (!message.guild || !message.channel.isThread()) {
    return false;
  }

  const config = await deps.configService.getServerConfig(message.guild.id);
  const existing = await deps.reportIntakeRepository.findByThreadId(message.channel.id);
  if (
    getReportIntakeSettings(config.settings).stagedEnabled ||
    (existing && projectReportIntakeState(existing).staged)
  ) {
    const intake = existing;
    if (!intake || intake.server_id !== message.guild.id) return false;
    const sources = processingMetadata(intake).analysis.sources;
    if (
      Object.prototype.hasOwnProperty.call(sources, message.id) &&
      sources[message.id].availability === 'unavailable'
    )
      return deps.actions.handleThreadMessageUpdate(message);
    return recordStagedEvidence(deps, intake, message, true);
  }
  const intake = await deps.reportIntakeRepository.findOpenByThreadId(message.channel.id);
  if (!intake) return false;

  await recordMessageEvidence(deps, intake, message);
  if (message.author.id === intake.reporter_id && !isReporterCloseCommand(message.content)) {
    await deps.moderationQueueService
      ?.recordReportThreadAttention(intake, message)
      .catch((error) => {
        console.warn(
          `[ReportIntake] Failed to queue report-thread attention for intake ${intake.id}`,
          error
        );
      });
  }
  return true;
}

async function stagedThreadSource(
  deps: ReportIntakeDependencies,
  guildId: string,
  threadId: string,
  messageId: string
): Promise<{
  intake: ReportIntake;
  source: ReportAnalysisMetadata['sources'][string] | undefined;
} | null> {
  const config = await deps.configService.getServerConfig(guildId);
  const intake = await deps.reportIntakeRepository.findByThreadId(threadId);
  if (
    !getReportIntakeSettings(config.settings).stagedEnabled &&
    (!intake || !projectReportIntakeState(intake).staged)
  )
    return null;
  if (!intake || intake.server_id !== guildId) return null;
  const sources = processingMetadata(intake).analysis.sources;
  const source = Object.prototype.hasOwnProperty.call(sources, messageId)
    ? sources[messageId]
    : undefined;
  return { intake, source };
}

export async function handleThreadMessageUpdate(
  deps: ReportIntakeDependencies,
  message: Message | PartialMessage
): Promise<boolean> {
  if (!message.guild || !message.channel.isThread()) return false;
  const context = await stagedThreadSource(deps, message.guild.id, message.channel.id, message.id);
  if (!context) return false;
  const { intake, source } = context;
  const current = await message.fetch(true).catch(() => null);
  if (current) {
    if (
      current.id !== message.id ||
      current.channelId !== message.channel.id ||
      current.guildId !== intake.server_id
    )
      return true;
    return recordStagedEvidence(
      deps,
      intake,
      current,
      false,
      source?.availabilityFailureToken ?? undefined
    );
  }
  if (source && source.operation !== 'delete' && source.sourceChannelId === message.channel.id) {
    await deps.reportIntakeRepository.recordEvidenceBatch({
      ...source,
      intakeId: intake.id,
      sourceMessageId: message.id,
      observedAt: new Date(),
      editedAt: source.editedAt ? new Date(source.editedAt) : null,
      availability: 'unavailable',
      evidence: [],
    });
    await retireConfirmationPrompts(deps, intake, getReportConfirmationMessageIds(intake));
  }
  return true;
}

export async function handleThreadMessageDelete(
  deps: ReportIntakeDependencies,
  input: {
    guildId: string;
    threadId: string;
    messageId: string;
  }
): Promise<boolean> {
  const context = await stagedThreadSource(deps, input.guildId, input.threadId, input.messageId);
  if (!context) return false;
  const { intake, source } = context;
  if (source && source.sourceChannelId !== input.threadId) return true;
  const result = await deps.reportIntakeRepository.recordEvidenceBatch({
    intakeId: intake.id,
    sourceMessageId: input.messageId,
    sourceChannelId: input.threadId,
    sourceAuthorId: source?.sourceAuthorId ?? null,
    sourceVersion: source?.sourceVersion ?? 0,
    sourceFingerprint:
      source?.sourceFingerprint ?? createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    operation: 'delete',
    observedAt: new Date(),
    editedAt: source?.editedAt ? new Date(source.editedAt) : null,
    evidence: [],
  });
  if (result === 'recorded') {
    const current = await deps.reportIntakeRepository.findById(intake.id);
    // Unknown-source tombstones preserve the current confirmation's evidence revision.
    if (current && current.evidence_revision > intake.evidence_revision)
      await retireConfirmationPrompts(deps, intake, getReportConfirmationMessageIds(intake));
  }
  return true;
}

async function recordStagedEvidence(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  message: Message,
  allowClose: boolean,
  recoveryToken?: string
): Promise<boolean> {
  if (!message.guild || message.author.bot || message.system) return true;
  if (
    message.author.id !== intake.reporter_id &&
    !(await canModerateReportIntake(message.guild, message.author.id, deps.configService))
  )
    return true;
  if (isReporterCloseCommand(message.content)) {
    if (allowClose && message.author.id === intake.reporter_id) {
      await closeReportFromMessage(deps, message, 'staged');
    }
    return true;
  }
  const result = await deps.reportIntakeRepository.recordEvidenceBatch({
    ...buildReportEvidenceBatch(message, intake, 'upsert'),
    recoveryToken,
  });
  if (result === 'recorded') {
    await retireConfirmationPrompts(deps, intake, getReportConfirmationMessageIds(intake));
    await deps.reporterPresentation
      ?.reconcile(intake.id)
      .catch((error) => console.warn('Report card update pending:', error));
  }
  return true;
}

async function collectMessageEvidence(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  message: Message
): Promise<{
  isReporterMessage: boolean;
  trimmedContent: string;
  signals: CandidateSignalSummary;
  candidates: ReportCandidate[];
  now: Date;
}> {
  const isReporterMessage = message.author.id === intake.reporter_id;
  const trimmedContent = message.content.trim();

  if (trimmedContent) {
    await deps.reportIntakeRepository.addEvidence({
      intakeId: intake.id,
      kind: isReporterMessage
        ? ReportIntakeEvidenceKind.REPORTER_TEXT
        : ReportIntakeEvidenceKind.ADMIN_NOTE,
      sourceMessageId: message.id,
      sourceChannelId: message.channelId,
      content: trimmedContent,
      metadata: { author_id: message.author.id },
    });
  }

  const signals = isReporterMessage
    ? deps.candidateService.extractCandidateSignals(trimmedContent)
    : { mentions: [], explicitUserIds: [], messageLinks: [] };
  for (const link of signals.messageLinks) {
    await deps.reportIntakeRepository.addEvidence({
      intakeId: intake.id,
      kind: ReportIntakeEvidenceKind.MESSAGE_LINK,
      sourceMessageId: message.id,
      sourceChannelId: message.channelId,
      content: link.url,
      metadata: {
        author_id: message.author.id,
        guild_id: link.guildId,
        channel_id: link.channelId,
        message_id: link.messageId,
      },
    });
  }

  const eligibleImages = isReporterMessage
    ? await selectEligibleImageAttachments(deps, intake.server_id, message)
    : [];
  for (const attachment of eligibleImages) {
    await deps.reportIntakeRepository.addEvidence({
      intakeId: intake.id,
      kind: ReportIntakeEvidenceKind.SCREENSHOT,
      sourceMessageId: message.id,
      sourceChannelId: message.channelId,
      attachmentId: attachment.id ?? null,
      metadata: { ...attachment, author_id: message.author.id },
    });
  }

  const candidates = isReporterMessage
    ? await deps.candidateService.resolvePlatformBackedCandidates(message)
    : [];
  const now = new Date();
  return { isReporterMessage, trimmedContent, signals, candidates, now };
}

async function closeReportFromMessage(
  deps: ReportIntakeDependencies,
  message: Message,
  workflow: 'staged' | 'legacy' = 'legacy'
): Promise<void> {
  const result = await deps.actions.closeIntakeForThread({
    threadId: message.channel.id,
    closedById: message.author.id,
  });
  if (hasMessageSend(message.channel)) {
    const sent = message.channel.send({
      content: result.message,
      components: [],
      allowedMentions: { parse: [] },
    });
    if (workflow === 'staged') await sent;
    else
      await sent.catch((error: unknown) => {
        console.error(`Failed to post report closeout for thread ${message.channel.id}:`, error);
      });
  }
  if (result.shouldArchiveThread) await archiveClosedThread(message.channel);
}

async function persistMessageSuggestions(
  deps: ReportIntakeDependencies,
  current: ReportIntake,
  message: Message,
  evidence: Awaited<ReturnType<typeof collectMessageEvidence>>
): Promise<ReportIntake | null> {
  const { signals, candidates, now, isReporterMessage } = evidence;
  const metadata = metadataToRecord(current.metadata);
  const candidateSuggestions = mergeCandidateSuggestions(metadata, candidates);
  const nextMetadata = {
    ...metadata,
    last_evidence_message_id: message.id,
    last_evidence_author_id: message.author.id,
    last_evidence_recorded_at: now.toISOString(),
    ...(isReporterMessage ? { candidate_signals: signals } : {}),
    candidate_suggestions: candidateSuggestions,
  };
  const prompt =
    isReporterMessage && candidateSuggestions.length > 0
      ? await sendCandidateConfirmationPrompt(current, message, candidateSuggestions)
      : null;
  let persisted: ReportIntake | null;
  try {
    persisted = await deps.reportIntakeRepository.updateIfCurrent(current, {
      status: resolveNextStatus(current.status, candidateSuggestions.length),
      metadata: { ...nextMetadata, ...prompt?.metadata },
    });
  } catch (error) {
    await finishConfirmationPrompt(deps, current, prompt, null);
    throw error;
  }
  await finishConfirmationPrompt(deps, current, prompt, persisted);
  return persisted;
}

async function recordMessageEvidence(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  message: Message
): Promise<void> {
  const evidence = await collectMessageEvidence(deps, intake, message);
  const { isReporterMessage, trimmedContent, candidates } = evidence;
  if (isReporterMessage && isReporterCloseCommand(trimmedContent)) {
    await closeReportFromMessage(deps, message);
    return;
  }
  let current: ReportIntake | null = intake;
  for (let attempt = 0; attempt < REPORT_INTAKE_STATE_WRITE_ATTEMPTS; attempt++) {
    if (!current || current.confirmed_target_user_id || !isOpenIntakeStatus(current.status)) return;
    const persisted = await persistMessageSuggestions(deps, current, message, evidence);
    if (persisted) return;
    if (attempt + 1 < REPORT_INTAKE_STATE_WRITE_ATTEMPTS)
      current = await deps.reportIntakeRepository.findById(intake.id);
  }
  if (isReporterMessage && candidates.length)
    await reportUnavailableConfirmation(deps, intake, message, candidates);
}

export async function reportUnavailableConfirmation(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  message: Message,
  candidates: ReportCandidate[]
): Promise<void> {
  const current = await deps.reportIntakeRepository.findById(intake.id);
  if (
    !current ||
    current.confirmed_target_user_id ||
    !isOpenIntakeStatus(current.status) ||
    !mergeCandidateSuggestions(metadataToRecord(current.metadata), candidates).length ||
    !hasMessageSend(message.channel)
  )
    return;
  await message.channel
    .send({
      content:
        "Drasil couldn't prepare the confirmation buttons. Please ask a moderator to review this thread.",
      components: [],
      allowedMentions: { parse: [] },
    })
    .catch((error: unknown) => {
      console.warn('Failed to deliver unavailable report confirmation notice:', error);
    });
}

async function selectEligibleImageAttachments(
  deps: ReportIntakeDependencies,
  serverId: string,
  message: Message
): Promise<ReportAttachmentMetadata[]> {
  if (message.attachments.size === 0) {
    return [];
  }

  const serverConfig = await deps.configService.getServerConfig(serverId);
  return selectEligibleMessageReportImageAttachments(
    message,
    getReportAiSettings(serverConfig.settings)
  );
}

export function resolveNextStatus(
  currentStatus: ReportIntakeStatus,
  candidateCount: number
): ReportIntakeStatus {
  if (currentStatus !== ReportIntakeStatus.COLLECTING_EVIDENCE) {
    return currentStatus;
  }

  return candidateCount > 0
    ? ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION
    : ReportIntakeStatus.COLLECTING_EVIDENCE;
}

function isReporterCloseCommand(content: string): boolean {
  return REPORT_INTAKE_CLOSE_COMMANDS.has(content.trim().toLowerCase());
}
