import { ComponentType, type Message } from 'discord.js';
import { projectReportIntakeState } from '@drasil/application';
import { presentationMetadata } from '../repositories/reportIntakeProcessing';
import { type ReportIntake } from '../repositories/types';
import {
  type ReportIntakePresentationState,
  type ReportPresentationAction,
} from '../utils/reportIntakePresentation';
import {
  readReporterPresentation,
  reportRoot,
  type ReporterPresentation,
} from '../utils/reportIntakePresentationMetadata';
import { buildReportIntakeThreadCloseCustomId } from '../utils/reportIntakeAdminActions';

type ProjectedReport = ReturnType<typeof projectReportIntakeState>;
type ReportAnalysis = ReturnType<typeof presentationMetadata>['analysis'];
export type ReportCardSlot = NonNullable<ReporterPresentation['pendingSend']>['slot'];

interface ReportCardContext {
  intake: ReportIntake;
  token: string;
  analysis: ReportAnalysis;
  state: ProjectedReport;
  actions: [ReportPresentationAction, ReportPresentationAction];
}

function submittedCard({
  analysis,
  intake,
  actions: [close, admin],
}: ReportCardContext): ReportIntakePresentationState {
  const outcome = analysis.outcome;
  const candidate =
    outcome?.kind === 'confirm'
      ? outcome.candidate
      : outcome?.candidates.find((c) => c.discordUserId === intake.confirmed_target_user_id);
  return {
    kind: 'submitted',
    targetName: candidate?.globalName || candidate?.username || 'the reported account',
    actions: [{ ...close, label: 'Close thread' }, admin],
  };
}

function submissionProgress(
  { actions, intake, token }: ReportCardContext,
  submission: NonNullable<ProjectedReport['submission']>
): ReportIntakePresentationState {
  if (submission.state === 'dispatching') return { kind: 'submitting', actions: [] };
  if (submission.state === 'unknown') return { kind: 'uncertain', actions: [] };
  if (!submission.settledAt) return { kind: 'submitting', actions: [] };
  return {
    kind: 'failed',
    actions: [
      {
        label: 'Try again',
        customId: `report_intake_confirm:${intake.id}:${submission.targetUserId}:${token}`,
        primary: true,
      },
      ...actions,
    ],
  };
}

function pendingReport({
  state,
  intake,
  analysis,
  token,
  actions,
}: ReportCardContext): ReportIntakePresentationState {
  if (
    state.status === 'needs_reporter_confirmation' &&
    intake.analysis_revision === intake.evidence_revision &&
    analysis.outcome?.kind === 'confirm' &&
    intake.analysis_due_at &&
    intake.analysis_due_at > new Date()
  ) {
    const candidate = analysis.outcome.candidate;
    const controls: ReportPresentationAction[] = [
      {
        label: 'Submit report',
        customId: `report_intake_confirm:${intake.id}:${candidate.discordUserId}:${token}`,
        primary: true,
      },
      { label: 'Not this person', customId: `report_intake_reject:${intake.id}:${token}` },
      ...actions,
    ];
    return { kind: 'confirm', candidate, actions: controls };
  }
  if (readReporterPresentation(intake)?.followupMessageId) return { kind: 'updating', actions: [] };
  return { kind: intake.evidence_revision ? 'checking' : 'start', actions };
}

export function activeReportCard(context: ReportCardContext): ReportIntakePresentationState {
  const { state, analysis, actions } = context;
  const [close, admin] = actions;
  if (state.status === 'submitted' || state.submission?.state === 'accepted')
    return submittedCard(context);
  if (state.submission) return submissionProgress(context, state.submission);
  if (state.status === 'needs_admin_confirmation') {
    return analysis.handoff.state !== 'none' && analysis.handoff.state !== 'pending'
      ? { kind: 'review', actions: [{ ...close, label: 'Close thread' }, admin] }
      : { kind: 'checking', actions };
  }
  return pendingReport(context);
}

export function reportCardTarget(
  reporter: ReporterPresentation,
  state: ReportIntakePresentationState,
  intake: ReportIntake
): { slot: ReportCardSlot; previousId: string | undefined } {
  const slot: 'openingMessageId' | 'followupMessageId' =
    reporter.followupMessageId || !['start', 'checking'].includes(state.kind)
      ? 'followupMessageId'
      : 'openingMessageId';
  const legacyId = reportRoot(intake).last_confirmation_prompt_message_id;
  const previousId =
    reporter[slot] ||
    (slot === 'followupMessageId' && typeof legacyId === 'string' ? legacyId : undefined);
  return { slot, previousId };
}

export function matchesReportCard(
  candidate: Message,
  intake: ReportIntake,
  slot: ReportCardSlot
): boolean {
  if (candidate.channelId !== intake.thread_id) return false;
  const ids = candidate.components.flatMap((row) =>
    row.type === ComponentType.ActionRow
      ? row.components.flatMap((c) => ('customId' in c && c.customId ? [c.customId] : []))
      : []
  );
  const confirmation = ids.some(
    (id) =>
      id.startsWith(`report_intake_confirm:${intake.id}:`) ||
      id.startsWith(`report_intake_reject:${intake.id}:`)
  );
  const opening =
    ids.includes(buildReportIntakeThreadCloseCustomId(intake.id)) &&
    !confirmation &&
    candidate.embeds.every(
      (e) => !e.title || ['Tell us what happened', 'Checking your report'].includes(e.title)
    );
  const receipt =
    slot === 'followupMessageId' &&
    candidate.embeds.some((e) => e.footer?.text === `Report receipt ${intake.id}`);
  return (slot === 'openingMessageId' ? opening : confirmation) || receipt;
}

export function reporterMetadata(
  intake: ReportIntake,
  reporter: ReporterPresentation,
  state: ReportIntakePresentationState,
  slot: ReportCardSlot,
  token: string,
  message: Message
): Record<string, unknown> {
  const savedReporter = { ...reporter };
  delete savedReporter.pendingSend;
  const metadata: Record<string, unknown> = {
    ...reportRoot(intake),
    reporter_presentation: { ...savedReporter, [slot]: message.id },
  };
  if (state.kind === 'confirm' || state.kind === 'failed') {
    const { analysis } = presentationMetadata(intake);
    const target =
      state.kind === 'failed'
        ? intake.confirmed_target_user_id
        : analysis.outcome?.kind === 'confirm'
          ? analysis.outcome.candidate.discordUserId
          : null;
    if (!target) throw new Error('Report suggestion changed');
    metadata.last_confirmation_prompt_message_id = message.id;
    metadata.last_confirmation_prompt_token = token;
    metadata.last_confirmation_prompt_candidate_ids = [target];
    metadata.confirmation_prompt_candidate_ids_by_token = { [token]: [target] };
    metadata.last_confirmation_prompt_revision = intake.evidence_revision;
    metadata.confirmation_prompt_message_ids = [message.id];
  }
  return metadata;
}
