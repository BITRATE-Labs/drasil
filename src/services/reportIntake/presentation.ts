import { currentBotUser } from '../../utils/discordUserIdentity';
import { metadataToRecord } from '../../utils/metadataRecord';
import { reportAnalysisMetadataSchema } from '@drasil/application';
import { createHash } from 'node:crypto';
import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import { Message } from 'discord.js';
import { ReportIntake, ReportPresentationClaim } from '../../repositories/types';
import { ReportCandidate } from '../ReportCandidateService';
import { readStringArray, hasMessageSend } from './values';
import type { ReportIntakeDependencies } from './dependencies';
import {
  canPublishSavedConfirmation,
  finishConfirmationPrompt,
  candidateConfirmationControls,
  sendCandidateConfirmationPrompt,
} from './prompts';

export function getReportConfirmationMessageIds(
  intake: ReportIntake,
  clickedId?: string
): string[] {
  return [
    ...new Set([
      ...readStringArray(metadataToRecord(intake.metadata).confirmation_prompt_message_ids),
      ...readStringArray([metadataToRecord(intake.metadata).last_confirmation_prompt_message_id]),
      ...(clickedId ? [clickedId] : []),
    ]),
  ];
}

export function resolveReportHandoff(
  intake: ReportIntake,
  actorId: string,
  at: Date
): Record<string, unknown> {
  const metadata = metadataToRecord(intake.metadata);
  const parsed = reportAnalysisMetadataSchema.safeParse(metadata.analysis);
  if (!parsed.success || parsed.data.handoff.state === 'none') return metadata;
  const analysis = parsed.data;
  return {
    ...metadata,
    analysis: {
      ...analysis,
      handoff: {
        ...analysis.handoff,
        state: 'resolved',
        resolvedBy: actorId,
        resolvedAt: at.toISOString(),
        nextDueAt: null,
      },
      ...(analysis.presentation
        ? { presentation: { ...analysis.presentation, nextDueAt: null, lease: null } }
        : {}),
    },
  };
}

export function reportCloseVersion(before: ReportIntake, closed: ReportIntake): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        [before, closed].map((intake) => [
          intake.id,
          intake.status,
          intake.closed_at,
          intake.evidence_revision,
          intake.confirmed_target_user_id,
          intake.metadata,
        ])
      )
    )
    .digest('hex');
}

export async function refreshPresentation(
  deps: ReportIntakeDependencies,
  intakeId: string
): Promise<void> {
  await deps.reporterPresentation?.reconcile(intakeId);
}

export async function publishSavedConfirmation(
  deps: ReportIntakeDependencies,
  intakeId: string,
  message: Message,
  claim?: ReportPresentationClaim
): Promise<boolean> {
  const intake = await deps.reportIntakeRepository.findById(intakeId);
  if (!intake || !(await canPublishSavedConfirmation(deps, intake, claim))) return false;
  if (deps.reporterPresentation) {
    if (!claim) return deps.reporterPresentation.reconcile(intakeId);
    await deps.reporterPresentation.presentClaim(claim);
    return true;
  }
  const { analysis, metadata } = processingMetadata(intake);
  if (analysis.outcome?.kind !== 'confirm') return false;
  const candidate: ReportCandidate = {
    ...analysis.outcome.candidate,
    matchReasons: [],
    confidence: 1,
    ambiguityNotes: [],
    platformBackedEvidence: [],
    confirmationRequired: true,
  };
  if (
    metadata.last_confirmation_prompt_revision === intake.evidence_revision &&
    typeof metadata.last_confirmation_prompt_message_id === 'string'
  ) {
    const sent = await message.channel.messages.fetch(metadata.last_confirmation_prompt_message_id);
    const bot = currentBotUser(message.client);
    if (!bot || sent.author.id !== bot.id || !hasMessageSend(message.channel)) return false;
    const token = metadata.last_confirmation_prompt_token;
    if (typeof token !== 'string') return false;
    return finishConfirmationPrompt(
      deps,
      intake,
      {
        message: sent,
        channel: message.channel,
        metadata: {},
        components: candidateConfirmationControls(
          intake.id,
          [candidate.discordUserId],
          token,
          false
        ),
      },
      intake,
      claim
    );
  }
  const prompt = await sendCandidateConfirmationPrompt(intake, message, [candidate]);
  if (!prompt) return false;
  const persisted = await deps.reportIntakeRepository.updateIfCurrent(intake, {
    metadata: {
      ...metadata,
      ...prompt.metadata,
      candidate_suggestions: [candidate],
      last_confirmation_prompt_revision: intake.evidence_revision,
      last_confirmation_prompt_due_at: intake.analysis_due_at?.toISOString(),
    },
  });
  return finishConfirmationPrompt(deps, intake, prompt, persisted, claim);
}
