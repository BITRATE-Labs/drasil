import type { ReportAnalysisOutcome, ReportIdentityExtraction } from '@drasil/application';
import { Client, Collection, type Message } from 'discord.js';
import { buildReportEvidenceBatch } from '../../utils/reportIntakeEvidence';
import {
  ReportCandidateService,
  type IReportCandidateService,
} from '../../services/ReportCandidateService';

import type { IThreadManager } from '../../services/ThreadManager';

import { IConfigService } from '../../config/ConfigService';
import {
  InMemoryReportIntakeRepository,
  InMemoryServerMemberRepository,
  InMemoryServerRepository,
  InMemoryUserRepository,
} from '../fakes/inMemoryRepositories';

import { IGPTService, ReportIntakeEvidenceExtraction } from '../../services/GPTService';

import { ReportIntakeAgentService } from '../../services/ReportIntakeAgentService';
import { ReportIntakeService, type IReportIntakeService } from '../../services/ReportIntakeService';
import { reportMessageBody, candidateFromEvidence } from '../fakes/reportIntakeMessages';

const buildCandidate = (discordUserId = 'user-1') =>
  candidateFromEvidence(discordUserId, 'intake evidence: explicit Discord ID or mention');

export const buildMessage = (overrides: Record<string, unknown> = {}): Message =>
  ({
    id: 'message-1',
    content: '',
    channelId: 'thread-1',
    guild: { id: 'guild-1' },
    ...reportMessageBody(),
    ...overrides,
  }) as unknown as Message;

export function buildServices() {
  const reportIntakeRepository = new InMemoryReportIntakeRepository();
  const serverRepository = new InMemoryServerRepository();
  const userRepository = new InMemoryUserRepository();
  const serverMemberRepository = new InMemoryServerMemberRepository();
  const configService = {
    getServerConfig: jest.fn().mockResolvedValue({
      settings: {
        report_ai_triage_enabled: true,
        report_ai_analyze_text: true,
        report_ai_analyze_images: true,
      },
    }),
  } as unknown as IConfigService;
  const candidateService: jest.Mocked<IReportCandidateService> = {
    resolveIdentity: jest.fn(),
    extractCandidateSignals: jest.fn().mockReturnValue({
      mentions: [],
      explicitUserIds: ['user-1'],
      messageLinks: [],
    }),
    resolvePlatformBackedCandidates: jest.fn().mockResolvedValue([]),
    resolveCandidatesFromSignals: jest.fn().mockResolvedValue([buildCandidate()]),
    searchMembersByName: jest.fn().mockResolvedValue([]),
  };
  const extraction: ReportIntakeEvidenceExtraction = {
    visibleNames: [],
    visibleUsernames: [],
    visibleUserIds: ['user-1'],
    visibleMessageLinks: [],
    quotedMessageText: [],
    platformHints: [],
    abuseSignals: ['screenshot shows suspicious contact request'],
    uncertainty: [],
    confidence: 0.88,
    analyzedImageCount: 1,
    model: 'gpt-test',
    promptVersion: 'report-intake-extraction-v1',
    isFallback: false,
  };
  const gptService: jest.Mocked<Pick<IGPTService, 'extractReportIntakeEvidence'>> = {
    extractReportIntakeEvidence: jest.fn().mockResolvedValue(extraction),
  };
  const intakeService = new ReportIntakeService(
    reportIntakeRepository,
    serverRepository,
    userRepository,
    serverMemberRepository,
    configService,
    candidateService,
    {
      retireReportConfirmationPrompts: jest.fn().mockResolvedValue(undefined),
    } as unknown as IThreadManager
  );
  const agentService = new ReportIntakeAgentService(
    reportIntakeRepository,
    configService,
    candidateService,
    intakeService,
    gptService as unknown as IGPTService
  );

  return {
    agentService,
    intakeService,
    reportIntakeRepository,
    candidateService,
    gptService,
    configService,
  };
}

export async function stagedFixture(content = 'Target displayed name') {
  const servers = new InMemoryServerRepository();
  await servers.getOrCreateServer('guild-1');
  await servers.updateSettings('guild-1', { report_intake_staged_enabled: true });
  const repository = new InMemoryReportIntakeRepository(servers);
  const intake = await repository.create({
    serverId: 'guild-1',
    reporterId: 'reporter-1',
    threadId: 'thread-1',
  });
  const message = buildMessage({
    content,
    createdTimestamp: 1,
    editedTimestamp: null,
    guildId: 'guild-1',
    attachments: new Collection(),
  });
  await repository.recordEvidenceBatch(buildReportEvidenceBatch(message, intake, 'upsert'));
  const claim = await repository.claimAnalysis(new Date(Date.now() + 15_000), 30_000);
  if (!claim) throw new Error('Expected a pending intake analysis');
  const ref = {
    evidenceId: 'evidence-1',
    messageId: 'message-1',
    sourceVersion: 1,
    role: 'reporter' as const,
    kind: 'text' as const,
  };
  const subject = {
    subjectId: 'target',
    role: 'target' as const,
    readability: 'clear' as const,
    sourceRefs: [ref],
    userIds: [],
    usernames: [],
    displayNames: ['Target'],
    messageLinks: [],
    uncertainty: [],
  };
  const extracted: ReportIdentityExtraction = {
    kind: 'extracted',
    subjects: [subject],
    contextLabels: [],
    includedEvidenceIds: ['evidence-1'],
    excludedEvidenceIds: [],
  };
  const gpt = { extractReportIdentity: jest.fn().mockResolvedValue(extracted) };
  const candidate = {
    candidateId: 'candidate',
    discordUserId: '12345678901234567',
    serverId: 'guild-1',
    username: 'target',
    globalName: null,
    nickname: null,
    displayName: 'Target',
    avatarUrl: null,
    sourceRefs: [ref],
    matchedFields: ['displayName' as const],
    subjectMatches: [
      {
        subjectId: subject.subjectId,
        sourceRefs: [ref],
        matchedFields: ['displayName' as const],
      },
    ],
  };
  const resolved: ReportAnalysisOutcome = {
    kind: 'confirm',
    candidate,
    coverage: {
      kind: 'complete',
      scannedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      memberCount: 1,
    },
    includedEvidenceIds: ['evidence-1'],
    excludedEvidenceIds: [],
  };
  const candidates = {
    resolveIdentity: jest.fn().mockResolvedValue(resolved),
    extractCandidateSignals: new ReportCandidateService().extractCandidateSignals,
  };
  const fetchMessage = jest.fn().mockResolvedValue(message);
  const channel = {
    id: 'thread-1',
    guildId: 'guild-1',
    isThread: () => true,
    messages: { fetch: fetchMessage },
  };
  const guild = { id: 'guild-1', channels: { fetch: jest.fn().mockResolvedValue(channel) } };
  const client = { guilds: { fetch: jest.fn().mockResolvedValue(guild) } };
  const config = {
    getServerConfig: jest
      .fn()
      .mockResolvedValue({ settings: { report_intake_staged_enabled: true } }),
  };
  const agent = new ReportIntakeAgentService(
    repository,
    config as unknown as IConfigService,
    candidates as unknown as IReportCandidateService,
    {} as IReportIntakeService,
    gpt as unknown as IGPTService,
    client as unknown as Client
  );
  const reserve = jest.fn().mockResolvedValue(true);
  return {
    repository,
    intake,
    claim,
    ref,
    subject,
    extracted,
    resolved,
    gpt,
    candidates,
    fetchMessage,
    message,
    agent,
    reserve,
    config,
    guild,
  };
}
