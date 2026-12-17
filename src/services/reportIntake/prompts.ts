import { metadataToRecord } from '../../utils/metadataRecord';
import { formatReportIdentity } from '../../utils/reportIdentityPresentation';
import { projectReportIntakeState, isRetryableReportSubmission } from '@drasil/application';
import { withObservation, recordObservation } from '../../observability/langfuse';
import { createHash } from 'node:crypto';
import { getReportIntakeSettings } from '../../utils/reportIntakeSettings';
import { ownsPresentation, processingMetadata } from '../../repositories/reportIntakeProcessing';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, Message } from 'discord.js';
import {
  ReportIntake,
  ReportPresentationClaim,
  ReportIntakeStatus,
} from '../../repositories/types';
import { IReportCandidateService, ReportCandidate } from '../ReportCandidateService';
import type { ReportIntakeDependencies } from './dependencies';
import type { ConfirmationPrompt } from './contracts';
import {
  sameStringArray,
  hasMessageSend,
  isEditablePrompt,
  readStringArray,
  isReportCandidate,
} from './values';

const REPORT_INTAKE_MAX_CONFIRMATION_BUTTONS = 5;

export const REPORT_INTAKE_CONFIRM_CUSTOM_ID_PREFIX = 'report_intake_confirm';

export const REPORT_INTAKE_REJECT_CUSTOM_ID_PREFIX = 'report_intake_reject';

export function getReportConfirmationUnavailableMessage(intake: ReportIntake): string | null {
  if (intake.status === ReportIntakeStatus.SUBMITTED)
    return 'This report has already been submitted.';
  if (
    intake.status !== ReportIntakeStatus.COLLECTING_EVIDENCE &&
    intake.status !== ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION &&
    intake.status !== ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION
  )
    return 'This report is closed.';
  if (isRetryableReportSubmission(projectReportIntakeState(intake))) return null;
  if (intake.confirmed_target_user_id)
    return 'A person is already selected. Submission is not confirmed. No second report was submitted.';
  if (intake.status === ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION)
    return 'This report is waiting for a moderator.';
  return intake.status === ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION
    ? null
    : 'Use the latest confirmation message in this thread.';
}

export async function canPublishSavedConfirmation(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  claim?: ReportPresentationClaim
): Promise<boolean> {
  if (
    (claim && !ownsPresentation(intake, claim, new Date())) ||
    intake.closed_at ||
    intake.confirmed_target_user_id ||
    intake.status !== ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION ||
    intake.evidence_revision !== intake.analysis_revision ||
    !intake.analysis_due_at ||
    intake.analysis_due_at <= new Date()
  )
    return false;
  const config = await deps.configService.getServerConfig(intake.server_id, {
    forceRefresh: true,
    failOnReadError: true,
  });
  return (
    getReportIntakeSettings(config.settings).stagedEnabled &&
    processingMetadata(intake).analysis.handoff.state === 'none'
  );
}

export async function sendCandidateConfirmationPrompt(
  intake: ReportIntake,
  message: Message,
  candidates: Awaited<ReturnType<IReportCandidateService['resolvePlatformBackedCandidates']>>
): Promise<ConfirmationPrompt | null> {
  return withObservation(
    'send-confirmation',
    'tool',
    async (): Promise<ConfirmationPrompt | null> => {
      const eligibleCandidates = candidates.filter(
        (candidate) => candidate.discordUserId !== intake.reporter_id
      );
      const visibleCandidates = eligibleCandidates.slice(0, REPORT_INTAKE_MAX_CONFIRMATION_BUTTONS);
      const candidateIds = visibleCandidates.map((candidate) => candidate.discordUserId);
      if (candidateIds.length === 0) {
        recordObservation('tool', {
          output: { confirmation_sent: false, reason: 'no_visible_candidates' },
        });
        return null;
      }

      const metadata = metadataToRecord(intake.metadata);
      if (
        typeof metadata.last_confirmation_prompt_message_id === 'string' &&
        sameStringArray(metadata.last_confirmation_prompt_candidate_ids, candidateIds) &&
        (metadata.last_confirmation_prompt_revision === undefined ||
          metadata.last_confirmation_prompt_revision === intake.evidence_revision)
      ) {
        recordObservation('tool', {
          output: { confirmation_sent: false, reason: 'unchanged_candidates' },
        });
        return null;
      }

      if (!hasMessageSend(message.channel)) {
        recordObservation('tool', {
          output: { confirmation_sent: false, reason: 'channel_unavailable' },
          level: 'WARNING',
          statusMessage: 'channel_unavailable',
        });
        return null;
      }

      const promptToken = createPromptToken(candidateIds);
      const components = candidateConfirmationControls(intake.id, candidateIds, promptToken, true);

      const sent = await message.channel.send({
        content: buildCandidateConfirmationMessage(visibleCandidates, eligibleCandidates.length),
        components,
        allowedMentions: { parse: [] },
      });

      if (!isEditablePrompt(sent)) throw new Error('Confirmation message could not be tracked');

      recordObservation('tool', {
        output: { confirmation_sent: true, visible_candidate_count: candidateIds.length },
      });
      return {
        message: sent,
        channel: message.channel,
        components: components.map((row) =>
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            row.components.map((button) => ButtonBuilder.from(button).setDisabled(false))
          )
        ),
        metadata: {
          confirmation_prompt_message_ids: [
            ...new Set([...readStringArray(metadata.confirmation_prompt_message_ids), sent.id]),
          ],
          last_confirmation_prompt_message_id: sent.id,
          last_confirmation_prompt_candidate_ids: candidateIds,
          last_confirmation_prompt_token: promptToken,
          last_confirmation_prompt_at: new Date().toISOString(),
          confirmation_prompt_candidate_ids_by_token: {
            ...metadataToRecord(metadata.confirmation_prompt_candidate_ids_by_token),
            [promptToken]: candidateIds,
          },
        },
      };
    }
  );
}

export function candidateConfirmationControls(
  intakeId: string,
  candidateIds: string[],
  token: string,
  disabled: boolean
): ActionRowBuilder<ButtonBuilder>[] {
  const buttons = candidateIds.map((id, index) =>
    new ButtonBuilder()
      .setCustomId(`${REPORT_INTAKE_CONFIRM_CUSTOM_ID_PREFIX}:${intakeId}:${id}`)
      .setLabel(candidateIds.length === 1 ? 'Submit report' : `Report ${index + 1}`)
      .setStyle(ButtonStyle.Primary)
      .setDisabled(disabled)
  );
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(buttons),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${REPORT_INTAKE_REJECT_CUSTOM_ID_PREFIX}:${intakeId}:${token}`)
        .setLabel(candidateIds.length === 1 ? 'Different person' : 'None of these')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled)
    ),
  ];
}

export async function retireConfirmationPrompts(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  ids: readonly string[]
): Promise<void> {
  if (ids.length)
    await deps.threadManager
      .retireReportConfirmationPrompts(intake, ids)
      .catch((error: unknown) => console.warn('Failed to retire report confirmations:', error));
}

async function currentConfirmation(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  prompt: ConfirmationPrompt,
  persisted: ReportIntake,
  phase: 'beforeEnable' | 'afterEnable',
  claim?: ReportPresentationClaim
): Promise<ReportIntake | null> {
  const current = await deps.reportIntakeRepository.findById(intake.id);
  if (
    !current ||
    current.status !== ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION ||
    current.confirmed_target_user_id ||
    (phase === 'beforeEnable' && current.closed_at) ||
    metadataToRecord(current.metadata).last_confirmation_prompt_message_id !== prompt.message.id ||
    (metadataToRecord(persisted.metadata).last_confirmation_prompt_revision !== undefined &&
      (current.evidence_revision !== intake.evidence_revision ||
        !(await canPublishSavedConfirmation(deps, current, claim))))
  ) {
    return null;
  }
  return current;
}

export async function finishConfirmationPrompt(
  deps: ReportIntakeDependencies,
  intake: ReportIntake,
  prompt: ConfirmationPrompt | null,
  persisted: ReportIntake | null,
  claim?: ReportPresentationClaim
): Promise<boolean> {
  if (!prompt) return Boolean(persisted);
  const removeControls = async (): Promise<void> => {
    await prompt.message
      .edit({ components: [] })
      .catch((error: unknown) =>
        console.warn(`Failed to retire unpublished report prompt ${prompt.message.id}:`, error)
      );
  };
  if (!persisted) {
    await removeControls();
    return false;
  }
  if (!(await currentConfirmation(deps, intake, prompt, persisted, 'beforeEnable', claim))) {
    await removeControls();
    return false;
  }
  try {
    await prompt.message.edit({ components: prompt.components });
  } catch (error) {
    console.warn(`Failed to enable report confirmation ${prompt.message.id}:`, error);
    await removeControls();
    if (persisted.thread_id) {
      await prompt.channel
        .send({
          content:
            "Drasil couldn't enable the confirmation buttons. Please ask a moderator to review this thread.",
          components: [],
          allowedMentions: { parse: [] },
        })
        .catch((sendError: unknown) =>
          console.warn('Failed to report unavailable confirmation:', sendError)
        );
    }
    return false;
  }
  const current = await currentConfirmation(deps, intake, prompt, persisted, 'afterEnable', claim);
  if (!current) {
    await removeControls();
    return false;
  }
  const oldIds = readStringArray(
    metadataToRecord(intake.metadata).confirmation_prompt_message_ids
  ).filter((id) => id !== prompt.message.id);
  if (oldIds.length)
    await deps.threadManager
      .retireReportConfirmationPrompts(current, oldIds)
      .catch((error: unknown) =>
        console.warn('Failed to retire replaced report confirmations:', error)
      );
  return true;
}

function buildCandidateConfirmationMessage(
  visibleCandidates: Awaited<
    ReturnType<IReportCandidateService['resolvePlatformBackedCandidates']>
  >,
  totalCandidateCount: number
): string {
  const hasSingleCandidate = visibleCandidates.length === 1;
  const lines = [
    hasSingleCandidate ? 'Report this person?' : 'Who do you want to report?',
    '',
    ...visibleCandidates.map((candidate, index) =>
      formatCandidateLine(candidate, hasSingleCandidate ? undefined : index + 1)
    ),
  ];

  if (totalCandidateCount > REPORT_INTAKE_MAX_CONFIRMATION_BUTTONS) {
    lines.push(
      '',
      `Showing ${REPORT_INTAKE_MAX_CONFIRMATION_BUTTONS} of ${totalCandidateCount} matches. If the person isn't listed, add their username, user ID, or a message link.`
    );
  }

  return lines.join('\n');
}

function formatCandidateLine(candidate: ReportCandidate, index?: number): string {
  return `${index === undefined ? '' : `${index}. `}${formatReportIdentity(candidate)}`;
}

export function confirmationUnavailableMessage(intake: ReportIntake): string {
  return (
    getReportConfirmationUnavailableMessage(intake) ??
    'Use the latest confirmation message in this thread.'
  );
}

function createPromptToken(candidateIds: string[]): string {
  return createHash('sha256').update(candidateIds.join('\0')).digest('base64url').slice(0, 16);
}

export function hasSuggestedCandidate(
  metadata: Record<string, unknown>,
  targetUserId: string
): boolean {
  return getCandidateSuggestions(metadata).some(
    (candidate) => candidate.discordUserId === targetUserId
  );
}

export function getCandidateSuggestions(metadata: Record<string, unknown>): ReportCandidate[] {
  const suggestions = metadata.candidate_suggestions;
  if (!Array.isArray(suggestions)) {
    return [];
  }

  return suggestions.filter(isReportCandidate);
}

export function mergeCandidateSuggestions(
  metadata: Record<string, unknown>,
  candidates: ReportCandidate[]
): ReportCandidate[] {
  const merged = new Map<string, ReportCandidate>();
  const rejectedCandidateIds = new Set(readStringArray(metadata.rejected_candidate_ids));
  for (const candidate of getCandidateSuggestions(metadata)) {
    if (rejectedCandidateIds.has(candidate.discordUserId)) {
      continue;
    }
    merged.set(candidate.discordUserId, candidate);
  }

  for (const candidate of candidates) {
    if (rejectedCandidateIds.has(candidate.discordUserId)) {
      continue;
    }
    merged.set(candidate.discordUserId, candidate);
  }

  return Array.from(merged.values());
}
