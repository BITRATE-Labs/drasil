import { metadataToRecord } from '../../utils/metadataRecord';
import { projectReportIntakeState } from '@drasil/application';
import { getReportIntakeSettings } from '../../utils/reportIntakeSettings';
import { IReportIntakeRepository } from '../../repositories/ReportIntakeRepository';
import {
  ReportIntake,
  ReportIntakeEvidenceKind,
  ReportIntakeStatus,
} from '../../repositories/types';
import { ReportAttachmentMetadata } from '../../utils/reportAiSettings';
import type { ReportIntakeDependencies } from './dependencies';
import {
  isOpenIntakeStatus,
  REPORT_INTAKE_STATE_WRITE_ATTEMPTS,
  clearReportThreadAttention,
} from './closeout';
import { submissionRecoveryMetadata } from './analysis';
import { readOptionalString, truncate, readOptionalNumber } from './values';
import {
  resolveReportHandoff,
  getReportConfirmationMessageIds,
  reportCloseVersion,
} from './presentation';
import { retireConfirmationPrompts } from './prompts';
import { REPORT_INTAKE_REASON_TEXT_MAX_LENGTH } from './messages';

export async function beginConfirmedSubmission(
  deps: ReportIntakeDependencies,
  intakeId: string,
  token: string
): Promise<boolean> {
  const intake = await deps.reportIntakeRepository.findById(intakeId);
  if (!intake || intake.closed_at || !isOpenIntakeStatus(intake.status)) return false;
  const submission = projectReportIntakeState(intake).submission;
  if (!submission || submission.token !== token || submission.state !== 'not_dispatched')
    return false;
  if (
    projectReportIntakeState(intake).staged &&
    !(await stagedSubmissionEnabled(deps, intake.server_id))
  )
    return false;
  return Boolean(
    await deps.reportIntakeRepository.updateIfCurrent(intake, {
      status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
      analysisDueAt: null,
      metadata: submissionRecoveryMetadata(intake, {
        ...submission,
        state: 'dispatching',
        dispatchedAt: new Date().toISOString(),
      }),
    })
  );
}

export async function stagedSubmissionEnabled(
  deps: ReportIntakeDependencies,
  serverId: string
): Promise<boolean> {
  const config = await deps.configService.getServerConfig(serverId, {
    forceRefresh: true,
    failOnReadError: true,
  });
  return getReportIntakeSettings(config.settings).stagedEnabled;
}

export async function settleConfirmedSubmission(
  deps: ReportIntakeDependencies,
  intakeId: string,
  token: string,
  state: 'accepted' | 'unknown' | 'not_dispatched'
): Promise<boolean> {
  for (let attempt = 0; attempt < REPORT_INTAKE_STATE_WRITE_ATTEMPTS; attempt++) {
    const intake = await deps.reportIntakeRepository.findById(intakeId);
    if (!intake) return false;
    const submission = projectReportIntakeState(intake).submission;
    if (
      !submission ||
      submission.token !== token ||
      submission.state !== (state === 'not_dispatched' ? 'not_dispatched' : 'dispatching') ||
      intake.closed_at
    )
      return false;
    if (
      await deps.reportIntakeRepository.updateIfCurrent(intake, {
        status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
        analysisDueAt: null,
        metadata: submissionRecoveryMetadata(intake, {
          ...submission,
          state,
          settledAt: new Date().toISOString(),
        }),
      })
    )
      return true;
  }
  return false;
}

export async function markSubmitted(
  deps: ReportIntakeDependencies,
  input: {
    intakeId: string;
    targetUserId: string;
    submittedById: string;
  }
): Promise<boolean> {
  for (let attempt = 0; attempt < REPORT_INTAKE_STATE_WRITE_ATTEMPTS; attempt++) {
    const intake = await deps.reportIntakeRepository.findById(input.intakeId);
    if (
      !intake ||
      (intake.confirmed_target_user_id && intake.confirmed_target_user_id !== input.targetUserId)
    )
      return false;
    const submittedAt = new Date();
    const metadata = metadataToRecord(intake.metadata);
    const updated = await deps.reportIntakeRepository.updateIfCurrent(intake, {
      status: isOpenIntakeStatus(intake.status) ? ReportIntakeStatus.SUBMITTED : intake.status,
      confirmedTargetUserId: input.targetUserId,
      closedAt: intake.closed_at ?? submittedAt,
      metadata: {
        ...resolveReportHandoff(intake, input.submittedById, submittedAt),
        submitted_by: input.submittedById,
        submitted_at: submittedAt.toISOString(),
        ...(metadata.closed_reason ? {} : { closed_reason: 'submitted' }),
      },
    });
    if (updated) {
      await retireConfirmationPrompts(deps, updated, getReportConfirmationMessageIds(updated));
      await clearReportThreadAttention(deps, input.intakeId);
      return true;
    }
  }
  return false;
}

export async function markOpenFailed(
  deps: ReportIntakeDependencies,
  input: { intakeId: string; reason: string }
): Promise<void> {
  const intake = await deps.reportIntakeRepository.findById(input.intakeId);
  if (!intake) {
    return;
  }

  await deps.reportIntakeRepository.update(input.intakeId, {
    status: ReportIntakeStatus.EXPIRED,
    closedAt: new Date(),
    metadata: {
      ...metadataToRecord(intake.metadata),
      open_failed_reason: input.reason,
      open_failed_at: new Date().toISOString(),
    },
  });
  await clearReportThreadAttention(deps, input.intakeId);
}

export async function restoreFailedThreadClose(
  deps: ReportIntakeDependencies,
  before: ReportIntake,
  closed: ReportIntake,
  closeVersion?: string
): Promise<boolean> {
  if (
    before.id !== closed.id ||
    before.evidence_revision !== closed.evidence_revision ||
    before.confirmed_target_user_id !== closed.confirmed_target_user_id
  )
    return false;
  if (!closeVersion || closeVersion !== reportCloseVersion(before, closed)) return false;
  // Only undo our exact close snapshot; never overwrite a concurrent report action.
  const restored = await deps.reportIntakeRepository.updateIfCurrent(closed, {
    status: before.status,
    closedAt: before.closed_at,
    metadata: metadataToRecord(before.metadata),
  });
  if (!restored) return false;
  await deps.actions.refreshPresentation(before.id).catch(() => undefined);
  return true;
}

export function buildSubmissionReason(
  intake: ReportIntake,
  evidence: Awaited<ReturnType<IReportIntakeRepository['listEvidence']>>
): string {
  const firstReporterText = evidence.find(
    (item) => item.kind === ReportIntakeEvidenceKind.REPORTER_TEXT && item.content
  )?.content;
  const confirmationEvidence = evidence.find(
    (item) =>
      item.kind === ReportIntakeEvidenceKind.CANDIDATE_CONFIRMATION &&
      Boolean(readOptionalString(metadataToRecord(item.metadata).confirmed_by))
  );
  const confirmedBy = readOptionalString(
    metadataToRecord(confirmationEvidence?.metadata).confirmed_by
  );
  const confirmerType = confirmedBy && confirmedBy !== intake.reporter_id ? 'staff' : 'reporter';
  const lines = [
    `Report intake target confirmed by ${confirmerType}.`,
    `Report intake ID: ${intake.id}`,
    intake.thread_id ? `Report thread ID: ${intake.thread_id}` : undefined,
    `Evidence entries: ${evidence.length}`,
    firstReporterText
      ? `Reporter context: ${truncate(firstReporterText, REPORT_INTAKE_REASON_TEXT_MAX_LENGTH)}`
      : undefined,
  ].filter((line): line is string => Boolean(line));

  return lines.join('\n');
}

export function buildSubmissionAttachments(
  evidence: Awaited<ReturnType<IReportIntakeRepository['listEvidence']>>
): ReportAttachmentMetadata[] {
  return evidence
    .filter((item) => item.kind === ReportIntakeEvidenceKind.SCREENSHOT)
    .map((item) => {
      const metadata = metadataToRecord(item.metadata);
      return {
        id: readOptionalString(metadata.id) ?? item.attachment_id ?? undefined,
        name: readOptionalString(metadata.name),
        url: readOptionalString(metadata.url),
        proxyUrl: readOptionalString(metadata.proxyUrl),
        contentType: readOptionalString(metadata.contentType),
        size: readOptionalNumber(metadata.size),
      };
    })
    .filter((attachment) => Boolean(attachment.url));
}
