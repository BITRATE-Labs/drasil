import { createBotCaseReviews } from '../../application/adapters/caseReviews';
import { createDiscordActionContext } from '../../application/context';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  MessageFlags,
  User,
} from 'discord.js';
import { NotificationPresentationBuilder } from '../../services/NotificationPresentationBuilder';
import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaseAttentionState,
  CaseContainmentStatus,
  CaseKind,
  VerificationEvent,
  VerificationStatus,
} from '../../repositories/types';
import {
  buildCaseReviewDigestSelectCustomId,
  CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID,
} from '../../utils/caseReviewDigestCustomIds';
import type { ICaptchaChallengeService } from '../../services/CaptchaChallengeService';
import {
  buildVerificationEvent,
  buildInteraction,
  grantOnlyModerationPermission,
  buildSelectInteraction,
  buildMember,
  grantOnlyKickMembersPermission,
  grantOnlyBanMembersPermission,
} from './interactionHandlerFixtures';
import { setupInteractions } from './interactionHandlerTestHarness';

describe('InteractionHandler (unit)', () => {
  const { getContext, createHandler } = setupInteractions();

  describe('review next', () => {
    const next = 'case_digest:next';
    const actor = { id: 'admin-1' } as User;
    const old = {
      ...buildVerificationEvent('ver-old', 'old-user', new Date('2026-01-01T00:00:00Z')),
      attention_state: CaseAttentionState.REVIEW_REQUIRED,
      containment_status: CaseContainmentStatus.NOT_APPLICABLE,
      case_kind: CaseKind.STANDARD,
    };
    const button = (customId: string, user = actor) => {
      const interaction = buildInteraction(customId, 'guild-1', user);
      grantOnlyModerationPermission(interaction);
      return interaction;
    };
    const readResponse = (interaction: ButtonInteraction) => {
      const payload = (interaction.editReply as jest.Mock).mock.calls[0][0];
      const buttons = payload.components.flatMap(
        (row: ActionRowBuilder<ButtonBuilder>) => row.toJSON().components
      );
      return { payload, buttons };
    };

    async function openReviewControl() {
      const { verificationEventRepository } = getContext();
      const handler = createHandler();
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([old]);
      verificationEventRepository.findById.mockResolvedValue(old);
      const current = button(next);
      await handler.handleButtonInteraction(current);
      const take = readResponse(current).buttons.find(
        (b: { label: string }) => b.label === 'Review in 24 hours'
      );
      return { verificationEventRepository, handler, take };
    }

    it('loads the live highest priority without acting or offering to reopen resolved cases', async () => {
      const { verificationEventRepository, userModerationService } = getContext();

      const handler = createHandler();
      const reply = {
        ...buildVerificationEvent('ver-reply', 'responder', new Date()),
        metadata: { support_thread_reminder: { userRespondedAt: new Date().toISOString() } },
      };
      verificationEventRepository.findReviewablePendingByServer
        .mockResolvedValueOnce([old, reply])
        .mockResolvedValueOnce([old])
        .mockResolvedValueOnce([]);
      verificationEventRepository.findById.mockImplementation(async (id) =>
        id === reply.id ? reply : old
      );
      const current = button(next);
      await handler.handleButtonInteraction(current);
      expect(current.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      const { payload, buttons } = readResponse(current);
      expect(payload.content).toContain('Member replied');
      expect(payload.content).toContain(
        'Read the reply before deciding whether to restore access.'
      );
      expect(payload.content).toContain('responder');
      expect(payload.allowedMentions.parse).toEqual([]);
      expect(buttons).toContainEqual(expect.objectContaining({ label: 'Verify User' }));
      expect(buttons).not.toContainEqual(expect.objectContaining({ label: 'Review in 24 hours' }));
      const following = button(next);
      await handler.handleButtonInteraction(following);
      expect(readResponse(following).payload.content).toContain('old-user');
      const empty = button(next);
      await handler.handleButtonInteraction(empty);
      expect(readResponse(empty).payload.content).toContain('No cases need review');
      expect(userModerationService.verifyUser).not.toHaveBeenCalled();
      expect(userModerationService.banUser).not.toHaveBeenCalled();
      expect(verificationEventRepository.scheduleCaseReview).not.toHaveBeenCalled();
    });

    const failedCheck = {
      id: 'check',
      generation: 1,
      request_source: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
      pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
      status: CaptchaChallengeStatus.PENDING,
      delivered_at: null,
      delivery_error_code: 'discord_delivery_failed',
    };
    const failedCase = {
      ...buildVerificationEvent('ver-trap', 'trap-user', new Date()),
      metadata: { trap_check: { effect: 'delivery_failed', challenge_id: 'check', generation: 1 } },
      captcha_challenges: failedCheck,
    };

    it.each([
      { mode: 'manual', error: null },
      { mode: 'off', error: 'discord_delivery_failed' },
    ])(
      'reviews delivery without offering a retry for $mode and $error',
      async ({ mode, error }) => {
        const { verificationEventRepository, configService } = getContext();

        const check = { ...failedCheck, delivery_error_code: error };
        const event = { ...failedCase, captcha_challenges: check };
        verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([event]);
        verificationEventRepository.findById.mockResolvedValue(event);
        (configService.getServerConfig as jest.Mock).mockResolvedValue({
          settings: { captcha_mode: mode },
        });
        const handler = createHandler({
          captchaChallengeService: {
            findByCaseId: jest.fn().mockResolvedValue(check),
          } as unknown as ICaptchaChallengeService,
        });
        const interaction = button(next);

        await handler.handleButtonInteraction(interaction);

        const { payload, buttons } = readResponse(interaction);
        expect(payload.content).toContain('Security check delivery failed.');
        expect(payload.content).toMatch(/delivery status.*review the case/i);
        expect(payload.content).not.toMatch(/retry/i);
        expect(buttons).not.toContainEqual(
          expect.objectContaining({ label: 'Retry Security Check' })
        );
      }
    );

    it('builds the retry and its instruction from one validated challenge generation', async () => {
      const { verificationEventRepository, configService } = getContext();

      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([failedCase]);
      verificationEventRepository.findById.mockResolvedValue(failedCase);
      (configService.getServerConfig as jest.Mock).mockResolvedValue({
        settings: { captcha_mode: 'manual' },
      });
      const findByCaseId = jest.fn().mockResolvedValue({ ...failedCheck, generation: 2 });
      const handler = createHandler({
        captchaChallengeService: { findByCaseId } as unknown as ICaptchaChallengeService,
      });
      const current = button(next);

      await handler.handleButtonInteraction(current);

      const { payload, buttons } = readResponse(current);
      expect(payload.content).toContain('retry the security check');
      expect(buttons).toContainEqual(
        expect.objectContaining({
          label: 'Retry Security Check',
          custom_id: 'admin_actions:cpr:c:trap-user:check:1',
        })
      );
      expect(findByCaseId).not.toHaveBeenCalled();
    });

    it('shows the current failed check and rejects a replacement during selection', async () => {
      const { verificationEventRepository, userModerationService } = getContext();

      const handler = createHandler();
      const event = failedCase;
      const check = failedCheck;
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([event]);
      verificationEventRepository.findById.mockResolvedValueOnce(event).mockResolvedValueOnce({
        ...event,
        captcha_challenges: {
          ...check,
          generation: 2,
          delivered_at: new Date(),
          delivery_error_code: null,
        },
      });

      const current = button(next);
      await handler.handleButtonInteraction(current);
      const text = readResponse(current).payload.content;
      expect(text).toContain('Security check delivery failed.');
      expect(text).toMatch(/delivery status.*review the case/i);
      const replaced = button(next);
      await handler.handleButtonInteraction(replaced);
      expect(readResponse(replaced).payload.content).toContain('This case changed.');
      expect(userModerationService.verifyUser).not.toHaveBeenCalled();
      expect(userModerationService.banUser).not.toHaveBeenCalled();
    });

    it('does not show a case that another moderator resolved during selection', async () => {
      const { verificationEventRepository } = getContext();

      const handler = createHandler();
      verificationEventRepository.findReviewablePendingByServer
        .mockResolvedValueOnce([old])
        .mockResolvedValue([]);
      verificationEventRepository.findById.mockResolvedValue({
        ...old,
        status: VerificationStatus.VERIFIED,
      });
      const current = button(next);
      await handler.handleButtonInteraction(current);
      const { payload, buttons } = readResponse(current);
      expect(payload.content).not.toContain('old-user');
      expect(buttons).not.toContainEqual(expect.objectContaining({ label: 'Reopen Verification' }));
    });

    it('does not offer a scheduled review during a combined moderation operation', async () => {
      const { verificationEventRepository } = getContext();

      const handler = createHandler();
      const busy = { ...old, metadata: { active_moderation_operation: { id: 'busy' } } };
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([busy]);
      verificationEventRepository.findById.mockResolvedValue(busy);
      const current = button(next);
      await handler.handleButtonInteraction(current);
      const { payload, buttons } = readResponse(current);
      expect(payload.content).toContain('old-user');
      expect(buttons).not.toContainEqual(expect.objectContaining({ label: 'Review in 24 hours' }));
      expect(verificationEventRepository.scheduleCaseReview).not.toHaveBeenCalled();
    });

    it('shows a concrete deadline and saves only the current moderator with no access or communication change', async () => {
      const { verificationEventRepository, userModerationService } = getContext();

      const handler = createHandler();
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([old]);
      verificationEventRepository.findById.mockResolvedValue(old);
      verificationEventRepository.scheduleCaseReview.mockImplementation(
        async (event, owner, reviewAfter) => ({
          ...event,
          review_after: reviewAfter,
          metadata: { review_owner_id: owner },
        })
      );
      const current = button(next);
      const start = Date.now();
      await handler.handleButtonInteraction(current);
      const { payload, buttons } = readResponse(current);
      expect(payload.content).toContain('Access review due');
      expect(payload.content).toMatch(/<t:\d+:f>/);
      expect(payload.content).toMatch(/access and member reminders stay unchanged/i);
      const take = buttons.find((b: { label: string }) => b.label === 'Review in 24 hours');
      expect(take.custom_id.length).toBeLessThanOrEqual(100);
      const confirmation = button(take.custom_id);
      await handler.handleButtonInteraction(confirmation);
      expect(verificationEventRepository.scheduleCaseReview).toHaveBeenCalledWith(
        old,
        'admin-1',
        expect.any(Date)
      );
      const deadline = verificationEventRepository.scheduleCaseReview.mock.calls[0][2];
      expect(Math.abs(deadline.getTime() - start - 86400000)).toBeLessThan(60000);
      expect(payload.content).toContain('<t:' + Math.floor(deadline.getTime() / 1000) + ':f>');
      const result = readResponse(confirmation);
      expect(result.payload.content).toContain('<@admin-1>');
      expect(result.payload.allowedMentions.parse).toEqual([]);
      expect(result.buttons).toContainEqual(expect.objectContaining({ custom_id: next }));
      expect(userModerationService.applyCaseRole).not.toHaveBeenCalled();
      expect(verificationEventRepository.update).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'another moderator', change: {}, actorId: 'different' },
      { label: 'assignment', change: { review_after: new Date(Date.now() + 86400000) } },
      { label: 'different revision', change: { case_revision: 4 } },
      { label: 'closed', change: { status: VerificationStatus.VERIFIED } },
      { label: 'parked', change: { attention_state: CaseAttentionState.PARKED } },
      { label: 'activity', change: { updated_at: new Date() } },
      {
        label: 'failure',
        change: {
          metadata: {
            action_failures: [
              { action: 'thread', message: 'failed', at: new Date().toISOString() },
            ],
          },
        },
      },
    ])('refuses an old control after $label', async ({ change, actorId }) => {
      const { verificationEventRepository, handler, take } = await openReviewControl();
      verificationEventRepository.findById.mockResolvedValue({ ...old, ...change });
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([
        { ...old, ...change },
      ]);
      const attempt = button(take.custom_id, actorId ? ({ id: actorId } as User) : actor);
      await handler.handleButtonInteraction(attempt);
      expect(verificationEventRepository.scheduleCaseReview).not.toHaveBeenCalled();
      expect(readResponse(attempt).payload.content).toMatch(/changed|expired/);
    });

    it('revalidates permission on assignment even when the prior offer was valid', async () => {
      const { verificationEventRepository, configService } = getContext();

      const authority = {
        loadFresh: jest
          .fn()
          .mockResolvedValueOnce({
            present: true,
            owner: false,
            userId: actor.id,
            guildId: 'guild-1',
            permissions: '8',
            roleIds: [],
          })
          .mockResolvedValue(null),
      };
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([old]);
      const reviews = createBotCaseReviews(
        { verificationEventRepository, configService },
        authority
      );
      const context = createDiscordActionContext({
        guildId: 'guild-1',
        userId: actor.id,
        requestId: 'request',
      });
      const queue = await reviews.load(context);
      const offer = reviews.offer(actor.id, queue!.actionable[0]);
      expect(await reviews.take(context, offer!.customId)).toBe('denied');
      expect(await reviews.load(context)).toBeNull();
      expect(verificationEventRepository.findReviewablePendingByServer).toHaveBeenCalledTimes(1);
      expect(verificationEventRepository.scheduleCaseReview).not.toHaveBeenCalled();
    });

    it('shows an assigned case and deadline in the full queue without another assignment button', async () => {
      const { verificationEventRepository } = getContext();

      const handler = createHandler();
      const deadline = new Date(Date.now() + 3600000);
      const assigned = { ...old, review_after: deadline, metadata: { review_owner_id: 'owner-1' } };
      verificationEventRepository.findReviewablePendingByServer.mockResolvedValue([assigned]);
      verificationEventRepository.findById.mockResolvedValue(assigned);
      const queue = button(CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID);
      await handler.handleButtonInteraction(queue);
      const option = (queue.editReply as jest.Mock).mock.calls[0][0].components[0].toJSON()
        .components[0].options[0];
      expect(option.description).toContain('Review scheduled');
      expect(option.description).toContain('owner-1');
      expect(option.description).toContain('UTC');
      const select = buildSelectInteraction(
        buildCaseReviewDigestSelectCustomId(0),
        [old.id],
        'guild-1',
        actor
      );
      grantOnlyModerationPermission(select);
      await handler.handleStringSelectMenuInteraction(select);
      const response = (select.editReply as jest.Mock).mock.calls[0][0];
      expect(response.content).toContain('<@owner-1>');
      expect(response.content).toContain('<t:' + Math.floor(deadline.getTime() / 1000) + ':f>');
      expect(JSON.stringify(response.components)).not.toContain('Review in 24 hours');
    });

    it('rejects assignment after expiry or a concurrent database claim', async () => {
      const { verificationEventRepository, handler, take } = await openReviewControl();
      verificationEventRepository.scheduleCaseReview.mockResolvedValue(null);
      const stale = button(take.custom_id);
      await handler.handleButtonInteraction(stale);
      expect(readResponse(stale).payload.content).toContain('changed');
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60 * 1000);
      try {
        const expired = button(take.custom_id);
        await handler.handleButtonInteraction(expired);
        expect(readResponse(expired).payload.content).toContain('expired');
        expect(verificationEventRepository.scheduleCaseReview).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
    });

    it.each([next, 'case_digest:take:invalid'])(
      'checks moderation permission before opening %s',
      async (customId) => {
        const { verificationEventRepository } = getContext();

        const handler = createHandler();
        const denied = buildInteraction(customId, 'guild-1', actor);
        await handler.handleButtonInteraction(denied);
        expect(denied.reply).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringMatching(/permissions/i),
            flags: MessageFlags.Ephemeral,
          })
        );
        expect(verificationEventRepository.findReviewablePendingByServer).not.toHaveBeenCalled();
        expect(verificationEventRepository.scheduleCaseReview).not.toHaveBeenCalled();
      }
    );
  });

  it('opens a paginated pending-case selector from the digest button', async () => {
    const { verificationEventRepository } = getContext();

    const pendingCases = Array.from({ length: 26 }, (_, index) =>
      buildVerificationEvent(`ver-${index + 1}`, `user-${index + 1}`)
    );
    verificationEventRepository.findReviewablePendingByServer.mockResolvedValue(pendingCases);
    const handler = createHandler();
    const interaction = buildInteraction(CASE_REVIEW_DIGEST_OPEN_CUSTOM_ID, 'guild-1', {
      id: 'admin-1',
    } as User);
    grantOnlyModerationPermission(interaction);

    await handler.handleButtonInteraction(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Open cases for this server (26 total). Page 1/2.'),
      })
    );
    const response = (interaction.editReply as jest.Mock).mock.calls[0][0];
    const selectMenu = response.components[0].toJSON().components[0];
    expect(selectMenu.options).toHaveLength(25);
    expect(selectMenu.options[0].label).toBe('Case for test-user (user-1)');
    expect(selectMenu.options[0].value).toBe('ver-1');
    const buttons = response.components[1].toJSON().components;
    expect(buttons[0].disabled).toBe(true);
    expect(buttons[1].disabled).toBe(false);
  });

  it('truncates case digest select text to the provided limit', () => {
    const handler = createHandler();

    expect((handler as any).truncateSelectText('a'.repeat(101), 100)).toHaveLength(100);
  });

  it('opens existing admin actions after a digest case is selected', async () => {
    const { verificationEventRepository, configService } = getContext();

    process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasilbot.com';
    const selectedCase: VerificationEvent = {
      ...buildVerificationEvent('ver-selected', 'user-selected'),
      private_evidence_thread_id: 'evidence-thread-1',
      metadata: {
        source_channel_id: 'source-channel-1',
        source_message_id: 'source-message-1',
      },
    };
    verificationEventRepository.findById.mockResolvedValue(selectedCase);
    verificationEventRepository.findActiveByUserAndServer.mockResolvedValue(selectedCase);
    verificationEventRepository.findByUserAndServer.mockResolvedValue([selectedCase]);
    (configService.getCachedServerConfig as jest.Mock).mockReturnValue({
      admin_channel_id: 'admin-channel-1',
    });
    const handler = createHandler();
    const interaction = buildSelectInteraction(
      buildCaseReviewDigestSelectCustomId(0),
      ['ver-selected'],
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleStringSelectMenuInteraction(interaction);

    expect(verificationEventRepository.findById).toHaveBeenCalledWith('ver-selected', {
      includeReviewCheck: true,
    });
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    const response = (interaction.editReply as jest.Mock).mock.calls[0][0];
    expect(response.content).toContain('Admin actions for test-user (user-selected).');
    expect(response.content).toContain(
      'https://discord.com/channels/guild-1/admin-channel-1/message-ver-selected'
    );
    expect(response.content.match(/https:\/\//g)).toHaveLength(1);
    expect(response.content).not.toContain('Mutating actions require a confirmation step');
    const buttons = response.components.flatMap(
      (row: { toJSON(): { components: any[] } }) => row.toJSON().components
    );
    expect(buttons).toContainEqual(
      expect.objectContaining({
        label: 'Rules for future cases',
        url: 'https://drasilbot.com/admin/guild/guild-1/rules?caseId=ver-selected',
      })
    );
    expect(buttons.map((button: { label?: string }) => button.label)).toContain('Web Case');
    expect(buttons.find((button: { label?: string }) => button.label === 'Web Case')).toMatchObject(
      {
        url: 'https://drasilbot.com/admin/guild/guild-1/cases/ver-selected',
      }
    );
  });

  describe('case rules entry', () => {
    // Match the signed-in browser fixture so it exercises this same private Discord link.
    const guildId = '910000000000000001';
    const caseId = '91000000-0000-4000-8000-000000000001';
    const userId = '910000000000000004';
    const actorId = '910000000000000003';
    const roleId = '910000000000000020';
    const threadId = '910000000000000009';

    function threadMenu(roleIds = [roleId]) {
      const { verificationEventRepository, configService, client } = getContext();

      process.env.DRASIL_WEB_PUBLIC_URL = 'https://drasilbot.com';
      const event = {
        ...buildVerificationEvent(caseId, userId),
        server_id: guildId,
        thread_id: threadId,
        notes: 'Private case notes',
        private_evidence_thread_id: 'private-evidence',
      };
      verificationEventRepository.findById.mockResolvedValue(event);
      verificationEventRepository.findByUserAndServer.mockResolvedValue([event]);
      (configService.getServerConfig as jest.Mock).mockResolvedValue({
        settings: { case_responder_role_ids: [roleId, guildId] },
      });
      const member = Object.assign(buildMember(guildId, actorId), {
        roles: { cache: new Map([...roleIds, guildId].map((id) => [id, { id }])) },
      });
      const fetch = jest.fn().mockResolvedValue(member);
      (client.guilds.fetch as jest.Mock).mockResolvedValue({
        id: guildId,
        members: { fetch, me: { permissions: { has: () => true } } },
        bans: { fetch: jest.fn().mockResolvedValue(null) },
      });
      const button = new NotificationPresentationBuilder()
        .createActionRow(userId, {
          verificationEventId: caseId,
        })
        .toJSON().components[0];
      if (!('custom_id' in button)) throw new Error('Missing case menu');
      expect(button.label).toBe('Admin Actions');
      const interaction = buildInteraction(button.custom_id, guildId, { id: actorId } as User);
      Object.assign(interaction, { channelId: threadId });
      return { interaction, fetch };
    }

    it('offers a private rules link only from a bound thread for a verified responder', async () => {
      const { configService, verificationEventRepository, notificationManager } = getContext();

      const { interaction, fetch } = threadMenu();
      await createHandler().handleButtonInteraction(interaction);

      expect(configService.getServerConfig).toHaveBeenCalledWith(guildId, {
        forceRefresh: true,
        failOnReadError: true,
      });
      expect(fetch).toHaveBeenCalledWith({ user: actorId, force: true });
      expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      const response = (interaction.editReply as jest.Mock).mock.calls[0][0];
      expect(response.content).toBe(
        'Suggest a rule for administrator review. This case stays unchanged.'
      );
      expect(response.allowedMentions).toEqual({ parse: [] });
      expect(response.components).toHaveLength(1);
      expect(response.components[0].toJSON().components).toEqual([
        expect.objectContaining({
          label: 'Rules for future cases',
          style: ButtonStyle.Link,
          url: 'https://drasilbot.com/admin/guild/' + guildId + '/rules?caseId=' + caseId,
        }),
      ]);
      expect(verificationEventRepository.findByUserAndServer).not.toHaveBeenCalled();
      expect(verificationEventRepository.findActiveByUserAndServer).not.toHaveBeenCalled();
      expect(notificationManager.handleHistoryButtonClick).not.toHaveBeenCalled();
    });

    it.each([
      'role removed',
      'different thread',
      'unavailable settings',
      'membership missing',
      'missing web URL',
    ])('denies the rules-only entry on %s', async (reason) => {
      const { configService, verificationEventRepository } = getContext();

      const { interaction, fetch } = threadMenu(reason === 'role removed' ? [] : [roleId]);
      if (reason === 'different thread')
        Object.assign(interaction, { channelId: 'another-thread' });
      if (reason === 'unavailable settings')
        configService.getServerConfig.mockRejectedValue(new Error('unavailable'));
      if (reason === 'membership missing') fetch.mockResolvedValue(null);
      if (reason === 'missing web URL') delete process.env.DRASIL_WEB_PUBLIC_URL;
      await createHandler().handleButtonInteraction(interaction);
      const reply =
        (interaction.editReply as jest.Mock).mock.calls[0]?.[0] ??
        (interaction.reply as jest.Mock).mock.calls[0]?.[0];
      expect(reply.content).toContain('You need moderation permissions');
      expect(reply.components).toBeUndefined();
      expect(verificationEventRepository.findByUserAndServer).not.toHaveBeenCalled();
    });

    it.each([grantOnlyKickMembersPermission, grantOnlyBanMembersPermission])(
      'keeps the rules link out of a menu with only %p',
      async (grant) => {
        const { interaction } = threadMenu([]);
        grant(interaction);
        await createHandler().handleButtonInteraction(interaction);
        const reply = (interaction.reply as jest.Mock).mock.calls[0][0];
        expect(reply.components).toBeDefined();
        const labels = reply.components.flatMap((row: ActionRowBuilder<ButtonBuilder>) =>
          row.toJSON().components.map((button) => ('label' in button ? button.label : undefined))
        );
        expect(labels).not.toContain('Rules for future cases');
      }
    );
  });

  it('rejects digest-selected cases without a user id', async () => {
    const { verificationEventRepository } = getContext();

    const selectedCase = {
      ...buildVerificationEvent('ver-selected', 'user-selected'),
      user_id: null,
    } as unknown as VerificationEvent;
    verificationEventRepository.findById.mockResolvedValue(selectedCase);
    const handler = createHandler();
    const interaction = buildSelectInteraction(
      buildCaseReviewDigestSelectCustomId(0),
      ['ver-selected'],
      'guild-1',
      { id: 'admin-1' } as User
    );
    grantOnlyModerationPermission(interaction);

    await handler.handleStringSelectMenuInteraction(interaction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'That case is no longer pending.' })
    );
    expect(verificationEventRepository.findActiveByUserAndServer).not.toHaveBeenCalled();
  });
});
