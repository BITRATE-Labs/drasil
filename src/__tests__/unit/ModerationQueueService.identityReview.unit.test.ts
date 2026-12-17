import { ReportIntakeService, type IReportIntakeService } from '../../services/ReportIntakeService';
import { ReportCandidateService } from '../../services/ReportCandidateService';
import {
  InMemoryReportIntakeRepository,
  InMemoryServerRepository,
  InMemoryUserRepository,
  InMemoryServerMemberRepository,
} from '../fakes/inMemoryRepositories';
import { ReportInteractionHandler } from '../../controllers/ReportInteractionHandler';
import type { ReportSubmissionService } from '../../services/ReportSubmissionService';
import type { IThreadManager } from '../../services/ThreadManager';
import { processingMetadata } from '../../repositories/reportIntakeProcessing';
import { projectReportIntakeState } from '@drasil/application';
import {
  ActionRowBuilder,
  Collection,
  ButtonBuilder,
  type ButtonInteraction,
  type Client,
  type Message,
} from 'discord.js';
import type { IConfigService } from '../../config/ConfigService';
import { ModerationQueueItemType } from '../../repositories/types';
import { buildService, createReviewIntake, buildServer } from './moderationQueueServiceTestHarness';
import { FakeDiscordChannel, FakeDiscordMessage } from './moderationQueueServiceFixtures';

function unmatchedIdentityReview(
  intake: Awaited<ReturnType<typeof createReviewIntake>>
): Parameters<ReturnType<typeof buildService>['service']['upsertReportIdentityReview']>[0] {
  return {
    intake,
    revision: 0,
    outcome: {
      kind: 'admin_review',
      reason: 'no_match',
      candidates: [],
      coverage: { kind: 'unavailable', reason: 'transport' },
      includedEvidenceIds: [],
      excludedEvidenceIds: [],
    },
  };
}

describe('ModerationQueueService', () => {
  it.each([false, true])(
    'connects rendered review controls to the actual staff modals, acknowledged=%s',
    async (acknowledged) => {
      const repo = new InMemoryReportIntakeRepository();
      const f = buildService({ intakeRepository: repo });
      let intake = await createReviewIntake(repo);
      const outcome = processingMetadata(intake).analysis.outcome!;
      const first = await f.service.upsertReportIdentityReview({ intake, revision: 0, outcome });
      await repo.completePresentation(
        {
          intake,
          revision: 0,
          leaseToken: processingMetadata(intake).analysis.presentation!.lease!.token,
        },
        {
          kind: 'delivered',
          channelId: first.channelId!,
          messageId: first.messageId!,
          receipt: 'pending',
        }
      );
      if (acknowledged) {
        await f.attention.acknowledge(
          {
            guildId: 'guild-1',
            requestId: 'ack',
            source: 'discord_interaction',
            actor: { kind: 'user', userId: 'staff' },
          },
          { itemId: f.queueRepository.items[0].id }
        );
        intake = (await repo.claimPendingPresentation(new Date(Date.now() + 31_000), intake.id))!
          .intake;
        await f.service.upsertReportIdentityReview({ intake, revision: 0, outcome });
      }
      const message = f.channel.sentMessages[0];
      const rows = message.payload.components as ActionRowBuilder<ButtonBuilder>[];
      const entry = rows
        .flatMap((row) => row.components)
        .find((button) => 'label' in button.data && button.data.label === 'Admin Actions');
      expect(entry).toBeDefined();
      const staffGuild = {
        id: 'guild-1',
        roles: { fetch: jest.fn() },
        members: { fetch: jest.fn().mockResolvedValue({ permissions: { has: () => true } }) },
      };
      const client = {
        user: { id: 'bot' },
        guilds: { fetch: jest.fn().mockResolvedValue(staffGuild) },
        channels: { fetch: jest.fn().mockResolvedValue(null) },
      } as unknown as Client;
      const handler = new ReportInteractionHandler(
        client,
        {} as ReportSubmissionService,
        { getServerConfig: async () => ({ settings: {} }) } as unknown as IConfigService,
        {} as IThreadManager,
        { findIntakeById: async (id: string) => repo.findById(id) } as IReportIntakeService
      );
      const interaction = {
        guildId: 'guild-1',
        guild: staffGuild,
        channelId: f.channel.id,
        channel: null,
        user: { id: 'staff' },
        message,
        deferred: true,
        replied: false,
        editReply: jest.fn(),
        reply: jest.fn(),
        showModal: jest.fn(),
        memberPermissions: { has: () => true },
      } as unknown as ButtonInteraction;
      const entryId = entry!.data as { custom_id: string };
      await handler.handleReportIntakeAdminAction(interaction, entryId.custom_id);
      const decisions = (
        jest.mocked(interaction.editReply).mock.calls[0][0] as {
          components: ActionRowBuilder<ButtonBuilder>[];
        }
      ).components;
      for (const label of ['Confirm target', 'Resolve review']) {
        const button = decisions
          .flatMap((row) => row.components)
          .find((button) => 'label' in button.data && button.data.label === label)!;
        await handler.handleReportIntakeAdminAction(
          interaction,
          (button.data as { custom_id: string }).custom_id
        );
        expect(interaction.showModal).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              title:
                label === 'Confirm target' ? 'Confirm report target' : 'Resolve identity review',
            }),
          })
        );
      }
      const intakeService = new ReportIntakeService(
        repo,
        new InMemoryServerRepository(),
        new InMemoryUserRepository(),
        new InMemoryServerMemberRepository(),
        {
          getServerConfig: async () => ({ settings: { report_intake_staged_enabled: true } }),
        } as unknown as IConfigService,
        new ReportCandidateService(),
        {
          retireReportConfirmationPrompts: async (_intake, ids) => {
            if (ids.includes(message.id)) message.payload.components = [];
          },
        } as IThreadManager
      );
      expect(
        await intakeService.confirmCandidate({
          intakeId: intake.id,
          targetUserId: 'selected-target',
          confirmedById: 'staff',
          confirmedByStaff: true,
          expectedEvidenceRevision: 0,
          promptMessageId: message.id,
        })
      ).toMatchObject({ confirmed: true });
      expect(
        (message.payload.components as ActionRowBuilder<ButtonBuilder>[])
          .flatMap((row) => row.components)
          .some((button) => 'label' in button.data && button.data.label === 'Admin Actions')
      ).toBe(true);
      const token = projectReportIntakeState((await repo.findById(intake.id))!).submission!.token;
      await intakeService.beginConfirmedSubmission(intake.id, token);
      await intakeService.settleConfirmedSubmission(intake.id, token, 'unknown');
      const recovery = (await repo.claimPendingPresentation(new Date(), intake.id))!;
      await f.service.upsertReportIdentityReview({
        intake: recovery.intake,
        revision: 0,
        outcome: processingMetadata(recovery.intake).analysis.outcome!,
      });
      jest.mocked(interaction.editReply).mockClear();
      await handler.handleReportIntakeAdminAction(interaction, entryId.custom_id);
      const recoveryRows = (
        jest.mocked(interaction.editReply).mock.calls[0][0] as {
          components: ActionRowBuilder<ButtonBuilder>[];
        }
      ).components;
      const recover = recoveryRows
        .flatMap((row) => row.components)
        .find((button) => 'label' in button.data && button.data.label === 'Reconcile submission')!;
      expect(recover).toBeDefined();
      await handler.handleReportIntakeAdminAction(
        interaction,
        (recover.data as { custom_id: string }).custom_id
      );
      expect(interaction.showModal).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ title: 'Reconcile submission' }),
        })
      );
    }
  );

  it('shows at most five distinct candidates and actual matching fields with coverage context', async () => {
    const repository = new InMemoryReportIntakeRepository();
    const f = buildService({ intakeRepository: repository });
    const intake = await createReviewIntake(repository);
    const candidates = Array.from({ length: 6 }, (_, index) => ({
      candidateId: `candidate-${index}`,
      serverId: 'guild-1',
      discordUserId: `user-${index}`,
      username: `opaque_${index}`,
      globalName: 'Alder',
      displayName: `Nick ${index}`,
      nickname: `Nick ${index}`,
      avatarUrl: null,
      sourceRefs: [],
      matchedFields: ['globalName' as const],
      subjectMatches: [
        { subjectId: 'reported', sourceRefs: [], matchedFields: ['globalName' as const] },
      ],
    }));
    await f.service.upsertReportIdentityReview({
      intake,
      revision: 0,
      outcome: {
        kind: 'admin_review',
        reason: 'ambiguous',
        candidates,
        coverage: {
          kind: 'partial',
          memberCount: 1000,
          scannedAt: new Date().toISOString(),
          expiresAt: new Date().toISOString(),
          reason: 'page_limit',
        },
        includedEvidenceIds: [],
        excludedEvidenceIds: [],
      },
    });
    const fields = f.channel.sentMessages[0].embeds[0].fields!;
    expect(fields.filter((field) => field.name.startsWith('Candidate '))).toHaveLength(5);
    expect(fields.find((field) => field.name === 'Candidate 1')?.value).toContain(
      'Matched: account display name'
    );
    expect(fields.find((field) => field.name === 'Candidate 1')?.value).toContain('Alder');
    expect(fields.find((field) => field.name === 'Identity lookup')?.value).toContain(
      '6 candidates; partial coverage (1000 members checked). Showing 5'
    );
    expect(JSON.stringify(fields)).not.toContain('opaque_5');
  });

  it.each([true, false])(
    'checks configured non-administrator responder access, allowed=%s',
    async (allowed) => {
      const intakeRepository = new InMemoryReportIntakeRepository();
      const channel = new FakeDiscordChannel('queue-channel');
      channel.guild.roles.fetch.mockResolvedValue(
        new Collection([
          ['11111111111111111', { id: '11111111111111111', permissions: { has: () => false } }],
          ['unrelated-role', { id: 'unrelated-role', permissions: { has: () => true } }],
        ])
      );
      channel.permissionsFor.mockImplementation((subject) => ({
        has: () => subject?.id === 'bot' || (allowed && subject?.id === '11111111111111111'),
      }));
      const server = buildServer();
      server.admin_notification_role_id = null;
      server.settings = { ...server.settings, case_responder_role_ids: ['11111111111111111'] };
      const { service } = buildService({ intakeRepository, channel, server });
      const intake = await createReviewIntake(intakeRepository);
      const result = await service.upsertReportIdentityReview(unmatchedIdentityReview(intake));
      expect(result.delivered).toBe(allowed);
      expect(channel.send).toHaveBeenCalledTimes(allowed ? 1 : 0);
    }
  );

  it.each([true, false])('uses only an authorized fallback, available=%s', async (available) => {
    const intakeRepository = new InMemoryReportIntakeRepository();
    const channel = new FakeDiscordChannel('queue-channel');
    channel.permissionsFor.mockReturnValue({ has: () => false });
    const fallback = new FakeDiscordChannel('admin-channel');
    fallback.permissionsFor.mockReturnValue({ has: () => available });
    const { service, queueRepository } = buildService({
      intakeRepository,
      channel,
      fallback,
      server: { ...buildServer(), admin_channel_id: 'admin-channel' },
    });
    const intake = await createReviewIntake(intakeRepository);
    const result = await service.upsertReportIdentityReview(unmatchedIdentityReview(intake));
    expect(result.delivered).toBe(available);
    expect(channel.send).not.toHaveBeenCalled();
    expect(fallback.send).toHaveBeenCalledTimes(available ? 1 : 0);
    expect(queueRepository.items).toHaveLength(1);
  });

  it('publishes identity review through fallback while old ordinary cleanup is reserved and failing', async () => {
    const intakeRepository = new InMemoryReportIntakeRepository();
    const channel = new FakeDiscordChannel('queue-channel');
    channel.permissionsFor.mockReturnValue({ has: () => false });
    channel.messages.fetch.mockRejectedValue(
      Object.assign(new Error('old channel access denied'), { code: 50013 })
    );
    const fallback = new FakeDiscordChannel('admin-channel');
    const { service, queueRepository, attention } = buildService({
      intakeRepository,
      channel,
      fallback,
      server: { ...buildServer(), admin_channel_id: 'admin-channel' },
    });
    const intake = await createReviewIntake(intakeRepository);
    const old = await queueRepository.upsert({
      serverId: 'guild-1',
      userId: 'reporter',
      itemType: ModerationQueueItemType.REPORT_THREAD_ATTENTION,
      reportIntakeId: intake.id,
      sourceThreadId: 'thread',
      queueChannelId: 'queue-channel',
      queueMessageId: 'old-message',
      metadata: {},
    });
    await expect(
      attention.acknowledge(
        {
          guildId: 'guild-1',
          requestId: 'ack',
          source: 'discord_interaction',
          actor: { kind: 'user', userId: 'staff' },
        },
        { itemId: old.id }
      )
    ).rejects.toThrow('Failed to delete');
    const outcome = processingMetadata(intake).analysis.outcome!;
    expect(
      await service.upsertReportIdentityReview({ intake, revision: 0, outcome })
    ).toMatchObject({ delivered: true });
    expect(await queueRepository.findById(old.id)).toMatchObject({
      attention_cleanup_pending: true,
      queue_channel_id: 'queue-channel',
      queue_message_id: 'old-message',
    });
    const live = (await queueRepository.listByReportIntake(intake.id))[0];
    expect(live.id).not.toBe(old.id);
    expect(live.queue_channel_id).toBe('admin-channel');
    expect(live.queue_message_id).not.toBe('old-message');
    expect(fallback.send).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'upgrades attention to identity review, delivery-only=%s',
    async (deliveryOnly) => {
      const intakeRepository = new InMemoryReportIntakeRepository();
      const { service, queueRepository, channel } = buildService({ intakeRepository });
      const intake = await createReviewIntake(intakeRepository);
      const message = {
        id: 'source',
        content: 'Synthetic report evidence',
        channelId: 'thread',
        author: { id: 'reporter' },
        createdTimestamp: Date.now(),
        url: 'https://discord.com/channels/guild-1/thread/source',
      } as Message;
      await service.recordReportThreadAttention(intake, message);
      const originalId = queueRepository.items[0].id;
      if (deliveryOnly)
        queueRepository.items[0].metadata = {
          reporter_delivery_only: true,
          reporter_delivery_failure: 'history_ambiguous',
        };
      await service.upsertReportIdentityReview(unmatchedIdentityReview(intake));
      await service.recordReportThreadAttention(intake, { ...message, id: 'later' } as Message);
      expect(queueRepository.items).toHaveLength(1);
      expect(queueRepository.items[0].id).toBe(originalId);
      expect(queueRepository.items[0].metadata).toMatchObject({
        identity_review: { revision: 0 },
        reporter_delivery_only: false,
      });
      expect(channel.sentMessages).toHaveLength(1);
      expect(channel.sentMessages[0].embeds[0].title).toBe('Report needs admin review');
      expect(channel.send).toHaveBeenCalledTimes(1);
    }
  );

  it('does not let a delayed old send replace the delivery pointer from a replacement claim', async () => {
    jest.useFakeTimers();
    try {
      const intakeRepository = new InMemoryReportIntakeRepository();
      const { service, queueRepository, channel } = buildService({ intakeRepository });
      const intake = await createReviewIntake(intakeRepository);
      const outcome = processingMetadata(intake).analysis.outcome!;
      let release!: () => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      channel.send.mockImplementationOnce(async (payload) => {
        entered();
        await held;
        const message = new FakeDiscordMessage(
          'old-send',
          channel.id,
          payload as unknown as Record<string, unknown>
        );
        channel.sentMessages.push(message);
        return message as unknown as Message;
      });
      const oldSend = service.upsertReportIdentityReview({
        intake,
        outcome,
        revision: intake.evidence_revision,
      });
      const oldResult = oldSend.catch((error: unknown) => error);
      await started;
      jest.advanceTimersByTime(61_000);
      const replacement = (await intakeRepository.claimPendingPresentation(new Date(), intake.id))!;
      const delivered = await service.upsertReportIdentityReview({
        intake: replacement.intake,
        outcome,
        revision: replacement.revision,
      });
      expect(delivered.delivered).toBe(true);
      release();
      expect(await oldResult).toEqual(new Error('Report review receipt was not saved'));
      expect(queueRepository.items[0].queue_message_id).toBe(delivered.messageId);
      expect(queueRepository.items[0].queue_message_id).not.toBe('old-send');
    } finally {
      jest.useRealTimers();
    }
  });

  it('reconciles an accepted handoff after receipt persistence fails', async () => {
    const intakeRepository = new InMemoryReportIntakeRepository();
    const { service, queueRepository, channel } = buildService({ intakeRepository });
    const intake = await createReviewIntake(intakeRepository);
    const input = {
      intake,
      revision: 0,
      outcome: {
        kind: 'admin_review' as const,
        reason: 'no_match' as const,
        candidates: [],
        coverage: { kind: 'unavailable' as const, reason: 'transport' as const },
        includedEvidenceIds: [],
        excludedEvidenceIds: [],
      },
    };
    jest
      .spyOn(queueRepository, 'updateDiscordMessage')
      .mockRejectedValueOnce(new Error('database unavailable'));
    await expect(service.upsertReportIdentityReview(input)).rejects.toThrow('database unavailable');
    expect((await service.upsertReportIdentityReview(input)).delivered).toBe(true);
    const createdMessages = channel.sentMessages;
    const rolePings = channel.send.mock.calls.filter(([payload]) =>
      payload.content?.includes('<@&')
    );
    expect(createdMessages).toHaveLength(1);
    expect(rolePings).toHaveLength(1);
  });
});
