import { ReportIntakeStatus } from '../../repositories/types';
import {
  buildService,
  buildMessage,
  buildCandidate,
  preparePrompt,
  buildIntakeThread,
  reporterConfirmation,
} from './reportIntakeServiceTestHarness';
import { buildPrompt } from '../fakes/reportIntakeMessages';

describe('ReportIntakeService', () => {
  it('analysis publication retries a pending metadata collision without losing fresh fields', async () => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    const update = reportIntakeRepository.updateIfCurrent.bind(reportIntakeRepository);
    jest
      .spyOn(reportIntakeRepository, 'updateIfCurrent')
      .mockImplementationOnce(async (snapshot, data) => {
        await reportIntakeRepository.update(intake.id, { metadata: { staff_note: 'newer' } });
        return update(snapshot, data);
      });
    const result = await service.recordAgentAnalysis({
      intakeId: intake.id,
      message: buildMessage(),
      candidates: [buildCandidate()],
      evidenceCount: 1,
      imageCount: 0,
    });
    expect(result).toBe(true);
    expect((await reportIntakeRepository.findById(intake.id))?.metadata).toMatchObject({
      staff_note: 'newer',
      candidate_suggestions: [expect.objectContaining({ discordUserId: 'user-1' })],
    });
  });

  it('an older analysis retry preserves a newer assessment and merges both candidate sets', async () => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    const extraction = {
      visibleNames: [],
      visibleUsernames: [],
      visibleUserIds: [],
      visibleMessageLinks: [],
      quotedMessageText: [],
      platformHints: [],
      abuseSignals: ['older assessment'],
      uncertainty: [],
      confidence: 0.7,
      analyzedImageCount: 1,
      model: 'old-model',
      promptVersion: 'test-prompt',
      isFallback: false,
    };
    let releaseOld!: () => void;
    let oldReached!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      oldReached = resolve;
    });
    const update = reportIntakeRepository.updateIfCurrent.bind(reportIntakeRepository);
    jest
      .spyOn(reportIntakeRepository, 'updateIfCurrent')
      .mockImplementationOnce(async (snapshot, data) => {
        oldReached();
        await held;
        return update(snapshot, data);
      });
    const send = jest
      .fn()
      .mockResolvedValueOnce(buildPrompt('old-prompt'))
      .mockResolvedValueOnce(buildPrompt('new-prompt'))
      .mockResolvedValueOnce(buildPrompt('merged-prompt'));
    const message = buildMessage({ channel: { id: 'thread-1', isThread: () => true, send } });
    const older = service.recordAgentAnalysis({
      intakeId: intake.id,
      message,
      candidates: [buildCandidate('user-1')],
      extraction,
      evidenceCount: 1,
      imageCount: 1,
    });
    await reached;
    await service.recordAgentAnalysis({
      intakeId: intake.id,
      message,
      candidates: [buildCandidate('user-2')],
      extraction: {
        ...extraction,
        abuseSignals: ['newer assessment with more evidence'],
        model: 'new-model',
        analyzedImageCount: 2,
      },
      evidenceCount: 2,
      imageCount: 2,
    });
    const newerMetadata = (await reportIntakeRepository.findById(intake.id))?.metadata as Record<
      string,
      unknown
    >;
    releaseOld();
    await older;
    const stored = await reportIntakeRepository.findById(intake.id);
    expect(stored?.summary).toBe('newer assessment with more evidence');
    expect(stored?.metadata).toMatchObject({
      report_intake_agent: newerMetadata.report_intake_agent,
      candidate_suggestions: expect.arrayContaining([
        expect.objectContaining({ discordUserId: 'user-1' }),
        expect.objectContaining({ discordUserId: 'user-2' }),
      ]),
    });
  });

  it('analysis retry computes status from the current pending snapshot', async () => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    const update = reportIntakeRepository.updateIfCurrent.bind(reportIntakeRepository);
    jest
      .spyOn(reportIntakeRepository, 'updateIfCurrent')
      .mockImplementationOnce(async (snapshot, data) => {
        await reportIntakeRepository.update(intake.id, {
          status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
        });
        return update(snapshot, data);
      });
    await service.recordAgentAnalysis({
      intakeId: intake.id,
      message: buildMessage(),
      candidates: [],
      evidenceCount: 0,
      imageCount: 0,
    });
    expect((await reportIntakeRepository.findById(intake.id))?.status).toBe(
      ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION
    );
  });

  it.each(['reporter-1', 'staff-1'])(
    'saved rejection by %s remains successful when auxiliary evidence logging fails',
    async (actor) => {
      const { service, reportIntakeRepository, intake, message } = await preparePrompt();
      await service.handleThreadMessage(message);
      const metadata = (await reportIntakeRepository.findById(intake.id))?.metadata as Record<
        string,
        unknown
      >;
      jest
        .spyOn(reportIntakeRepository, 'addEvidence')
        .mockRejectedValueOnce(new Error('evidence insert failed'));
      await expect(
        service.rejectCandidates({
          intakeId: intake.id,
          rejectedById: actor,
          rejectedByStaff: actor !== 'reporter-1',
          promptToken: String(metadata.last_confirmation_prompt_token),
          promptMessageId: 'prompt-1',
        })
      ).resolves.toEqual({ rejected: true, message: 'Selection cleared.' });
      expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
        status: ReportIntakeStatus.COLLECTING_EVIDENCE,
        metadata: {
          candidate_suggestions: [],
          rejected_candidate_ids: ['user-1'],
          last_rejected_by: actor,
        },
      });
    }
  );

  it.each(['confirm', 'reject'])(
    'a pending moderator confirmation is not called closed by %s',
    async (action) => {
      const { service, reportIntakeRepository } = buildService();
      const intake = await service.openIntakeFromThread(buildIntakeThread());
      await reportIntakeRepository.update(intake.id, {
        status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
      });
      const update = jest.spyOn(reportIntakeRepository, 'updateIfCurrent');
      const result =
        action === 'confirm'
          ? await service.confirmCandidate({
              intakeId: intake.id,
              targetUserId: 'user-1',
              confirmedById: 'reporter-1',
            })
          : await service.rejectCandidates({
              intakeId: intake.id,
              promptToken: 'old-token',
              rejectedById: 'reporter-1',
            });
      expect(result.message).toBe('This report is waiting for a moderator.');
      expect(update).not.toHaveBeenCalled();
      expect((await reportIntakeRepository.findById(intake.id))?.status).toBe(
        ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION
      );
    }
  );

  it('missing intake does not establish submission persistence', async () => {
    const { service, reportIntakeRepository } = buildService();
    const update = jest.spyOn(reportIntakeRepository, 'updateIfCurrent');
    expect(
      await service.markSubmitted({
        intakeId: 'missing',
        targetUserId: 'user-1',
        submittedById: 'reporter-1',
      })
    ).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('exhausted null state writes retain the reservation and block duplicate submission', async () => {
    const { service, reportIntakeRepository, intake, message } = await preparePrompt();
    await service.handleThreadMessage(message);
    await service.confirmCandidate(reporterConfirmation(intake.id));
    const update = jest.spyOn(reportIntakeRepository, 'updateIfCurrent').mockResolvedValue(null);
    expect(
      await service.markSubmitted({
        intakeId: intake.id,
        targetUserId: 'user-1',
        submittedById: 'reporter-1',
      })
    ).toBe(false);
    expect(update).toHaveBeenCalledTimes(2);
    expect(await service.confirmCandidate(reporterConfirmation(intake.id))).toMatchObject({
      confirmed: false,
      message:
        'A person is already selected. Submission is not confirmed. No second report was submitted.',
    });
    expect((await reportIntakeRepository.findById(intake.id))?.confirmed_target_user_id).toBe(
      'user-1'
    );
  });

  it.each([
    ReportIntakeStatus.ACTIONED,
    ReportIntakeStatus.DISMISSED,
    ReportIntakeStatus.FALSE_POSITIVE,
    ReportIntakeStatus.CLOSED_BY_REPORTER,
    ReportIntakeStatus.EXPIRED,
  ])('describes %s as closed rather than submitted', async (status) => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    await reportIntakeRepository.update(intake.id, { status });
    expect(await service.confirmCandidate(reporterConfirmation(intake.id))).toEqual({
      confirmed: false,
      message: 'This report is closed.',
    });
  });

  it('confirmation prevents a concurrent rejection', async () => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    await service.handleThreadMessage(buildMessage());
    const current = await reportIntakeRepository.findById(intake.id);
    const token = (current?.metadata as { last_confirmation_prompt_token: string })
      .last_confirmation_prompt_token;
    await service.confirmCandidate(reporterConfirmation(intake.id));
    const result = await service.rejectCandidates({
      intakeId: intake.id,
      promptToken: token,
      promptMessageId: 'prompt-1',
      rejectedById: 'reporter-1',
    });
    expect(result.rejected).toBe(false);
    expect(result.message).toBe(
      'A person is already selected. Submission is not confirmed. No second report was submitted.'
    );
    expect((await reportIntakeRepository.findById(intake.id))?.confirmed_target_user_id).toBe(
      'user-1'
    );
    expect((await reportIntakeRepository.findById(intake.id))?.status).toBe(
      ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION
    );
  });

  it.each([
    ReportIntakeStatus.ACTIONED,
    ReportIntakeStatus.DISMISSED,
    ReportIntakeStatus.FALSE_POSITIVE,
    ReportIntakeStatus.CLOSED_BY_REPORTER,
    ReportIntakeStatus.EXPIRED,
  ])('late submission preserves %s and its closed timestamp', async (status) => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    const closedAt = new Date('2026-01-01T00:00:00Z');
    await reportIntakeRepository.update(intake.id, {
      status,
      closedAt,
      confirmedTargetUserId: 'user-1',
      metadata: { reviewed_by: 'staff-1' },
    });
    await service.markSubmitted({
      intakeId: intake.id,
      targetUserId: 'user-1',
      submittedById: 'reporter-1',
    });
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      status,
      closed_at: closedAt,
      metadata: { reviewed_by: 'staff-1', submitted_by: 'reporter-1' },
    });
  });

  it('submission and thread close retain each other metadata', async () => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    const find = reportIntakeRepository.findById.bind(reportIntakeRepository);
    jest.spyOn(reportIntakeRepository, 'findById').mockImplementationOnce(async (id) => {
      const snapshot = await find(id);
      await reportIntakeRepository.update(id, { metadata: { thread_closed_by: 'staff-1' } });
      return snapshot;
    });
    await service.markSubmitted({
      intakeId: intake.id,
      targetUserId: 'user-1',
      submittedById: 'reporter-1',
    });
    expect((await find(intake.id))?.metadata).toMatchObject({
      thread_closed_by: 'staff-1',
      submitted_by: 'reporter-1',
    });
  });

  it('closing a selected report preserves its reservation without claiming cancellation', async () => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    await service.handleThreadMessage(buildMessage());
    await service.confirmCandidate(reporterConfirmation(intake.id));
    const result = await service.closeIntakeForThread({
      threadId: 'thread-1',
      closedById: 'reporter-1',
    });
    expect(result.message).toBe('The selected person remains recorded for moderator review.');
    expect((await reportIntakeRepository.findById(intake.id))?.status).toBe(
      ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION
    );
    expect((await reportIntakeRepository.findById(intake.id))?.confirmed_target_user_id).toBe(
      'user-1'
    );
  });

  it.each([ReportIntakeStatus.SUBMITTED, ReportIntakeStatus.CLOSED_BY_REPORTER])(
    'slow evidence analysis cannot reopen a %s intake',
    async (status) => {
      const { service, reportIntakeRepository, candidateService } = buildService();
      const intake = await service.openIntakeFromThread(buildIntakeThread());
      (candidateService.resolvePlatformBackedCandidates as jest.Mock).mockImplementationOnce(
        async () => {
          await reportIntakeRepository.update(intake.id, {
            status,
            confirmedTargetUserId: 'user-1',
            metadata: { submitted_by: 'reporter-1' },
          });
          return [buildCandidate()];
        }
      );
      await service.handleThreadMessage(buildMessage());
      expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
        status,
        metadata: { submitted_by: 'reporter-1' },
      });
    }
  );
});
