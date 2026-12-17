import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import type { IThreadManager } from '../../services/ThreadManager';
import { Message } from 'discord.js';
import { IConfigService } from '../../config/ConfigService';
import {
  InMemoryReportIntakeRepository,
  InMemoryServerMemberRepository,
  InMemoryServerRepository,
  InMemoryUserRepository,
} from '../fakes/inMemoryRepositories';
import { ReportIntakeStatus } from '../../repositories/types';
import type { IModerationQueueService } from '../../services/ModerationQueueService';
import { IReportCandidateService } from '../../services/ReportCandidateService';
import { ReportIntakeService } from '../../services/ReportIntakeService';
import {
  buildReporter,
  buildPrompt,
  reportMessageBody,
  candidateFromEvidence,
} from '../fakes/reportIntakeMessages';
import { confirmedAnalysis } from '../fakes/reportIntakeAnalysis';

export function buildIntakeThread() {
  return {
    serverId: 'guild-1',
    reporter: buildReporter(),
    threadId: 'thread-1',
    channelId: 'channel-1',
  };
}

export function reporterConfirmation(intakeId: string) {
  return {
    intakeId,
    targetUserId: 'user-1',
    promptMessageId: 'prompt-1',
    confirmedById: 'reporter-1',
  };
}

export const buildMessage = (overrides: Record<string, unknown> = {}): Message =>
  ({
    id: 'message-1',
    content: 'I want to report this message link',
    createdTimestamp: 0,
    editedTimestamp: null,
    channelId: 'thread-1',
    guild: { id: 'guild-1' },
    guildId: 'guild-1',
    ...reportMessageBody(),
    ...overrides,
  }) as unknown as Message;

export const buildCandidate = (discordUserId = 'user-1') =>
  candidateFromEvidence(discordUserId, 'validated Discord message link');

export function buildService(candidateOverrides: Partial<IReportCandidateService> = {}) {
  const serverRepository = new InMemoryServerRepository();
  const reportIntakeRepository = new InMemoryReportIntakeRepository(serverRepository);
  const userRepository = new InMemoryUserRepository();
  const serverMemberRepository = new InMemoryServerMemberRepository();
  const configService = {
    getServerConfig: jest.fn().mockResolvedValue({ settings: {} }),
  } as unknown as IConfigService;
  const candidateService: IReportCandidateService = {
    resolveIdentity: jest.fn(),
    extractCandidateSignals: jest.fn().mockReturnValue({
      mentions: [],
      explicitUserIds: [],
      messageLinks: [
        {
          guildId: 'guild-1',
          channelId: 'channel-1',
          messageId: 'source-message-1',
          url: 'https://discord.com/channels/guild-1/channel-1/source-message-1',
        },
      ],
    }),
    resolvePlatformBackedCandidates: jest.fn().mockResolvedValue([buildCandidate()]),
    resolveCandidatesFromSignals: jest.fn().mockResolvedValue([]),
    searchMembersByName: jest.fn().mockResolvedValue([]),
    ...candidateOverrides,
  };
  const moderationQueueService = {
    recordReportThreadAttention: jest.fn().mockResolvedValue(undefined),
    deleteReportThreadAttention: jest.fn().mockResolvedValue(undefined),
  } as unknown as IModerationQueueService;
  const threadManager = {
    retireReportConfirmationPrompts: jest.fn().mockResolvedValue(undefined),
  } as unknown as IThreadManager;
  const service = new ReportIntakeService(
    reportIntakeRepository,
    serverRepository,
    userRepository,
    serverMemberRepository,
    configService,
    candidateService,
    threadManager,
    moderationQueueService
  );

  return {
    service,
    serverRepository,
    configService,
    reportIntakeRepository,
    candidateService,
    moderationQueueService,
    threadManager,
  };
}

export async function preparePrompt() {
  const setup = buildService();
  const intake = await setup.service.openIntakeFromThread(buildIntakeThread());
  const prompt = buildPrompt();
  const send = jest.fn().mockResolvedValue(prompt);
  const message = buildMessage({ channel: { id: 'thread-1', isThread: () => true, send } });
  return { ...setup, intake, prompt, send, message };
}

export async function stagedSetup() {
  const setup = await preparePrompt();
  jest.mocked(setup.configService.getServerConfig).mockResolvedValue({
    settings: { report_intake_staged_enabled: true },
  } as Awaited<ReturnType<IConfigService['getServerConfig']>>);
  return setup;
}

export async function savedCandidate() {
  const setup = await stagedSetup();
  const { metadata, analysis } = processingMetadata(setup.intake);
  analysis.outcome = confirmedAnalysis(buildCandidate());
  // Model the persisted completion snapshot, including its confirmation deadline.
  const at = new Date();
  jest.spyOn(setup.reportIntakeRepository, 'findById').mockImplementation(async () => saved);
  let saved = {
    ...setup.intake,
    status: ReportIntakeStatus.NEEDS_REPORTER_CONFIRMATION,
    analysis_due_at: new Date(at.getTime() + 600_000),
    metadata: { ...metadata, analysis } as typeof setup.intake.metadata,
  };
  jest
    .spyOn(setup.reportIntakeRepository, 'updateIfCurrent')
    .mockImplementation(async (_intake, input) => {
      saved = { ...saved, metadata: input.metadata as typeof saved.metadata };
      return saved;
    });
  return { ...setup, read: () => saved };
}

export async function publishedStagedCandidate(deleteEarlierSource = false) {
  const f = await stagedSetup();
  await f.serverRepository.updateSettings('guild-1', { report_intake_staged_enabled: true });
  await f.service.handleThreadMessage(f.message);
  if (deleteEarlierSource) {
    await f.service.handleThreadMessageDelete({
      guildId: 'guild-1',
      threadId: 'thread-1',
      messageId: f.message.id,
    });
    await f.service.handleThreadMessage(
      buildMessage({ id: 'message-2', channel: f.message.channel })
    );
  }
  const at = new Date(Date.now() + 16_000);
  const claim = await f.reportIntakeRepository.claimAnalysis(at, 30_000);
  if (!claim) throw new Error('Expected analysis claim');
  expect(
    await f.reportIntakeRepository.completeAnalysis(claim, confirmedAnalysis(buildCandidate()), at)
  ).toBe(true);
  const presentation = await f.reportIntakeRepository.claimPendingPresentation(at, f.intake.id);
  if (!presentation) throw new Error('Expected presentation claim');
  expect(await f.service.publishSavedConfirmation(f.intake.id, f.message, presentation)).toBe(true);
  expect(
    await f.reportIntakeRepository.completePresentation(presentation, { kind: 'published' })
  ).toBe(true);
  jest.mocked(f.threadManager.retireReportConfirmationPrompts).mockClear();
  return f;
}
