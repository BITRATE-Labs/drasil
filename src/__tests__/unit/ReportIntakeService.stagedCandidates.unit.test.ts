import { createBotReportActions } from '../../application/adapters/reports';
import type { ISecurityActionService } from '../../services/SecurityActionService';
import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import { type Client } from 'discord.js';
import { IConfigService } from '../../config/ConfigService';
import {
  InMemoryServerMemberRepository,
  InMemoryUserRepository,
} from '../fakes/inMemoryRepositories';
import { ReportIntakeService } from '../../services/ReportIntakeService';
import { preparePrompt, buildCandidate, savedCandidate } from './reportIntakeServiceTestHarness';
import { confirmedAnalysis } from '../fakes/reportIntakeAnalysis';

describe('ReportIntakeService', () => {
  it('hands a real staged reporter rejection to admin review and retires confirmation authority', async () => {
    const f = await preparePrompt();
    await f.service.handleThreadMessage(f.message);
    const current = (await f.reportIntakeRepository.findById(f.intake.id))!;
    const { metadata, analysis } = processingMetadata(current);
    analysis.outcome = confirmedAnalysis(buildCandidate());
    await f.reportIntakeRepository.update(current.id, {
      metadata: { ...metadata, analysis, last_confirmation_prompt_revision: 0 },
    });
    const evidenceBefore = await f.reportIntakeRepository.listEvidence(current.id);
    const publishOutcome = jest.fn(async () => {
      expect((await f.reportIntakeRepository.findById(current.id))?.status).toBe(
        'needs_admin_confirmation'
      );
    });
    const actions = createBotReportActions(
      {
        client: {} as Client,
        configService: f.configService,
        reportIntakeService: f.service,
        threadManager: f.threadManager,
        securityActionService: {} as ISecurityActionService,
        reportIntakeHandoffService: { publishOutcome, deliverPending: jest.fn() },
      },
      {
        loadFresh: async (guildId, userId) => ({
          guildId,
          userId,
          present: true,
          owner: false,
          permissions: '0',
          roleIds: [],
        }),
      }
    );
    const result = await actions.execute(
      {
        guildId: 'guild-1',
        requestId: 'reject',
        source: 'discord_interaction',
        actor: { kind: 'user', userId: 'reporter-1' },
      },
      {
        kind: 'reject_intake_candidates',
        intakeId: current.id,
        threadId: 'thread-1',
        promptMessageId: 'prompt-1',
        promptToken: String(metadata.last_confirmation_prompt_token),
        expectedEvidenceRevision: 0,
      }
    );
    expect(result).toMatchObject({ outcome: { status: 'rejected' } });
    expect(publishOutcome).toHaveBeenCalledWith(current.id);
    const saved = (await f.reportIntakeRepository.findById(current.id))!;
    expect(saved.status).toBe('needs_admin_confirmation');
    expect(saved.metadata).toMatchObject({
      analysis: {
        outcome: { kind: 'admin_review', reason: 'rejected' },
        handoff: { state: 'pending', reason: 'rejected' },
        presentation: { revision: 0, lease: null },
      },
      last_confirmation_prompt_candidate_ids: [],
    });
    expect(saved.analysis_due_at).toBeNull();
    expect(await f.reportIntakeRepository.listEvidence(current.id)).toHaveLength(
      evidenceBefore.length + 1
    );
  });

  it.each([
    { field: 'globalName' as const, currentName: 'Changed name', accepted: false },
    { field: 'globalName' as const, currentName: '  ALDER  ', accepted: true },
    { field: 'userId' as const, currentName: 'Changed name', accepted: true },
    { field: 'messageAuthor' as const, currentName: 'Changed name', accepted: true },
  ])(
    'revalidates $field before reporter acceptance: $accepted',
    async ({ field, currentName, accepted }) => {
      const f = await preparePrompt();
      await f.service.handleThreadMessage(f.message);
      jest.mocked(f.configService.getServerConfig).mockResolvedValue({
        settings: { report_intake_staged_enabled: true },
      } as Awaited<ReturnType<IConfigService['getServerConfig']>>);
      const current = (await f.reportIntakeRepository.findById(f.intake.id))!;
      const { metadata, analysis } = processingMetadata(current);
      analysis.outcome = confirmedAnalysis({ ...buildCandidate(), globalName: 'Alder' }, field);
      await f.reportIntakeRepository.update(current.id, {
        metadata: { ...metadata, analysis, last_confirmation_prompt_revision: 0 },
      });
      expect(
        await f.service.confirmCandidate(
          Object.assign(
            {
              intakeId: current.id,
              targetUserId: 'user-1',
              confirmedById: 'reporter-1',
              promptMessageId: 'prompt-1',
              expectedEvidenceRevision: 0,
            },
            {
              currentMember: {
                id: 'user-1',
                username: 'target-user-1',
                globalName: currentName,
                nickname: null,
                displayName: currentName,
              },
            }
          )
        )
      ).toMatchObject({ confirmed: accepted });
      expect((await f.reportIntakeRepository.findById(current.id))?.confirmed_target_user_id).toBe(
        accepted ? 'user-1' : null
      );
    }
  );

  it.each([true, false])('returns the presenter reconciliation result: %s', async (published) => {
    const f = await savedCandidate();
    const presenter = {
      reconcile: jest.fn().mockResolvedValue(published),
      presentClaim: jest.fn().mockResolvedValue(undefined),
    };
    const service = new ReportIntakeService(
      f.reportIntakeRepository,
      f.serverRepository,
      new InMemoryUserRepository(),
      new InMemoryServerMemberRepository(),
      f.configService,
      f.candidateService,
      f.threadManager,
      f.moderationQueueService,
      presenter
    );
    expect(await service.publishSavedConfirmation(f.intake.id, f.message)).toBe(published);
    expect(presenter.reconcile).toHaveBeenCalledWith(f.intake.id);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('shows the distinct global name and actual match field in saved confirmation', async () => {
    const f = await savedCandidate();
    const saved = f.read();
    const { analysis } = processingMetadata(saved);
    if (analysis.outcome?.kind !== 'confirm') throw new Error('Expected candidate');
    analysis.outcome.candidate = {
      ...analysis.outcome.candidate,
      username: 'opaque_account',
      globalName: 'Alder',
      nickname: 'Different nickname',
      displayName: 'Different nickname',
      matchedFields: ['globalName'],
    };
    saved.metadata = JSON.parse(JSON.stringify({ analysis }));
    expect(await f.service.publishSavedConfirmation(f.intake.id, f.message)).toBe(true);
    const content = f.send.mock.calls[0][0].content;
    expect(content).toContain('Alder');
    expect(content).toContain('opaque_account');
    expect(content).toContain('Different nickname');
    expect(content).toContain('Matched: account display name');
    expect(content).toContain('user-1');
  });

  it('publishes saved candidate controls disabled until persisted and binds the evidence revision', async () => {
    const { service, intake, message, prompt, send, read } = await savedCandidate();
    prompt.edit.mockImplementation(async (payload) => {
      if (payload.components.length)
        expect(read().metadata).toMatchObject({
          last_confirmation_prompt_revision: 0,
          last_confirmation_prompt_message_id: 'prompt-1',
        });
    });
    expect(await service.publishSavedConfirmation(intake.id, message)).toBe(true);
    const payload = send.mock.calls[0][0];
    expect(
      payload.components.every((row: { components: { data: { disabled: boolean } }[] }) =>
        row.components.every((button) => button.data.disabled)
      )
    ).toBe(true);
    expect(read().metadata).toMatchObject({
      last_confirmation_prompt_due_at: read().analysis_due_at.toISOString(),
    });
  });

  it('publishes the same saved candidate after an earlier prompt authorization was retired', async () => {
    const { service, intake, message, read } = await savedCandidate();
    const current = read();
    const metadata = current.metadata as Record<string, unknown>;
    metadata.last_confirmation_prompt_candidate_ids = ['user-1'];
    expect(await service.publishSavedConfirmation(intake.id, message)).toBe(true);
  });

  it('resumes enabling a persisted confirmation after publication was interrupted', async () => {
    const { service, intake, message, prompt, send, read } = await savedCandidate();
    expect(await service.publishSavedConfirmation(intake.id, message)).toBe(true);
    prompt.edit.mockClear();
    Object.assign(message.channel, {
      messages: { fetch: jest.fn().mockResolvedValue({ ...prompt, author: { id: 'bot' } }) },
    });
    Object.assign(message, { client: { user: { id: 'bot' } } });
    expect(read().metadata).toMatchObject({ last_confirmation_prompt_revision: 0 });
    expect(await service.publishSavedConfirmation(intake.id, message)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(prompt.edit).toHaveBeenCalledWith(
      expect.objectContaining({ components: expect.any(Array) })
    );
  });

  it('rechecks a changed revision before enabling saved controls', async () => {
    const { service, intake, message, prompt, reportIntakeRepository, read } =
      await savedCandidate();
    const save = jest.mocked(reportIntakeRepository.updateIfCurrent).getMockImplementation()!;
    jest
      .mocked(reportIntakeRepository.updateIfCurrent)
      .mockImplementationOnce(async (snapshot, input) => {
        const result = await save(snapshot, input);
        jest
          .mocked(reportIntakeRepository.findById)
          .mockResolvedValue({ ...read(), evidence_revision: 1 });
        return result;
      });
    expect(await service.publishSavedConfirmation(intake.id, message)).toBe(false);
    expect(prompt.edit).toHaveBeenCalledWith({ components: [] });
  });
});
