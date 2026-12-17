import { ReportIntakeStatus } from '../../repositories/types';
import { ReportCandidate } from '../../services/ReportCandidateService';
import {
  preparePrompt,
  buildCandidate,
  buildService,
  buildMessage,
  buildIntakeThread,
  reporterConfirmation,
} from './reportIntakeServiceTestHarness';
import { buildPrompt, reportThread } from '../fakes/reportIntakeMessages';

describe('ReportIntakeService', () => {
  it('unpublished prompt keeps disabled controls until persistence succeeds', async () => {
    const { service, reportIntakeRepository, intake, prompt, send, message } =
      await preparePrompt();
    prompt.edit.mockImplementationOnce(async () => {
      expect((await reportIntakeRepository.findById(intake.id))?.metadata).toMatchObject({
        last_confirmation_prompt_message_id: prompt.id,
      });
    });
    await service.handleThreadMessage(message);
    const rows = send.mock.calls[0][0].components;
    expect(
      rows
        .flatMap((row: { components: { data: { disabled: boolean } }[] }) => row.components)
        .every((button: { data: { disabled: boolean } }) => button.data.disabled)
    ).toBe(true);
    expect(prompt.edit).toHaveBeenCalledWith({ components: expect.any(Array) });
    expect(
      prompt.edit.mock.calls[0][0].components
        .flatMap((row: { components: { data: { disabled: boolean } }[] }) => row.components)
        .every((button: { data: { disabled: boolean } }) => button.data.disabled === false)
    ).toBe(true);
    expect((await reportIntakeRepository.findById(intake.id))?.metadata).toMatchObject({
      confirmation_prompt_message_ids: [prompt.id],
    });
  });

  it('lost publication write leaves the new prompt disabled', async () => {
    const { service, reportIntakeRepository, prompt, message } = await preparePrompt();
    jest.spyOn(reportIntakeRepository, 'updateIfCurrent').mockResolvedValue(null);
    await service.handleThreadMessage(message);
    expect(prompt.edit).toHaveBeenCalledWith({ components: [] });
    expect(prompt.edit).not.toHaveBeenCalledWith({
      components: expect.arrayContaining([expect.anything()]),
    });
  });

  it('exhausted pending collisions keep evidence and ask for moderator review', async () => {
    const { service, reportIntakeRepository, intake, message, send, candidateService } =
      await preparePrompt();
    jest.spyOn(reportIntakeRepository, 'updateIfCurrent').mockResolvedValue(null);
    await service.handleThreadMessage(message);
    expect(send).toHaveBeenLastCalledWith({
      content:
        "Drasil couldn't prepare the confirmation buttons. Please ask a moderator to review this thread.",
      components: [],
      allowedMentions: { parse: [] },
    });
    expect((await reportIntakeRepository.listEvidence(intake.id)).length).toBeGreaterThan(0);
    expect(candidateService.resolvePlatformBackedCandidates).toHaveBeenCalledTimes(1);
    expect(reportIntakeRepository.updateIfCurrent).toHaveBeenCalledTimes(2);
  });

  it('a selection winning the last pending collision suppresses the unavailable-prompt warning', async () => {
    const { service, reportIntakeRepository, intake, message, send } = await preparePrompt();
    jest
      .spyOn(reportIntakeRepository, 'updateIfCurrent')
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async () => {
        await reportIntakeRepository.update(intake.id, {
          status: ReportIntakeStatus.SUBMITTED,
          confirmedTargetUserId: 'user-1',
        });
        return null;
      });
    await service.handleThreadMessage(message);
    expect(send.mock.calls.some(([payload]) => payload.content.includes("couldn't prepare"))).toBe(
      false
    );
    expect((await reportIntakeRepository.findById(intake.id))?.status).toBe(
      ReportIntakeStatus.SUBMITTED
    );
  });

  it('a retry does not reintroduce a candidate rejected by the newer snapshot', async () => {
    const { service, reportIntakeRepository, intake, message, send } = await preparePrompt();
    const update = reportIntakeRepository.updateIfCurrent.bind(reportIntakeRepository);
    jest
      .spyOn(reportIntakeRepository, 'updateIfCurrent')
      .mockImplementationOnce(async (snapshot, data) => {
        await reportIntakeRepository.update(intake.id, {
          metadata: { rejected_candidate_ids: ['user-1'] },
        });
        return update(snapshot, data);
      });
    await service.handleThreadMessage(message);
    expect((await reportIntakeRepository.findById(intake.id))?.metadata).toMatchObject({
      rejected_candidate_ids: ['user-1'],
      candidate_suggestions: [],
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('enable failure preserves evidence and asks for moderator review', async () => {
    const { service, reportIntakeRepository, intake, prompt, send, message } =
      await preparePrompt();
    prompt.edit.mockRejectedValueOnce(new Error('Discord denied edit'));
    await service.handleThreadMessage(message);
    expect((await reportIntakeRepository.listEvidence(intake.id)).length).toBeGreaterThan(0);
    expect((await reportIntakeRepository.findById(intake.id))?.metadata).toMatchObject({
      last_confirmation_prompt_message_id: prompt.id,
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          "Drasil couldn't enable the confirmation buttons. Please ask a moderator to review this thread.",
      })
    );
  });

  it('closeout overlapping enable cannot leave active confirmation controls', async () => {
    const { service, reportIntakeRepository, intake, prompt, message } = await preparePrompt();
    prompt.edit.mockImplementationOnce(async () => {
      await service.closeIntakeForThread({ threadId: 'thread-1', closedById: 'reporter-1' });
    });
    await service.handleThreadMessage(message);
    expect((await reportIntakeRepository.findById(intake.id))?.status).toBe(
      ReportIntakeStatus.CLOSED_BY_REPORTER
    );
    expect(prompt.edit).toHaveBeenLastCalledWith({ components: [] });
  });

  it('replacement retires earlier tracked prompts', async () => {
    const { service, candidateService, intake, threadManager, send, message } =
      await preparePrompt();
    await service.handleThreadMessage(message);
    (candidateService.resolvePlatformBackedCandidates as jest.Mock).mockResolvedValueOnce([
      buildCandidate('user-2'),
    ]);
    send.mockResolvedValueOnce(buildPrompt('prompt-2'));
    await service.handleThreadMessage(message);
    expect(threadManager.retireReportConfirmationPrompts).toHaveBeenCalledWith(
      expect.objectContaining({ id: intake.id }),
      ['prompt-1']
    );
  });

  it.each(['confirm', 'reject'])(
    'retires confirmation controls after %s and preserves outcome when cleanup fails',
    async (action) => {
      const { service, intake, reportIntakeRepository, threadManager, message } =
        await preparePrompt();
      await service.handleThreadMessage(message);
      (threadManager.retireReportConfirmationPrompts as jest.Mock).mockRejectedValueOnce(
        new Error('cleanup denied')
      );
      const metadata = (await reportIntakeRepository.findById(intake.id))?.metadata;
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
        throw new Error('Missing prompt metadata');
      const token = metadata.last_confirmation_prompt_token;
      const result =
        action === 'confirm'
          ? await service.confirmCandidate(reporterConfirmation(intake.id))
          : await service.rejectCandidates({
              intakeId: intake.id,
              promptToken: String(token),
              rejectedById: 'reporter-1',
              promptMessageId: 'prompt-1',
            });
      expect(result).toMatchObject(action === 'confirm' ? { confirmed: true } : { rejected: true });
      expect(threadManager.retireReportConfirmationPrompts).toHaveBeenCalledWith(
        expect.objectContaining({ id: intake.id }),
        ['prompt-1']
      );
    }
  );

  it('a moderator note cannot discard a reporter candidate resolved concurrently', async () => {
    let releaseReporter!: () => void;
    let reporterReached!: () => void;
    const reporterCandidates = new Promise<ReportCandidate[]>((resolve) => {
      releaseReporter = () => resolve([buildCandidate()]);
    });
    const reporterStarted = new Promise<void>((resolve) => {
      reporterReached = resolve;
    });
    const { service, reportIntakeRepository } = buildService({
      resolvePlatformBackedCandidates: jest.fn(async () => {
        reporterReached();
        return reporterCandidates;
      }),
    });
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    const prompts = [buildPrompt('losing-prompt'), buildPrompt('current-prompt')];
    const send = jest.fn().mockResolvedValueOnce(prompts[0]).mockResolvedValueOnce(prompts[1]);
    const channel = { id: 'thread-1', isThread: () => true, send };
    const reporting = service.handleThreadMessage(
      buildMessage({ id: 'reporter-message', channel })
    );
    await reporterStarted;
    await service.handleThreadMessage(
      buildMessage({
        id: 'staff-message',
        author: { id: 'staff-1', bot: false },
        content: 'Moderator note',
        channel,
      })
    );
    releaseReporter();
    await reporting;
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      status: ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
      metadata: {
        candidate_suggestions: [expect.objectContaining({ discordUserId: 'user-1' })],
        last_confirmation_prompt_message_id: 'current-prompt',
      },
    });
    expect(prompts[0].edit).toHaveBeenCalledWith({ components: [] });
    expect(prompts[1].edit).toHaveBeenCalledWith({ components: expect.any(Array) });
    expect(
      (await reportIntakeRepository.listEvidence(intake.id)).some(
        (entry) => entry.content === 'Moderator note'
      )
    ).toBe(true);
  });

  it('a retried prompt includes candidates from both overlapping reporter messages', async () => {
    const { service, reportIntakeRepository, candidateService } = buildService();
    const intake = await service.openIntakeFromThread(buildIntakeThread());
    (candidateService.resolvePlatformBackedCandidates as jest.Mock).mockImplementationOnce(
      async () => {
        await reportIntakeRepository.update(intake.id, {
          status: ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
          metadata: {
            candidate_suggestions: [buildCandidate('user-2')],
            preserved_note: 'newer',
            confirmation_prompt_message_ids: ['prior-prompt'],
          },
        });
        return [buildCandidate('user-1')];
      }
    );
    const prompt = buildPrompt('retry-prompt');
    const send = jest
      .fn()
      .mockResolvedValueOnce(buildPrompt('lost-prompt'))
      .mockResolvedValueOnce(prompt);
    await service.handleThreadMessage(
      buildMessage({ channel: { id: 'thread-1', isThread: () => true, send } })
    );
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: expect.stringContaining('User ID: `user-1`') })
    );
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: expect.stringContaining('User ID: `user-2`') })
    );
    expect((await reportIntakeRepository.findById(intake.id))?.metadata).toMatchObject({
      preserved_note: 'newer',
      candidate_suggestions: expect.arrayContaining([
        expect.objectContaining({ discordUserId: 'user-1' }),
        expect.objectContaining({ discordUserId: 'user-2' }),
      ]),
    });
    expect(prompt.edit).toHaveBeenCalledWith({ components: expect.any(Array) });
  });

  it('an older tracked prompt cannot select a still-suggested candidate', async () => {
    const { service, intake, message } = await preparePrompt();
    await service.handleThreadMessage(message);
    expect(
      await service.confirmCandidate({
        intakeId: intake.id,
        targetUserId: 'user-1',
        confirmedById: 'reporter-1',
        promptMessageId: 'older-prompt',
      })
    ).toMatchObject({
      confirmed: false,
      message: 'Use the latest confirmation message in this thread.',
    });
  });

  it('publication persistence exception retires the disabled new prompt', async () => {
    const { service, reportIntakeRepository, intake, prompt, message } = await preparePrompt();
    jest
      .spyOn(reportIntakeRepository, 'updateIfCurrent')
      .mockRejectedValueOnce(new Error('database failed'));
    await expect(
      service.recordAgentAnalysis({
        intakeId: intake.id,
        message,
        candidates: [buildCandidate()],
        evidenceCount: 1,
        imageCount: 0,
      })
    ).rejects.toThrow('database failed');
    expect(prompt.edit).toHaveBeenCalledWith({ components: [] });
  });

  it('keeps legacy candidates without tracked prompt IDs usable', async () => {
    const { service, reportIntakeRepository, intake, message } = await preparePrompt();
    await service.handleThreadMessage(message);
    const metadata = (await reportIntakeRepository.findById(intake.id))?.metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
      throw new Error('Missing fixture metadata');
    const legacy = { ...metadata };
    delete legacy.confirmation_prompt_message_ids;
    delete legacy.last_confirmation_prompt_message_id;
    await reportIntakeRepository.update(intake.id, { metadata: legacy });
    expect(
      await service.confirmCandidate({
        intakeId: intake.id,
        targetUserId: 'user-1',
        confirmedById: 'reporter-1',
      })
    ).toMatchObject({ confirmed: true });
  });

  it.each([true, false])(
    'preserves safe identity formatting with username available: %s',
    async (hasUsername) => {
      const { service } = buildService({
        resolvePlatformBackedCandidates: jest.fn().mockResolvedValue([
          {
            ...buildCandidate(),
            username: hasUsername ? 'user`name' : null,
            displayName: 'Display`name',
          },
        ]),
      });
      await service.openIntakeFromThread(buildIntakeThread());
      const send = jest.fn().mockResolvedValue(buildPrompt());
      await service.handleThreadMessage(
        buildMessage({ channel: { id: 'thread-1', isThread: () => true, send } })
      );
      expect(send.mock.calls[0][0].content).toContain("`Display'name`");
      if (hasUsername) expect(send.mock.calls[0][0].content).toContain("@`user'name`");
      expect(send.mock.calls[0][0].content).toContain('User ID: `user-1`');
      expect(send.mock.calls[0][0].allowedMentions).toEqual({ parse: [] });
    }
  );

  it('numbers duplicate long-name matches and excludes the reporter from the match count', async () => {
    const candidates = [
      buildCandidate('reporter-1'),
      ...Array.from({ length: 6 }, (_, index) => ({
        ...buildCandidate(`user-${index + 1}`),
        displayName: 'Same name'.repeat(12),
      })),
    ];
    const { service } = buildService({
      resolvePlatformBackedCandidates: jest.fn().mockResolvedValue(candidates),
    });
    await service.openIntakeFromThread(buildIntakeThread());
    const send = jest.fn().mockResolvedValue(buildPrompt());
    const message = buildMessage({
      channel: { id: 'thread-1', isThread: jest.fn().mockReturnValue(true), send },
    });
    await service.handleThreadMessage(message);
    const payload = send.mock.calls[0][0];
    expect(payload.content).toContain('Who do you want to report?');
    expect(payload.content).toContain('Showing 5 of 6 matches.');
    expect(
      payload.components[0].components.map(
        (button: { data: { label: string } }) => button.data.label
      )
    ).toEqual(['Report 1', 'Report 2', 'Report 3', 'Report 4', 'Report 5']);
    expect(payload.components[1].components[0].data.label).toBe('None of these');
    expect(payload.allowedMentions).toEqual({ parse: [] });
  });

  it('keeps earlier candidate suggestions after later evidence has no candidates', async () => {
    const { service, reportIntakeRepository } = buildService({
      resolvePlatformBackedCandidates: jest
        .fn()
        .mockResolvedValueOnce([buildCandidate()])
        .mockResolvedValueOnce([]),
      extractCandidateSignals: jest.fn().mockReturnValue({
        mentions: [],
        explicitUserIds: [],
        messageLinks: [],
      }),
    });
    const intake = await service.openIntakeFromThread(buildIntakeThread());

    await service.handleThreadMessage(buildMessage({ id: 'message-1' }));
    await service.handleThreadMessage(
      buildMessage({ id: 'message-2', content: 'Additional context with no identifiable target.' })
    );

    const stored = await reportIntakeRepository.findById(intake.id);
    const result = await service.confirmCandidate(reporterConfirmation(intake.id));

    expect(stored?.metadata).toMatchObject({
      candidate_suggestions: [expect.objectContaining({ discordUserId: 'user-1' })],
    });
    expect(result.confirmed).toBe(true);
  });

  it('does not repost confirmation prompts for the same candidates in a different order', async () => {
    const channel = reportThread();
    const { service } = buildService({
      resolvePlatformBackedCandidates: jest
        .fn()
        .mockResolvedValueOnce([buildCandidate('user-1'), buildCandidate('user-2')])
        .mockResolvedValueOnce([buildCandidate('user-2'), buildCandidate('user-1')]),
    });
    await service.openIntakeFromThread(buildIntakeThread());

    await service.handleThreadMessage(buildMessage({ id: 'message-1', channel }));
    await service.handleThreadMessage(buildMessage({ id: 'message-2', channel }));

    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it('shows accumulated candidates in later confirmation prompts', async () => {
    const channel = reportThread();
    const { service } = buildService({
      resolvePlatformBackedCandidates: jest
        .fn()
        .mockResolvedValueOnce([buildCandidate('user-1')])
        .mockResolvedValueOnce([buildCandidate('user-2')]),
    });
    await service.openIntakeFromThread(buildIntakeThread());

    await service.handleThreadMessage(buildMessage({ id: 'message-1', channel }));
    await service.handleThreadMessage(buildMessage({ id: 'message-2', channel }));

    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(channel.send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('User ID: `user-1`'),
      })
    );
    expect(channel.send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('User ID: `user-2`'),
      })
    );
  });
});
