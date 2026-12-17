import { ReportIntakeEvidenceKind, ReportIntakeStatus } from '../../repositories/types';
import {
  buildService,
  buildMessage,
  buildCandidate,
  buildIntakeThread,
  reporterConfirmation,
} from './reportIntakeServiceTestHarness';
import { reportThread } from '../fakes/reportIntakeMessages';

type IntakeRepository = ReturnType<typeof buildService>['reportIntakeRepository'];

async function pendingConfirmation() {
  const setup = buildService();
  const { service } = setup;
  const intake = await service.openIntakeFromThread(buildIntakeThread());
  await service.handleThreadMessage(buildMessage());
  return { ...setup, intake };
}

async function listConfirmationEvidence(
  reportIntakeRepository: IntakeRepository,
  intakeId: string
) {
  return (await reportIntakeRepository.listEvidence(intakeId)).filter(
    (item) => item.kind === ReportIntakeEvidenceKind.CANDIDATE_CONFIRMATION
  );
}

async function readPromptToken(reportIntakeRepository: IntakeRepository, intakeId: string) {
  const storedBeforeReject = await reportIntakeRepository.findById(intakeId);
  return (storedBeforeReject?.metadata as Record<string, unknown>)
    .last_confirmation_prompt_token as string;
}

function expectNoSecondSubmission(result: unknown) {
  expect(result).toMatchObject({
    confirmed: false,
    message:
      'A person is already selected. Submission is not confirmed. No second report was submitted.',
  });
  expect(result).not.toHaveProperty('reason');
}

describe('ReportIntakeService', () => {
  it('confirms a suggested candidate and builds a submission reason', async () => {
    const { service, reportIntakeRepository, intake } = await pendingConfirmation();

    const result = await service.confirmCandidate(reporterConfirmation(intake.id));

    const stored = await reportIntakeRepository.findById(intake.id);
    const evidence = await reportIntakeRepository.listEvidence(intake.id);
    expect(result).toMatchObject({
      confirmed: true,
      reason: expect.stringContaining('Report intake target confirmed by reporter.'),
    });
    expect(stored?.confirmed_target_user_id).toBe('user-1');
    expect(evidence.map((item) => item.kind)).toContain(
      ReportIntakeEvidenceKind.CANDIDATE_CONFIRMATION
    );
  });

  it('allows authorized staff to confirm a suggested candidate', async () => {
    const { service, reportIntakeRepository, intake } = await pendingConfirmation();

    const result = await service.confirmCandidate({
      intakeId: intake.id,
      targetUserId: 'user-1',
      promptMessageId: 'prompt-1',
      confirmedById: 'staff-1',
      confirmedByStaff: true,
    });

    const stored = await reportIntakeRepository.findById(intake.id);
    const evidence = await reportIntakeRepository.listEvidence(intake.id);
    expect(result).toMatchObject({
      confirmed: true,
      reporterId: 'reporter-1',
      reason: expect.stringContaining('Report intake target confirmed by staff.'),
    });
    expect(stored?.confirmed_target_user_id).toBe('user-1');
    expect(evidence).toContainEqual(
      expect.objectContaining({
        kind: ReportIntakeEvidenceKind.CANDIDATE_CONFIRMATION,
        metadata: expect.objectContaining({ confirmed_by: 'staff-1' }),
      })
    );
  });

  it('rejects staff confirming themselves as the report target', async () => {
    const { service } = buildService({
      resolvePlatformBackedCandidates: jest.fn().mockResolvedValue([buildCandidate('staff-1')]),
    });
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    await service.handleThreadMessage(buildMessage());

    const result = await service.confirmCandidate({
      intakeId: intake.id,
      targetUserId: 'staff-1',
      promptMessageId: 'prompt-1',
      confirmedById: 'staff-1',
      confirmedByStaff: true,
    });

    expect(result).toMatchObject({
      confirmed: false,
      message: 'You cannot report yourself.',
    });
  });

  it('rejects unauthorized candidate confirmations', async () => {
    const { service, intake } = await pendingConfirmation();

    const result = await service.confirmCandidate({
      intakeId: intake.id,
      targetUserId: 'user-1',
      promptMessageId: 'prompt-1',
      confirmedById: 'user-2',
    });

    expect(result).toMatchObject({
      confirmed: false,
      message: 'Only the reporter or a moderator can confirm the person.',
    });
  });

  it('rejects duplicate confirmations after submission', async () => {
    const { service, reportIntakeRepository, moderationQueueService, intake } =
      await pendingConfirmation();
    await service.confirmCandidate(reporterConfirmation(intake.id));
    await service.markSubmitted({
      intakeId: intake.id,
      targetUserId: 'user-1',
      submittedById: 'reporter-1',
    });

    const result = await service.confirmCandidate(reporterConfirmation(intake.id));
    const confirmationEvidence = await listConfirmationEvidence(reportIntakeRepository, intake.id);

    expect(result).toMatchObject({
      confirmed: false,
      message: 'This report has already been submitted.',
    });
    expect(confirmationEvidence).toHaveLength(1);
    expect((await reportIntakeRepository.findById(intake.id))?.closed_at).toBeInstanceOf(Date);
    expect(moderationQueueService.deleteReportThreadAttention).toHaveBeenCalledWith(intake.id);
  });

  it('does not retry submission after a target is already confirmed', async () => {
    const { service, reportIntakeRepository, intake } = await pendingConfirmation();
    await service.confirmCandidate(reporterConfirmation(intake.id));

    const result = await service.confirmCandidate(reporterConfirmation(intake.id));
    const confirmationEvidence = await listConfirmationEvidence(reportIntakeRepository, intake.id);

    expectNoSecondSubmission(result);
    expect(confirmationEvidence).toHaveLength(1);
  });

  it('does not submit when another confirmation wins the conditional update', async () => {
    const { service, reportIntakeRepository, intake } = await pendingConfirmation();
    const reserve = reportIntakeRepository.confirmTargetIfUnset.bind(reportIntakeRepository);
    jest
      .spyOn(reportIntakeRepository, 'confirmTargetIfUnset')
      .mockImplementationOnce(async (id, data) => {
        await reserve(id, data);
        return null;
      });

    const result = await service.confirmCandidate(reporterConfirmation(intake.id));
    const confirmationEvidence = await listConfirmationEvidence(reportIntakeRepository, intake.id);

    expectNoSecondSubmission(result);
    expect(confirmationEvidence).toHaveLength(0);
  });

  it('lets the reporter reject suggested candidates without submitting a report', async () => {
    const { service, reportIntakeRepository, intake } = await pendingConfirmation();
    const promptToken = await readPromptToken(reportIntakeRepository, intake.id);

    const result = await service.rejectCandidates({
      intakeId: intake.id,
      promptMessageId: 'prompt-1',
      rejectedById: 'reporter-1',
      promptToken,
    });

    const stored = await reportIntakeRepository.findById(intake.id);
    const evidence = await reportIntakeRepository.listEvidence(intake.id);
    expect(result).toMatchObject({ rejected: true });
    expect(stored?.status).toBe(ReportIntakeStatus.COLLECTING_EVIDENCE);
    expect(stored?.metadata).toMatchObject({
      candidate_suggestions: [],
      rejected_candidate_ids: ['user-1'],
      last_rejected_candidate_ids: ['user-1'],
    });
    expect(evidence.map((item) => item.kind)).toContain(
      ReportIntakeEvidenceKind.CANDIDATE_CONFIRMATION
    );

    const followupChannel = reportThread();
    await service.handleThreadMessage(buildMessage({ id: 'message-2', channel: followupChannel }));
    const afterFollowup = await reportIntakeRepository.findById(intake.id);
    expect(afterFollowup?.status).toBe(ReportIntakeStatus.COLLECTING_EVIDENCE);
    expect(afterFollowup?.metadata).toMatchObject({ candidate_suggestions: [] });
    expect(followupChannel.send).not.toHaveBeenCalled();

    const analysisPrompted = await service.recordAgentAnalysis({
      intakeId: intake.id,
      message: buildMessage({ id: 'message-3', channel: followupChannel }),
      candidates: [buildCandidate('user-1')],
      extraction: {
        visibleNames: [],
        visibleUsernames: [],
        visibleUserIds: [],
        visibleMessageLinks: [],
        quotedMessageText: [],
        platformHints: [],
        abuseSignals: ['Possible impersonation attempt'],
        uncertainty: [],
        confidence: 0.7,
        analyzedImageCount: 1,
        model: 'test-model',
        promptVersion: 'test-prompt',
        isFallback: false,
      },
      evidenceCount: 3,
      imageCount: 1,
    });
    const afterAnalysis = await reportIntakeRepository.findById(intake.id);
    expect(analysisPrompted).toBe(false);
    expect(afterAnalysis?.status).toBe(ReportIntakeStatus.COLLECTING_EVIDENCE);
    expect(afterAnalysis?.summary).toBe('Possible impersonation attempt');
    expect(afterAnalysis?.metadata).toMatchObject({
      candidate_suggestions: [],
      summary_source: 'ai_report_intake_extraction',
    });
    expect(followupChannel.send).not.toHaveBeenCalled();
  });

  it('allows authorized staff to reject suggested candidates', async () => {
    const { service, reportIntakeRepository, intake } = await pendingConfirmation();
    const promptToken = await readPromptToken(reportIntakeRepository, intake.id);

    const result = await service.rejectCandidates({
      intakeId: intake.id,
      promptMessageId: 'prompt-1',
      rejectedById: 'staff-1',
      rejectedByStaff: true,
      promptToken,
    });

    const stored = await reportIntakeRepository.findById(intake.id);
    expect(result).toMatchObject({ rejected: true });
    expect(stored?.status).toBe(ReportIntakeStatus.COLLECTING_EVIDENCE);
  });

  it('ignores stale prompt tokens after a newer target prompt is shown', async () => {
    const { service, reportIntakeRepository } = buildService({
      resolvePlatformBackedCandidates: jest
        .fn()
        .mockResolvedValueOnce([buildCandidate('user-1')])
        .mockResolvedValueOnce([buildCandidate('user-2')]),
    });
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    await service.handleThreadMessage(buildMessage({ id: 'message-1' }));
    const firstStored = await reportIntakeRepository.findById(intake.id);
    const firstPromptToken = (firstStored?.metadata as Record<string, unknown>)
      .last_confirmation_prompt_token as string;
    await service.handleThreadMessage(buildMessage({ id: 'message-2' }));

    const result = await service.rejectCandidates({
      intakeId: intake.id,
      promptMessageId: 'prompt-1',
      rejectedById: 'reporter-1',
      promptToken: firstPromptToken,
    });

    const stored = await reportIntakeRepository.findById(intake.id);
    expect(result).toMatchObject({
      rejected: false,
      message: 'Use the latest confirmation message in this thread.',
    });
    expect(stored?.status).toBe(ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION);
    expect(stored?.metadata).toMatchObject({
      candidate_suggestions: [
        expect.objectContaining({ discordUserId: 'user-1' }),
        expect.objectContaining({ discordUserId: 'user-2' }),
      ],
    });
  });

  it('rejects reporter self-confirmation', async () => {
    const selfCandidate = {
      ...buildCandidate(),
      candidateId: 'guild-1:reporter-1',
      discordUserId: 'reporter-1',
    };
    const { service, reportIntakeRepository } = buildService({
      resolvePlatformBackedCandidates: jest.fn().mockResolvedValue([selfCandidate]),
    });
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    await service.handleThreadMessage(buildMessage());

    const result = await service.confirmCandidate({
      intakeId: intake.id,
      targetUserId: 'reporter-1',
      promptMessageId: 'prompt-1',
      confirmedById: 'reporter-1',
    });
    const confirmationEvidence = await listConfirmationEvidence(reportIntakeRepository, intake.id);

    expect(result).toMatchObject({ confirmed: false, message: 'You cannot report yourself.' });
    expect(confirmationEvidence).toHaveLength(0);
  });
});
