import { ReportIntakeEvidenceKind, ReportIntakeStatus } from '../../repositories/types';
import {
  buildService,
  preparePrompt,
  buildMessage,
  buildCandidate,
  buildIntakeThread,
} from './reportIntakeServiceTestHarness';
import { buildPrompt } from '../fakes/reportIntakeMessages';

describe('ReportIntakeService', () => {
  it('persists the opening card schedule before reporter activation', async () => {
    const f = buildService();
    jest.mocked(f.configService.getServerConfig).mockResolvedValue({
      settings: { report_intake_staged_enabled: true },
    } as never);
    const intake = await f.service.openIntakeFromThread(buildIntakeThread());
    expect(await f.reportIntakeRepository.findById(intake.id)).toMatchObject({
      metadata: { workflow: 'staged', reporter_presentation: { nextDueAt: expect.any(String) } },
    });
    expect(
      await f.reportIntakeRepository.claimPendingPresentation(new Date(), intake.id)
    ).not.toBeNull();
  });

  it('rechecks rollout before accepting a retry and immediately before dispatch', async () => {
    const f = await preparePrompt();
    jest
      .mocked(f.configService.getServerConfig)
      .mockResolvedValue({ settings: { report_intake_staged_enabled: true } } as never);
    await f.reportIntakeRepository.update(f.intake.id, {
      status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
      confirmedTargetUserId: 'target',
      metadata: {
        workflow: 'staged',
        reporter_presentation: { followupMessageId: 'prompt', nextDueAt: null },
        last_confirmation_prompt_message_id: 'prompt',
        last_confirmation_prompt_token: 'prompt-token',
        last_confirmation_prompt_revision: 0,
        submission: {
          state: 'not_dispatched',
          token: 'submission-token',
          targetUserId: 'target',
          claimedAt: new Date().toISOString(),
          settledAt: new Date().toISOString(),
        },
      },
    });
    const input = {
      intakeId: f.intake.id,
      targetUserId: 'target',
      confirmedById: 'reporter-1',
      promptMessageId: 'prompt',
      promptToken: 'prompt-token',
      expectedEvidenceRevision: 0,
    };
    expect(await f.service.confirmCandidate(input)).toMatchObject({ confirmed: true });
    jest
      .mocked(f.configService.getServerConfig)
      .mockResolvedValue({ settings: { report_intake_staged_enabled: false } } as never);
    expect(await f.service.beginConfirmedSubmission(f.intake.id, 'submission-token')).toBe(false);
    expect(await f.service.confirmCandidate(input)).toMatchObject({
      confirmed: false,
      message: 'Report submission is temporarily unavailable.',
    });
    expect(f.configService.getServerConfig).toHaveBeenLastCalledWith('guild-1', {
      forceRefresh: true,
      failOnReadError: true,
    });
    expect((await f.reportIntakeRepository.findById(f.intake.id))?.metadata).toMatchObject({
      submission: { state: 'not_dispatched' },
    });
  });

  it('restores an unchanged draft after a verified archive failure', async () => {
    const f = await preparePrompt();
    await f.reportIntakeRepository.update(f.intake.id, {
      metadata: { reporter_presentation: { nextDueAt: null } },
    });
    const before = (await f.reportIntakeRepository.findById(f.intake.id))!;
    const closeResult = await f.service.closeIntakeForThread({
      threadId: 'thread-1',
      closedById: 'reporter-1',
    });
    const closed = (await f.reportIntakeRepository.findById(f.intake.id))!;
    expect(await f.service.restoreFailedThreadClose(before, closed, closeResult.closeVersion)).toBe(
      true
    );
    expect(await f.reportIntakeRepository.findById(f.intake.id)).toMatchObject({
      status: before.status,
      closed_at: null,
    });
  });

  it('does not undo a concurrent change while recovering a failed close', async () => {
    const f = await preparePrompt();
    await f.reportIntakeRepository.update(f.intake.id, {
      metadata: { reporter_presentation: { nextDueAt: null } },
    });
    const before = (await f.reportIntakeRepository.findById(f.intake.id))!;
    const closeResult = await f.service.closeIntakeForThread({
      threadId: 'thread-1',
      closedById: 'reporter-1',
    });
    const closed = (await f.reportIntakeRepository.findById(f.intake.id))!;
    await f.reportIntakeRepository.update(f.intake.id, { metadata: { other_action: true } });
    expect(await f.service.restoreFailedThreadClose(before, closed, closeResult.closeVersion)).toBe(
      false
    );
    expect((await f.reportIntakeRepository.findById(f.intake.id))?.metadata).toMatchObject({
      other_action: true,
    });
  });

  it.each(['dispatching', 'unknown'])(
    'does not close a report with an unresolved %s submission',
    async (state) => {
      const f = await preparePrompt();
      await f.reportIntakeRepository.update(f.intake.id, {
        status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
        confirmedTargetUserId: 'target',
        metadata: {
          reporter_presentation: { nextDueAt: null },
          submission: {
            state,
            token: 'token',
            targetUserId: 'target',
            claimedAt: new Date().toISOString(),
            dispatchedAt: new Date().toISOString(),
            settledAt: new Date().toISOString(),
          },
        },
      });
      expect(
        await f.service.closeIntakeForThread({ threadId: 'thread-1', closedById: 'reporter-1' })
      ).toMatchObject({ closed: false });
      expect((await f.reportIntakeRepository.findById(f.intake.id))?.closed_at).toBeNull();
    }
  );

  it('does not mistake a moderator resolution for its own close snapshot', async () => {
    const f = await preparePrompt();
    await f.reportIntakeRepository.update(f.intake.id, {
      metadata: { reporter_presentation: { nextDueAt: null } },
    });
    const before = (await f.reportIntakeRepository.findById(f.intake.id))!;
    const result = await f.service.closeIntakeForThread({
      threadId: 'thread-1',
      closedById: 'reporter-1',
    });
    await f.reportIntakeRepository.update(f.intake.id, {
      metadata: { review_resolved_at: new Date().toISOString() },
    });
    const reread = (await f.reportIntakeRepository.findById(f.intake.id))!;
    expect(await f.service.restoreFailedThreadClose(before, reread, result.closeVersion)).toBe(
      false
    );
    expect((await f.reportIntakeRepository.findById(f.intake.id))?.metadata).toHaveProperty(
      'review_resolved_at'
    );
  });

  it('does not restore a snapshot taken before a concurrent staff handoff', async () => {
    const f = await preparePrompt();
    await f.reportIntakeRepository.update(f.intake.id, {
      metadata: { reporter_presentation: { nextDueAt: null } },
    });
    const before = (await f.reportIntakeRepository.findById(f.intake.id))!;
    await f.reportIntakeRepository.update(f.intake.id, {
      status: ReportIntakeStatus.NEEDS_ADMIN_CONFIRMATION,
      metadata: { ...(before.metadata as object), handoff_pending: true },
    });
    const result = await f.service.closeIntakeForThread({
      threadId: 'thread-1',
      closedById: 'reporter-1',
    });
    const closed = (await f.reportIntakeRepository.findById(f.intake.id))!;
    expect(await f.service.restoreFailedThreadClose(before, closed, result.closeVersion)).toBe(
      false
    );
    expect((await f.reportIntakeRepository.findById(f.intake.id))?.metadata).toHaveProperty(
      'handoff_pending',
      true
    );
  });

  it('opens durable intake state for a new report thread', async () => {
    const { service, reportIntakeRepository } = buildService();

    const intake = await service.openIntakeFromThread(buildIntakeThread());

    const stored = await reportIntakeRepository.findOpenByThreadId('thread-1');
    const openForReporter = await service.findOpenIntakeForReporter({
      serverId: 'guild-1',
      reporterId: 'reporter-1',
    });
    expect(stored).toMatchObject({
      id: intake.id,
      server_id: 'guild-1',
      reporter_id: 'reporter-1',
      status: ReportIntakeStatus.COLLECTING_EVIDENCE,
    });
    expect(openForReporter?.id).toBe(intake.id);
  });

  it('records reporter text, message links, eligible screenshots, and candidate metadata', async () => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());

    const message = buildMessage();

    const handled = await service.handleThreadMessage(message);

    const evidence = await reportIntakeRepository.listEvidence(intake.id);
    const stored = await reportIntakeRepository.findById(intake.id);
    expect(handled).toBe(true);
    expect(evidence.map((item) => item.kind)).toEqual([
      ReportIntakeEvidenceKind.REPORTER_TEXT,
      ReportIntakeEvidenceKind.MESSAGE_LINK,
      ReportIntakeEvidenceKind.SCREENSHOT,
    ]);
    expect(
      evidence.find((item) => item.kind === ReportIntakeEvidenceKind.MESSAGE_LINK)?.metadata
    ).toMatchObject({
      author_id: 'reporter-1',
    });
    expect(
      evidence.find((item) => item.kind === ReportIntakeEvidenceKind.SCREENSHOT)?.metadata
    ).toMatchObject({
      author_id: 'reporter-1',
    });
    expect(stored?.status).toBe(ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION);
    expect(stored?.metadata).toMatchObject({
      candidate_suggestions: [expect.objectContaining({ discordUserId: 'user-1' })],
      last_confirmation_prompt_candidate_ids: ['user-1'],
    });
    expect((message.channel as any).send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Report this person?'),
        allowedMentions: { parse: [] },
      })
    );
    expect((message.channel as any).send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('`Target user-1` (@`target-user-1`)\nUser ID: `user-1`'),
      })
    );
  });

  it('records admin notes without prompting reporter confirmation', async () => {
    const { service, reportIntakeRepository, candidateService } = buildService({
      extractCandidateSignals: jest.fn().mockReturnValue({
        mentions: [],
        explicitUserIds: [],
        messageLinks: [],
      }),
      resolvePlatformBackedCandidates: jest.fn().mockResolvedValue([buildCandidate()]),
    });
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    const message = buildMessage({
      id: 'admin-message-1',
      content: 'Admin note with <@user-1>',
      author: { id: 'admin-1', bot: false },
    });

    await service.handleThreadMessage(message);

    const evidence = await reportIntakeRepository.listEvidence(intake.id);
    const stored = await reportIntakeRepository.findById(intake.id);
    expect(evidence.map((item) => item.kind)).toEqual([ReportIntakeEvidenceKind.ADMIN_NOTE]);
    expect(stored?.status).toBe(ReportIntakeStatus.COLLECTING_EVIDENCE);
    expect(candidateService.extractCandidateSignals).not.toHaveBeenCalled();
    expect(candidateService.resolvePlatformBackedCandidates).not.toHaveBeenCalled();
    expect((message.channel as any).send).not.toHaveBeenCalled();
  });

  it('preserves reporter candidate signals when an admin adds a note', async () => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());

    await service.handleThreadMessage(buildMessage({ id: 'message-1' }));
    await service.handleThreadMessage(
      buildMessage({
        id: 'admin-message-1',
        content: 'Admin note without reporter candidate signals.',
        author: { id: 'admin-1', bot: false },
      })
    );

    const stored = await reportIntakeRepository.findById(intake.id);
    expect(stored?.metadata).toMatchObject({
      candidate_signals: {
        messageLinks: [expect.objectContaining({ messageId: 'source-message-1' })],
      },
    });
  });

  it('marks an intake as failed when opening cannot complete', async () => {
    const { service, reportIntakeRepository, moderationQueueService } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());

    await service.markOpenFailed({ intakeId: intake.id, reason: 'thread_activation_failed' });

    const stored = await reportIntakeRepository.findById(intake.id);
    const openForReporter = await service.findOpenIntakeForReporter({
      serverId: 'guild-1',
      reporterId: 'reporter-1',
    });
    expect(stored?.status).toBe(ReportIntakeStatus.EXPIRED);
    expect(stored?.metadata).toMatchObject({ open_failed_reason: 'thread_activation_failed' });
    expect(openForReporter).toBeNull();
    expect(moderationQueueService.deleteReportThreadAttention).toHaveBeenCalledWith(intake.id);
  });

  it('lets the reporter close the intake without deleting evidence', async () => {
    const { service, reportIntakeRepository, moderationQueueService } = buildService({
      resolvePlatformBackedCandidates: jest.fn().mockResolvedValue([]),
      extractCandidateSignals: jest.fn().mockReturnValue({
        mentions: [],
        explicitUserIds: [],
        messageLinks: [],
      }),
    });
    const intake = await service.openIntakeFromThread(buildIntakeThread());

    const channel = {
      id: 'thread-1',
      isThread: jest.fn().mockReturnValue(true),
      send: jest.fn().mockResolvedValue(buildPrompt()),
      archived: false,
      setArchived: jest.fn().mockResolvedValue(undefined),
    };
    const message = buildMessage({ content: 'close report', channel });

    await service.handleThreadMessage(message);

    const stored = await reportIntakeRepository.findById(intake.id);
    const evidence = await reportIntakeRepository.listEvidence(intake.id);
    expect(stored?.status).toBe(ReportIntakeStatus.CLOSED_BY_REPORTER);
    expect(stored?.closed_at).toBeInstanceOf(Date);
    expect(evidence).toHaveLength(2);
    expect(channel.send).toHaveBeenCalledWith({
      content: 'Report cancelled. No report was submitted.',
      components: [],
      allowedMentions: { parse: [] },
    });
    expect(channel.setArchived).toHaveBeenCalledWith(true, 'Report intake closed');
    expect(moderationQueueService.recordReportThreadAttention).not.toHaveBeenCalled();
    expect(moderationQueueService.deleteReportThreadAttention).toHaveBeenCalledWith(intake.id);
  });

  it.each([false, true])(
    'archives text cancellation despite receipt failure, with selected target %s',
    async (selected) => {
      const { service, reportIntakeRepository, threadManager } = buildService({
        resolvePlatformBackedCandidates: jest.fn().mockResolvedValue([]),
      });
      const intake = await service.openIntakeFromThread(buildIntakeThread());
      await reportIntakeRepository.update(intake.id, {
        status: ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
        confirmedTargetUserId: selected ? 'user-1' : null,
        metadata: { confirmation_prompt_message_ids: ['prompt-1'] },
      });
      const channel = {
        id: 'thread-1',
        isThread: jest.fn().mockReturnValue(true),
        send: jest.fn().mockRejectedValue(new Error('receipt denied')),
        archived: false,
        setArchived: jest.fn().mockResolvedValue(undefined),
      };

      await service.handleThreadMessage(buildMessage({ content: 'close report', channel }));

      const stored = await reportIntakeRepository.findById(intake.id);
      expect(stored?.status).toBe(
        selected
          ? ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION
          : ReportIntakeStatus.CLOSED_BY_REPORTER
      );
      expect(stored?.confirmed_target_user_id).toBe(selected ? 'user-1' : null);
      expect(stored?.closed_at).toBeInstanceOf(Date);
      expect(threadManager.retireReportConfirmationPrompts).toHaveBeenCalledWith(
        expect.objectContaining({ id: intake.id }),
        ['prompt-1']
      );
      expect(channel.setArchived).toHaveBeenCalledWith(true, 'Report intake closed');
    }
  );

  it('refuses to close an intake thread for a user who is neither the reporter nor staff', async () => {
    const { service, reportIntakeRepository, moderationQueueService } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());

    const result = await service.closeIntakeForThread({
      threadId: 'thread-1',
      closedById: 'bystander-1',
      closedByStaff: false,
    });

    const stored = await reportIntakeRepository.findById(intake.id);
    expect(result).toEqual({
      closed: false,
      message: 'Only the reporter or a moderator can close this report.',
    });
    expect(stored?.status).toBe(ReportIntakeStatus.COLLECTING_EVIDENCE);
    expect(stored?.closed_at).toBeNull();
    expect(moderationQueueService.deleteReportThreadAttention).not.toHaveBeenCalled();
  });

  it('treats a repeated close of the same intake thread as a no-op', async () => {
    const { service, reportIntakeRepository } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());

    const first = await service.closeIntakeForThread({
      threadId: 'thread-1',
      closedById: 'reporter-1',
    });
    const firstStored = await reportIntakeRepository.findById(intake.id);
    const second = await service.closeIntakeForThread({
      threadId: 'thread-1',
      closedById: 'reporter-1',
    });
    const secondStored = await reportIntakeRepository.findById(intake.id);

    expect(first.closed).toBe(true);
    expect(second).toEqual({
      closed: true,
      message: 'This report is closed.',
      shouldArchiveThread: true,
    });
    expect(secondStored?.status).toBe(ReportIntakeStatus.CLOSED_BY_REPORTER);
    expect(secondStored?.closed_at).toEqual(firstStored?.closed_at);
  });

  it('closes the current intake thread from the close button for reporter or staff', async () => {
    const { service, reportIntakeRepository, moderationQueueService } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());

    const result = await service.closeIntakeForThread({
      threadId: 'thread-1',
      closedById: 'staff-1',
      closedByStaff: true,
    });

    const stored = await reportIntakeRepository.findById(intake.id);
    expect(result).toEqual({
      closed: true,
      message: 'Report cancelled. No report was submitted.',
      shouldArchiveThread: true,
    });
    expect(stored?.status).toBe(ReportIntakeStatus.CLOSED_BY_REPORTER);
    expect(stored?.metadata).toMatchObject({
      closed_by: 'staff-1',
      closed_reason: 'staff_request',
      closed_by_staff: true,
    });
    expect(moderationQueueService.deleteReportThreadAttention).toHaveBeenCalledWith(intake.id);
  });

  it('archives submitted intake threads from the close button with closeout copy', async () => {
    const { service, reportIntakeRepository, moderationQueueService } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    await service.markSubmitted({
      intakeId: intake.id,
      targetUserId: 'user-1',
      submittedById: 'reporter-1',
    });

    const result = await service.closeIntakeForThread({
      threadId: 'thread-1',
      closedById: 'reporter-1',
    });

    const stored = await reportIntakeRepository.findById(intake.id);
    expect(result).toEqual({
      closed: true,
      message: 'Report submitted.',
      shouldArchiveThread: true,
    });
    expect(stored?.status).toBe(ReportIntakeStatus.SUBMITTED);
    expect(stored?.metadata).toMatchObject({
      thread_closed_by: 'reporter-1',
      thread_closed_reason: 'submitted_thread_close',
    });
    expect(moderationQueueService.deleteReportThreadAttention).toHaveBeenCalledWith(intake.id);
  });
});
