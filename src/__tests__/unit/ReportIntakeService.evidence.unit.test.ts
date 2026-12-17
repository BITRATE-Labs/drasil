import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import { Message } from 'discord.js';
import { IConfigService } from '../../config/ConfigService';
import { ReportIntakeEvidenceKind, ReportIntakeStatus } from '../../repositories/types';
import {
  stagedSetup,
  buildMessage,
  publishedStagedCandidate,
  buildCandidate,
} from './reportIntakeServiceTestHarness';
import { buildPrompt } from '../fakes/reportIntakeMessages';

function confirmationAtRevision(
  f: Awaited<ReturnType<typeof publishedStagedCandidate>>,
  expectedEvidenceRevision: number
) {
  return {
    intakeId: f.intake.id,
    targetUserId: 'user-1',
    confirmedById: 'reporter-1',
    promptMessageId: f.prompt.id,
    expectedEvidenceRevision,
    currentMember: {
      ...buildCandidate(),
      id: 'user-1',
      username: 'target-user-1',
      displayName: 'Target user-1',
    },
  };
}

describe('ReportIntakeService', () => {
  it('saves one complete screenshot-only revision without a separate acknowledgment', async () => {
    const {
      service,
      reportIntakeRepository,
      intake,
      message,
      send,
      candidateService,
      moderationQueueService,
    } = await stagedSetup();
    message.content = '';
    send.mockImplementation(async () => {
      expect(await reportIntakeRepository.listEvidence(intake.id)).toHaveLength(1);
      return buildPrompt();
    });
    await Promise.all([service.handleThreadMessage(message), service.handleThreadMessage(message)]);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 1,
      analysis_due_at: expect.any(Date),
    });
    expect(await reportIntakeRepository.listEvidence(intake.id)).toEqual([
      expect.objectContaining({ kind: ReportIntakeEvidenceKind.SCREENSHOT }),
    ]);
    expect(send).not.toHaveBeenCalled();
    expect(candidateService.resolvePlatformBackedCandidates).not.toHaveBeenCalled();
    expect(moderationQueueService.recordReportThreadAttention).not.toHaveBeenCalled();
  });

  it('marks a known inaccessible edit unavailable and clears it on same-version recovery', async () => {
    const { service, reportIntakeRepository, intake, message } = await stagedSetup();
    await service.handleThreadMessage(message);
    const partial = buildMessage({
      partial: true,
      author: null,
      fetch: jest.fn().mockRejectedValue(new Error('missing access')),
    });
    await service.handleThreadMessageUpdate(partial);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      metadata: {
        analysis: { sources: { 'message-1': { availability: 'unavailable', sourceVersion: 0 } } },
      },
    });
    const fetch = jest.fn().mockResolvedValue(message);
    await service.handleThreadMessageUpdate(buildMessage({ fetch }));
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 3,
      metadata: {
        analysis: { sources: { 'message-1': { availability: 'available', sourceVersion: 0 } } },
      },
    });
    expect(await reportIntakeRepository.listEvidence(intake.id)).toHaveLength(2);
  });

  it('rejects a cached create paused after reading an available intake when a failed update commits', async () => {
    const { service, reportIntakeRepository, intake, message } = await stagedSetup();
    await service.handleThreadMessage(message);
    const findByThread = reportIntakeRepository.findByThreadId.bind(reportIntakeRepository);
    let reportRead: () => void = () => undefined;
    const read = new Promise<void>((resolve) => {
      reportRead = resolve;
    });
    let releaseCreate: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    jest
      .spyOn(reportIntakeRepository, 'findByThreadId')
      .mockImplementationOnce(async (threadId) => {
        const snapshot = await findByThread(threadId);
        reportRead();
        await held;
        return snapshot;
      });
    const create = service.handleThreadMessage(message);
    await read;
    await service.handleThreadMessageUpdate(
      buildMessage({
        partial: true,
        author: null,
        fetch: jest.fn().mockRejectedValue(new Error('missing access')),
      })
    );
    const afterFailure = await reportIntakeRepository.findById(intake.id);
    releaseCreate();
    await create;
    expect(await reportIntakeRepository.findById(intake.id)).toEqual(afterFailure);
  });

  it('rejects a fetched recovery begun before a newer unavailable observation', async () => {
    const { service, reportIntakeRepository, intake, message } = await stagedSetup();
    await service.handleThreadMessage(message);
    const failedMessage = buildMessage({
      partial: true,
      author: null,
      fetch: jest.fn().mockRejectedValue(new Error('missing access')),
    });
    await service.handleThreadMessageUpdate(failedMessage);
    let reportFetch: () => void = () => undefined;
    const fetching = new Promise<void>((resolve) => {
      reportFetch = resolve;
    });
    let completeFetch = (message: Message): void => {
      void message;
    };
    const fetched = new Promise<Message>((resolve) => {
      completeFetch = resolve;
    });
    const recovery = service.handleThreadMessageUpdate(
      buildMessage({
        fetch: jest.fn().mockImplementation(() => {
          reportFetch();
          return fetched;
        }),
      })
    );
    await fetching;
    await service.handleThreadMessageUpdate(failedMessage);
    const afterNewerFailure = await reportIntakeRepository.findById(intake.id);
    completeFetch(message);
    await recovery;
    expect(await reportIntakeRepository.findById(intake.id)).toEqual(afterNewerFailure);
  });

  it('does not clear source unavailability from a delayed cached create', async () => {
    const { service, reportIntakeRepository, intake, message } = await stagedSetup();
    await service.handleThreadMessage(message);
    const fetch = jest.fn().mockRejectedValue(new Error('missing access'));
    await service.handleThreadMessageUpdate(buildMessage({ partial: true, author: null, fetch }));
    await service.handleThreadMessage(buildMessage({ fetch }));
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 2,
      metadata: { analysis: { sources: { 'message-1': { availability: 'unavailable' } } } },
    });
  });

  it('does not authorize unknown inaccessible partial messages', async () => {
    const { service, reportIntakeRepository, intake } = await stagedSetup();
    await service.handleThreadMessageUpdate(
      buildMessage({
        partial: true,
        author: null,
        fetch: jest.fn().mockRejectedValue(new Error('missing access')),
      })
    );
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 0,
    });
  });

  it('tombstones a delete before the first create without inventing its author', async () => {
    const { service, reportIntakeRepository, intake, message } = await stagedSetup();
    await service.handleThreadMessageDelete({
      guildId: 'other-guild',
      threadId: 'thread-1',
      messageId: message.id,
    });
    await service.handleThreadMessageDelete({
      guildId: 'guild-1',
      threadId: 'other-thread',
      messageId: message.id,
    });
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 0,
    });
    await service.handleThreadMessageDelete({
      guildId: 'guild-1',
      threadId: 'thread-1',
      messageId: message.id,
    });
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 0,
      analysis_due_at: null,
      metadata: {
        analysis: { sources: { 'message-1': { operation: 'delete', sourceAuthorId: null } } },
      },
    });
    await service.handleThreadMessage(message);
    expect(await reportIntakeRepository.listEvidence(intake.id)).toHaveLength(0);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 0,
      analysis_due_at: null,
    });
  });

  it.each([
    { deletion: 'unknown', enabled: true },
    { deletion: 'unknown', enabled: false },
    { deletion: 'duplicate', enabled: true },
    { deletion: 'duplicate', enabled: false },
  ])(
    'preserves published confirmation after $deletion deletion with processing enabled=$enabled',
    async ({ deletion, enabled }) => {
      const f = await publishedStagedCandidate(deletion === 'duplicate');
      const before = (await f.reportIntakeRepository.findById(f.intake.id))!;
      const beforeMetadata = processingMetadata(before);
      const evidence = await f.reportIntakeRepository.listEvidence(f.intake.id);
      const sends = f.send.mock.calls.length;
      jest.mocked(f.configService.getServerConfig).mockResolvedValue({
        settings: { report_intake_staged_enabled: enabled },
      } as Awaited<ReturnType<IConfigService['getServerConfig']>>);
      await f.serverRepository.updateSettings('guild-1', { report_intake_staged_enabled: enabled });

      expect(
        await f.service.handleThreadMessageDelete({
          guildId: 'guild-1',
          threadId: 'thread-1',
          messageId: deletion === 'unknown' ? 'untracked-bot-message' : f.message.id,
        })
      ).toBe(true);

      const after = (await f.reportIntakeRepository.findById(f.intake.id))!;
      const { metadata, analysis } = processingMetadata(after);
      expect(after).toMatchObject({
        evidence_revision: before.evidence_revision,
        analysis_revision: before.analysis_revision,
        analysis_due_at: before.analysis_due_at,
        status: before.status,
        confirmed_target_user_id: null,
      });
      expect(analysis.outcome).toEqual(beforeMetadata.analysis.outcome);
      expect(analysis.presentation).toEqual(beforeMetadata.analysis.presentation);
      expect(metadata.last_confirmation_prompt_token).toBe(
        beforeMetadata.metadata.last_confirmation_prompt_token
      );
      expect(metadata.last_confirmation_prompt_message_id).toBe(f.prompt.id);
      expect(metadata.last_confirmation_prompt_revision).toBe(before.evidence_revision);
      expect(
        analysis.sources[deletion === 'unknown' ? 'untracked-bot-message' : f.message.id]
      ).toMatchObject({
        operation: 'delete',
        sourceAuthorId: deletion === 'unknown' ? null : 'reporter-1',
      });
      expect(f.threadManager.retireReportConfirmationPrompts).not.toHaveBeenCalled();
      expect(f.prompt.edit).not.toHaveBeenCalledWith({ components: [] });
      expect(f.send).toHaveBeenCalledTimes(sends);
      expect(await f.reportIntakeRepository.listEvidence(f.intake.id)).toEqual(evidence);
      expect(await f.reportIntakeRepository.claimAnalysis(new Date(), 30_000)).toBeNull();
      expect(await f.reportIntakeRepository.claimPendingPresentation(new Date())).toBeNull();
      expect(f.candidateService.resolveIdentity).not.toHaveBeenCalled();
      expect(f.candidateService.resolvePlatformBackedCandidates).not.toHaveBeenCalled();
      expect(
        await f.service.confirmCandidate(confirmationAtRevision(f, before.evidence_revision))
      ).toMatchObject({ confirmed: enabled });
    }
  );

  it('retires published confirmation when deleting eligible evidence with processing disabled', async () => {
    const f = await publishedStagedCandidate();
    const before = (await f.reportIntakeRepository.findById(f.intake.id))!;
    jest.mocked(f.configService.getServerConfig).mockResolvedValue({
      settings: { report_intake_staged_enabled: false },
    } as Awaited<ReturnType<IConfigService['getServerConfig']>>);
    await f.serverRepository.updateSettings('guild-1', { report_intake_staged_enabled: false });

    await f.service.handleThreadMessageDelete({
      guildId: 'guild-1',
      threadId: 'thread-1',
      messageId: f.message.id,
    });

    const after = (await f.reportIntakeRepository.findById(f.intake.id))!;
    expect(after.evidence_revision).toBe(before.evidence_revision + 1);
    const { metadata, analysis } = processingMetadata(after);
    expect(analysis.outcome).toBeNull();
    expect(analysis.sources[f.message.id]).toMatchObject({
      operation: 'delete',
      sourceAuthorId: 'reporter-1',
    });
    expect(metadata.last_confirmation_prompt_token).toBeUndefined();
    expect(metadata.last_confirmation_prompt_message_id).toBeUndefined();
    expect(f.threadManager.retireReportConfirmationPrompts).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.intake.id }),
      [f.prompt.id]
    );
    expect(
      await f.service.confirmCandidate(confirmationAtRevision(f, before.evidence_revision))
    ).toMatchObject({ confirmed: false });
    expect(
      (await f.reportIntakeRepository.findById(f.intake.id))?.confirmed_target_user_id
    ).toBeNull();
  });

  it('fetches the current authorized edit instead of trusting an old update payload', async () => {
    const { service, reportIntakeRepository, intake, message } = await stagedSetup();
    await service.handleThreadMessage(message);
    const current = buildMessage({ content: 'current correction', editedTimestamp: 2000 });
    const fetch = jest.fn().mockResolvedValue(current);
    await service.handleThreadMessageUpdate(
      buildMessage({ content: 'stale update', editedTimestamp: 1000, fetch })
    );
    expect(fetch).toHaveBeenCalledWith(true);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 2,
    });
    expect(
      (await reportIntakeRepository.listEvidence(intake.id)).map((row) => row.content)
    ).toContain('current correction');
    expect(
      (await reportIntakeRepository.listEvidence(intake.id)).map((row) => row.content)
    ).not.toContain('stale update');
  });

  it('keeps staged ownership and retires stale confirmation after disabling processing', async () => {
    const f = await stagedSetup();
    await f.service.handleThreadMessage(f.message);
    const saved = (await f.reportIntakeRepository.findById(f.intake.id))!;
    const { metadata, analysis } = processingMetadata(saved);
    await f.reportIntakeRepository.update(saved.id, {
      status: ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
      metadata: {
        ...metadata,
        analysis,
        last_confirmation_prompt_message_id: 'old-prompt',
        last_confirmation_prompt_revision: 1,
        last_confirmation_prompt_token: 'old-token',
        last_confirmation_prompt_candidate_ids: ['user-1'],
        candidate_suggestions: [buildCandidate()],
      },
    });
    jest.mocked(f.configService.getServerConfig).mockResolvedValue({
      settings: {
        report_intake_staged_enabled: false,
      },
    } as Awaited<ReturnType<IConfigService['getServerConfig']>>);
    await f.service.handleThreadMessage(
      buildMessage({ id: 'correction', content: 'That person is not the target' })
    );
    expect(await f.reportIntakeRepository.findById(saved.id)).toMatchObject({
      evidence_revision: 2,
    });
    expect(
      await f.service.confirmCandidate({
        intakeId: saved.id,
        targetUserId: 'user-1',
        confirmedById: 'reporter-1',
        promptMessageId: 'old-prompt',
        expectedEvidenceRevision: 1,
      })
    ).toMatchObject({ confirmed: false });
    const edited = buildMessage({ content: 'Edited allegation', editedTimestamp: 2000 });
    await f.service.handleThreadMessageUpdate(
      buildMessage({ fetch: jest.fn().mockResolvedValue(edited) })
    );
    await f.service.handleThreadMessageDelete({
      guildId: 'guild-1',
      threadId: 'thread-1',
      messageId: 'message-1',
    });
    expect(await f.reportIntakeRepository.findById(saved.id)).toMatchObject({
      evidence_revision: 4,
      metadata: { analysis: { sources: { 'message-1': { operation: 'delete' } } } },
    });
    expect(f.threadManager.retireReportConfirmationPrompts).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining(['old-prompt'])
    );
    expect(f.candidateService.resolvePlatformBackedCandidates).not.toHaveBeenCalled();
  });

  it('preserves explicit closure when new staged evidence arrives', async () => {
    const { service, reportIntakeRepository, intake, message } = await stagedSetup();
    await reportIntakeRepository.update(intake.id, {
      closedAt: new Date(),
      status: ReportIntakeStatus.CLOSED_BY_REPORTER,
    });
    await service.handleThreadMessage(message);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 0,
      analysis_due_at: null,
    });
    expect(await reportIntakeRepository.listEvidence(intake.id)).toHaveLength(0);
  });

  it('accepts staff corrections and retains author association for deletion', async () => {
    const { service, reportIntakeRepository, intake } = await stagedSetup();
    const message = buildMessage({
      author: { id: 'staff', bot: false },
      guild: {
        id: 'guild-1',
        roles: { fetch: jest.fn().mockResolvedValue(undefined) },
        members: { fetch: jest.fn().mockResolvedValue({ permissions: { has: () => true } }) },
      },
    });
    await service.handleThreadMessage(message);
    expect(await reportIntakeRepository.listEvidence(intake.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: ReportIntakeEvidenceKind.ADMIN_NOTE,
          content: message.content,
        }),
      ])
    );
    await service.handleThreadMessageDelete({
      guildId: 'guild-1',
      threadId: 'thread-1',
      messageId: message.id,
    });
    await service.handleThreadMessage(message);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 2,
      metadata: {
        analysis: { sources: { 'message-1': { operation: 'delete', sourceAuthorId: 'staff' } } },
      },
    });
  });

  it('saves concurrent distinct evidence without acknowledgment messages', async () => {
    const { service, reportIntakeRepository, intake, message, send } = await stagedSetup();
    await Promise.all([
      service.handleThreadMessage(message),
      service.handleThreadMessage(buildMessage({ id: 'message-2', channel: message.channel })),
    ]);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 2,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps accepted evidence without requiring a separate acknowledgment', async () => {
    const { service, reportIntakeRepository, intake, message, send } = await stagedSetup();
    send.mockRejectedValue(new Error('transport unavailable'));
    await expect(service.handleThreadMessage(message)).resolves.toBe(true);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 1,
    });
    expect(await reportIntakeRepository.listEvidence(intake.id)).toHaveLength(2);
  });

  it('retains original versions and rejects reversed edits', async () => {
    const { service, reportIntakeRepository, intake, message } = await stagedSetup();
    await service.handleThreadMessage(message);
    const newer = buildMessage({ content: 'corrected subject', editedTimestamp: 2000 });
    await service.handleThreadMessage(newer);
    await service.handleThreadMessage(
      buildMessage({ content: 'older subject', editedTimestamp: 1000 })
    );
    const evidence = await reportIntakeRepository.listEvidence(intake.id);
    expect(
      evidence
        .filter((row) => row.kind === ReportIntakeEvidenceKind.REPORTER_TEXT)
        .map((row) => row.content)
    ).toEqual(['I want to report this message link', 'corrected subject']);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 2,
    });
  });

  it('does not mutate unrelated channels or unauthorized users', async () => {
    const { service, reportIntakeRepository, intake, message } = await stagedSetup();
    const guild = {
      id: 'guild-1',
      roles: { fetch: jest.fn().mockResolvedValue(undefined) },
      members: {
        fetch: jest
          .fn()
          .mockResolvedValue({ permissions: { has: () => false }, roles: { cache: new Map() } }),
      },
    };
    await service.handleThreadMessage(
      buildMessage({ author: { id: 'outsider', bot: false }, guild })
    );
    await service.handleThreadMessage(buildMessage({ guild: { id: 'other-guild' } }));
    await service.handleThreadMessage(
      buildMessage({ channel: { id: 'other-thread', isThread: () => true } })
    );
    expect(await reportIntakeRepository.listEvidence(intake.id)).toHaveLength(0);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      evidence_revision: 0,
    });
    expect(message.channelId).toBe('thread-1');
  });

  it('retains submitted evidence without retargeting or scheduling identity analysis', async () => {
    const { service, reportIntakeRepository, intake, message } = await stagedSetup();
    await service.markSubmitted({
      intakeId: intake.id,
      targetUserId: 'target-1',
      submittedById: 'reporter-1',
    });
    await service.handleThreadMessage(message);
    expect(await reportIntakeRepository.findById(intake.id)).toMatchObject({
      status: ReportIntakeStatus.SUBMITTED,
      confirmed_target_user_id: 'target-1',
      evidence_revision: 1,
      analysis_due_at: null,
    });
  });
});
